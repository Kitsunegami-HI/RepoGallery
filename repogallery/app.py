"""FastAPI app: gallery API, the guide WebSocket, and static files."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles

from .code import CodeLibrary
from .config import ROOT, Settings
from .demos import DemoManager
from .exhibits import Exhibit, Gallery
from .live import LiveAdder
from .providers import build_asr, build_llm, build_tts
from .session import GuideSession
from .show import Show, load_show

log = logging.getLogger(__name__)

KEEPALIVE_S = 45.0
LOOPBACK = {"127.0.0.1", "::1", "localhost"}


def _origin_host(origin: str | None) -> str | None:
    return (urlparse(origin).hostname or "").lower() if origin else None


def origin_allowed(origin: str | None, host: str | None) -> bool:
    """Browsers send Origin on WebSockets and cross-site POSTs. Allow non-browser clients (no
    Origin), local pages (incl. the Vite dev server) and same-origin pages; refuse other sites
    (cross-site WebSocket hijacking from another tab of the stage browser)."""
    if not origin:
        return True
    if _origin_host(origin) in LOOPBACK:
        return True
    return bool(host) and (urlparse(origin).netloc or "").lower() == host.lower()


def is_owner(client_host: str | None, origin: str | None) -> bool:
    """Owner-only actions (live add / reset / reload): from this machine, and from a local page."""
    return client_host in LOOPBACK and (origin is None or _origin_host(origin) in LOOPBACK)


class AppState:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.sessions: set[GuideSession] = set()
        # presentation progress is global (one stage) so a reconnect resumes the same beat
        self.show_progress: dict = {"index": 0, "started_at": None}
        self._show: Show | None = None
        self._show_mtime = 0.0
        self._last_warm = 0.0
        self._build()
        self.live = LiveAdder(self)

    def _build(self) -> None:
        s = self.settings
        self.gallery = Gallery(s)
        self.llm = build_llm(s)
        self.tts = build_tts(s)
        self.asr = build_asr(s)
        self.demos = DemoManager(s)
        self.code = CodeLibrary(s)

    def reload(self) -> None:
        self.settings = Settings(self.settings.path)
        self._build()
        self._show_mtime = 0.0

    def get_show(self) -> Show | None:
        """Run sheet, re-read when the file changes (edit it during rehearsal)."""
        path = self.settings.path_of(self.settings.mode("presentation").get("show_file"))
        if path is None or not path.exists():
            return None
        mtime = path.stat().st_mtime
        if self._show is None or mtime != self._show_mtime:
            # a typo while editing the run sheet during rehearsal must not drop every connection
            try:
                self._show = load_show(path)
            except Exception as exc:  # noqa: BLE001
                log.warning("run sheet %s unreadable, keeping the previous one: %s", path.name, exc)
            self._show_mtime = mtime
        return self._show

    async def warmup(self, force: bool = False) -> None:
        """Keep TLS connections to the LLM and TTS warm (a cold first request costs seconds)."""
        now = time.monotonic()
        if not force and now - self._last_warm < 20:
            return
        self._last_warm = now
        jobs = []
        if self.llm.available:
            jobs.append(self.llm.ping())
        if self.tts.available:
            jobs.append(self.tts.ping())
        for result in await asyncio.gather(*jobs, return_exceptions=True):
            if isinstance(result, Exception):
                log.warning("warmup failed: %s", result)

    async def broadcast(self, type_: str, **data) -> None:
        """Send a message to every connected browser (gallery changes from the live add)."""
        for session in list(self.sessions):
            await session.send_json(type_, **data)

    def public_card(self, exhibit: Exhibit) -> dict:
        return {**exhibit.public(), "code": self.code.has(exhibit)}

    def payload(self) -> dict:
        s = self.settings
        guide = s.guide
        show = self.get_show()
        exh, pres = s.mode("exhibition"), s.mode("presentation")
        return {
            "site": {"title": s.site.get("title", "RepoGallery"), "subtitle": s.site.get("subtitle", ""),
                     "owner": s.site.get("owner", ""), "language": s.language},
            "guide": {"name": guide.get("name", ""), "vrm_url": guide.get("vrm", ""),
                      "idle_animation_url": guide.get("idle_animation") or None,
                      "expressions": list(guide.get("expressions") or ["happy", "neutral"])},
            "modes": {
                "exhibition": {"mic": exh.get("mic", "ptt"), "greet_on_enter": bool(exh.get("greet_on_enter", True))},
                "presentation": {"mic": pres.get("mic", "ptt"), "show": show.summary() if show else None},
            },
            "exhibits": [self.public_card(e) for e in self.gallery.items],
            "live_add": {"enabled": self.live.enabled, "reserve": self.live.reserve,
                         "pending": self.live.job.id if self.live.job and self.live.job.running else None},
        }


def create_app(settings: Settings | None = None) -> FastAPI:
    state = AppState(settings or Settings())

    async def keepalive() -> None:
        while True:
            await asyncio.sleep(KEEPALIVE_S)
            if state.sessions:
                await state.warmup(force=True)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        task = asyncio.create_task(keepalive())
        asyncio.create_task(state.warmup(force=True))
        try:
            yield
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
            await state.demos.shutdown()

    app = FastAPI(title="RepoGallery", lifespan=lifespan)
    app.state.gallery = state

    @app.get("/api/health")
    async def health() -> dict:
        return {"status": "ok", "providers": {"llm": state.llm.available, "tts": state.tts.available,
                                              "asr": state.asr.available}}

    @app.get("/api/gallery")
    async def gallery() -> dict:
        return state.payload()

    @app.post("/api/reload")
    async def reload(request: Request) -> dict:
        if not is_owner(request.client.host if request.client else None, request.headers.get("origin")):
            raise HTTPException(status_code=403, detail="only the gallery owner's machine can reload")
        state.reload()
        return {"ok": True}

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket) -> None:
        origin = ws.headers.get("origin")
        if not origin_allowed(origin, ws.headers.get("host")):
            log.warning("refused a WebSocket from origin %s", origin)
            await ws.close(code=1008)
            return
        await ws.accept()
        session = GuideSession(ws, state)
        # owner-only actions (live add / reset) are accepted from this machine and a local page only
        session.trusted = is_owner(ws.client.host if ws.client else None, origin)
        state.sessions.add(session)
        try:
            while True:
                frame = await ws.receive()
                if frame.get("type") == "websocket.disconnect":
                    break
                if frame.get("text") is not None:
                    await session.handle_text(frame["text"])
                elif frame.get("bytes") is not None:
                    await session.handle_bytes(frame["bytes"])
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            state.sessions.discard(session)
            await session.close()

    s = state.settings
    for url, directory in (("/assets", s.assets_dir), ("/media", s.media_dir)):
        directory.mkdir(parents=True, exist_ok=True)
        app.mount(url, StaticFiles(directory=directory), name=url.strip("/"))
    dist: Path = ROOT / "web" / "dist"
    if dist.exists():
        app.mount("/", _Pages(directory=dist, html=True), name="web")
    return app


class _Pages(StaticFiles):
    """web/dist: HTML is always revalidated so a rebuild shows up on the next load
    (hashed assets under _app/ can stay cached)."""

    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        if response.headers.get("content-type", "").startswith("text/html"):
            response.headers["Cache-Control"] = "no-cache"
        return response
