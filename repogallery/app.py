"""FastAPI app: gallery API, the guide WebSocket, and static files."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote, urlparse

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from .auth import COOKIE, HASH_SLOTS, AuthManager, public_user
from .code import CodeLibrary
from .config import ROOT, Settings
from .demos import DemoManager
from .exhibits import Exhibit, Gallery
from .live import LiveAdder
from .profile import Profile
from .providers import build_asr, build_llm, build_tts
from .presence import Presence
from .relay import ShowRelay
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
        self.presence = Presence()  # visitors in the hall (kept across reloads, like the sessions)
        self._build()
        self.live = LiveAdder(self)
        # presenter console <-> stage on other devices (kept across reloads, like the sessions)
        self.relay = ShowRelay()

    def _build(self) -> None:
        s = self.settings
        self.gallery = Gallery(s)
        self.llm = build_llm(s)
        self.tts = build_tts(s)
        self.asr = build_asr(s)
        self.demos = DemoManager(s)
        self.code = CodeLibrary(s)
        self.auth = AuthManager(s)
        self.profile = Profile(s)
        self.presence.configure(s.section("presence"))
        self.presence.configure_danmaku(s.section("danmaku"))

    def owner(self, user: dict | None, client_host: str | None, origin: str | None) -> bool:
        """May this connection use the owner's tools (presentation, live add, reload)?
        With login enabled: a signed-in owner account. Without it: this machine only."""
        if self.auth.enabled:
            return user is not None and user["role"] == "owner"
        return is_owner(client_host, origin)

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
                "exhibition": {"mic": exh.get("mic", "ptt"), "greet_on_enter": bool(exh.get("greet_on_enter", True)),
                               "invitation": bool(exh.get("invitation", True))},
                "presentation": {"mic": pres.get("mic", "ptt"), "show": show.summary() if show else None},
            },
            "exhibits": [self.public_card(e) for e in self.gallery.items],
            "live_add": {"enabled": self.live.enabled, "reserve": self.live.reserve,
                         "pending": self.live.job.id if self.live.job and self.live.job.running else None},
            "auth": {"enabled": self.auth.enabled, "protect": self.auth.protect, "signup": self.auth.signup},
            "profile": self.profile.public(),
            "presence": self.presence.public(),
            "danmaku": self.presence.danmaku_public(),
        }


def create_app(settings: Settings | None = None, open_pages: list[str] | None = None) -> FastAPI:
    state = AppState(settings or Settings())

    async def keepalive() -> None:
        while True:
            await asyncio.sleep(KEEPALIVE_S)
            if state.sessions:
                await state.warmup(force=True)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        try:
            first = state.auth.ensure_first_user()
        except ValueError as exc:  # e.g. auth.username is not a valid account name: start anyway, say why
            log.error("could not create the first login account: %s", exc)
            first = None
        if state.auth.enabled and state.auth.store.error:
            log.error("login is on but %s is unreadable — fix it, nobody can log in", state.auth.store.path)
        elif state.auth.enabled and state.auth.admins and not any(a in state.auth.store.load() for a in state.auth.admins):
            log.warning("auth.admins %s: none of them has an account yet, so nobody can present "
                        "(uv run python -m repogallery user add %s)", state.auth.admins, state.auth.admins[0])
        if first:  # like the hands-on: a strong random password, shown once on this console only
            print("\n" + "=" * 60 + "\n  ログイン用のアカウントを作成しました（この画面にだけ表示されます）\n"
                  f"    ユーザー名: {first[0]}\n    パスワード: {first[1]}\n"
                  "  変更: uv run python -m repogallery user passwd " + first[0] + "\n" + "=" * 60 + "\n", flush=True)
        task = asyncio.create_task(keepalive())
        asyncio.create_task(state.warmup(force=True))
        if open_pages:  # after startup, so the first load does not hit a server that is not listening yet
            import webbrowser

            loop = asyncio.get_running_loop()
            loop.call_later(1.0, lambda: [loop.run_in_executor(None, webbrowser.open, url) for url in open_pages])
        try:
            yield
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
            await state.demos.shutdown()

    app = FastAPI(title="RepoGallery", lifespan=lifespan)
    app.state.gallery = state
    hash_slots = asyncio.Semaphore(HASH_SLOTS)

    @app.middleware("http")
    async def login_gate(request: Request, call_next):
        """Pages and files behind the login (auth.protect) need a signed-in user."""
        need = state.auth.requirement(request.url.path, request.query_params.getlist("mode"))
        if need and state.auth.user_from(request.cookies) is None:
            if need == "page":
                target = request.url.path + (f"?{request.url.query}" if request.url.query else "")
                return RedirectResponse(f"/login.html?next={quote(target, safe='')}", status_code=303)
            return JSONResponse({"error": "login required"}, status_code=401)
        return await call_next(request)

    @app.get("/api/me")
    async def me(request: Request) -> dict:
        s = state.settings
        return {"auth": {"enabled": state.auth.enabled, "protect": state.auth.protect, "signup": state.auth.signup},
                "user": state.auth.user_from(request.cookies),
                "site": {"title": s.site.get("title", "RepoGallery"), "subtitle": s.site.get("subtitle", "")}}

    @app.post("/api/login")
    async def login(request: Request) -> JSONResponse:
        auth = state.auth
        if not auth.enabled:
            return JSONResponse({"ok": True, "user": None})
        if not origin_allowed(request.headers.get("origin"), request.headers.get("host")):
            return JSONResponse({"error": "forbidden"}, status_code=403)
        client = request.client.host if request.client else "?"
        if hash_slots.locked():  # both checks busy (a flood?): answer now instead of queueing behind it
            return JSONResponse({"error": "混み合っています。数秒待ってからもう一度試してください。"}, status_code=429)
        wait = auth.begin_attempt(client)  # counted before the slow hash: parallel guesses hit the limit too
        if wait:
            when = f"{int(wait) + 1}秒" if wait < 60 else f"{int(wait // 60) + 1}分"
            return JSONResponse({"error": f"失敗が続いたため、{when}ほど待ってからもう一度試してください。"}, status_code=429)
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            body = {}
        body = body if isinstance(body, dict) else {}
        name, password = str(body.get("username") or "").strip()[:64], str(body.get("password") or "")[:256]
        user = None
        if name and password:
            async with hash_slots:  # at most a couple of PBKDF2 runs at once
                user = await asyncio.to_thread(auth.check_password, name, password)
        if user is None:
            log.info("login failed for %r from %s", name[:32], client)
            return JSONResponse({"error": "ユーザー名またはパスワードが違います。"}, status_code=401)
        auth.attempt_succeeded(client)
        log.info("login: %s", user["name"])
        response = JSONResponse({"ok": True, "user": public_user(user)})
        response.set_cookie(COOKIE, auth.issue(user), max_age=int(auth.ttl), path="/", httponly=True,
                            samesite="lax", secure=request.url.scheme == "https")
        return response

    @app.post("/api/signup")
    async def signup(request: Request) -> JSONResponse:
        """A visitor makes their own account (auth.signup) and is signed in with it. Always a visitor."""
        auth = state.auth
        if not auth.signup:
            return JSONResponse({"error": "この会場ではその場での登録を受け付けていません。"}, status_code=404)
        if not origin_allowed(request.headers.get("origin"), request.headers.get("host")):
            return JSONResponse({"error": "forbidden"}, status_code=403)
        client = request.client.host if request.client else "?"
        wait = auth.begin_signup(client)
        if wait:
            when = f"{int(wait) + 1}秒" if wait < 60 else f"{int(wait // 60) + 1}分"
            return JSONResponse({"error": f"登録が集中しています。{when}ほど待ってからもう一度試してください。"}, status_code=429)
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            body = {}
        body = body if isinstance(body, dict) else {}
        name = str(body.get("username") or "").strip()[:64]
        password = str(body.get("password") or "")[:256]
        display = str(body.get("display") or "")[:200]
        problem = auth.signup_problem(name, password)
        if problem:
            return JSONResponse({"error": problem}, status_code=400)
        try:  # a crowd signing up after the URL goes on screen: wait a little for a hash slot
            await asyncio.wait_for(hash_slots.acquire(), timeout=8)
        except asyncio.TimeoutError:
            return JSONResponse({"error": "混み合っています。数秒待ってからもう一度試してください。"}, status_code=429)
        try:
            user = await asyncio.to_thread(auth.create_visitor, name, password, display)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        finally:
            hash_slots.release()
        log.info("signup: %s", user["name"])
        response = JSONResponse({"ok": True, "user": public_user(user)})
        response.set_cookie(COOKIE, auth.issue(user), max_age=int(auth.ttl), path="/", httponly=True,
                            samesite="lax", secure=request.url.scheme == "https")
        return response

    @app.post("/api/logout")
    async def logout(request: Request) -> JSONResponse:
        if not origin_allowed(request.headers.get("origin"), request.headers.get("host")):
            return JSONResponse({"error": "forbidden"}, status_code=403)
        response = JSONResponse({"ok": True})
        response.delete_cookie(COOKIE, path="/")
        return response

    @app.get("/api/health")
    async def health() -> dict:
        return {"status": "ok", "providers": {"llm": state.llm.available, "tts": state.tts.available,
                                              "asr": state.asr.available}}

    @app.get("/api/gallery")
    async def gallery() -> dict:
        return state.payload()

    @app.post("/api/reload")
    async def reload(request: Request) -> dict:
        if not state.owner(state.auth.user_from(request.cookies), request.client.host if request.client else None,
                           request.headers.get("origin")):
            raise HTTPException(status_code=403, detail="only the gallery owner can reload")
        state.reload()
        return {"ok": True}

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket) -> None:
        origin = ws.headers.get("origin")
        if not origin_allowed(origin, ws.headers.get("host")):
            log.warning("refused a WebSocket from origin %s", origin)
            await ws.close(code=1008)
            return
        user = state.auth.user_from(ws.cookies)
        if state.auth.enabled and state.auth.protect == "site" and user is None:
            await ws.close(code=1008)  # the whole site is behind the login
            return
        await ws.accept()
        session = GuideSession(ws, state)
        session.user = user
        # owner-only actions (presentation, live add / reset): a signed-in owner (or, without login, this machine)
        session.trusted = state.owner(user, ws.client.host if ws.client else None, origin)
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

    @app.websocket("/ws/show")
    async def show_relay(ws: WebSocket) -> None:
        """Presenter console <-> stage window when they are on different devices (PROTOCOL.md).
        The console drives the stage (and the live add), so: the owner only, from a same-site page."""
        origin = ws.headers.get("origin")
        client = ws.client.host if ws.client else None
        user = state.auth.user_from(ws.cookies)
        if not origin_allowed(origin, ws.headers.get("host")) or not state.owner(user, client, origin):
            log.warning("refused a show relay connection from %s (origin %s)", client, origin)
            await ws.close(code=1008)
            return
        await ws.accept()
        await state.relay.run(ws, f"{user['name'] if user else 'local'}@{client}")

    @app.websocket("/ws/presence")
    async def presence(ws: WebSocket) -> None:
        """Visitors see each other in the hall (PROTOCOL.md). Same login rule as /ws; the name
        shown to the others is the account's display name, never something the page sends."""
        origin = ws.headers.get("origin")
        user = state.auth.user_from(ws.cookies)
        refuse = not origin_allowed(origin, ws.headers.get("host")) or not state.presence.enabled
        if refuse or (state.auth.enabled and state.auth.protect == "site" and user is None):
            await ws.close(code=1008)
            return
        if state.presence.full:
            log.warning("presence: %d connections, refusing more (presence.max_connections)", len(state.presence.visitors))
            await ws.close(code=1013)
            return
        await ws.accept()
        name = (user.get("display") or user["name"]) if user else "ゲスト"
        host = state.auth.enabled and user is not None and user["role"] == "owner"
        await state.presence.run(ws, str(name), host)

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
