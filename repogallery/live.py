"""Add a repository while the gallery is running — the stage's "watch it appear" moment.

    exhibit.pending → exhibit.progress (meta / media / text / code) → exhibit.added | exhibit.failed

Owner-only: with login on, a signed-in owner account; with login off, a WebSocket from this
machine. `live_add.enabled` must be on (turn it off if the gallery is public without login).
Added repos are remembered in data/added.json; they can never run command demos (only gallery.yaml can).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

import httpx

from .ingest import forget_added, ingest_one, new_entry, parse_repo, purge_generated, remember_added
from .providers import build_llm

if TYPE_CHECKING:
    from .app import AppState

log = logging.getLogger(__name__)


class LiveAddError(Exception):
    """The add could not start (disabled, not a repository, another add running)."""


@dataclass
class LiveJob:
    id: str
    repo: str
    existing: bool = False
    card: dict | None = None
    error: str | None = None
    stage: str = "start"
    done: asyncio.Event = field(default_factory=asyncio.Event)
    task: asyncio.Task | None = None
    started: float = field(default_factory=time.monotonic)
    # a re-run of the beat (after an interrupt / ← during the wait) picks this job up again
    resumed: bool = False
    introduced: bool = False

    @property
    def running(self) -> bool:
        return not self.done.is_set()

    async def wait(self, timeout: float) -> bool:
        """True when the exhibit is ready."""
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(self.done.wait(), timeout)
        return self.card is not None


class LiveAdder:
    def __init__(self, app: "AppState"):
        self.app = app
        self.job: LiveJob | None = None

    @property
    def cfg(self) -> dict:
        return self.app.settings.live_add

    @property
    def enabled(self) -> bool:
        return bool(self.cfg.get("enabled", False))

    @property
    def reserve(self) -> int:
        """Empty frames kept in the hall so a new exhibit has somewhere to appear."""
        return max(0, int(self.cfg.get("reserve_slots", 1) or 0)) if self.enabled else 0

    @property
    def timeout(self) -> float:
        return float(self.cfg.get("timeout", 90))

    async def start(self, repo_text: str) -> LiveJob:
        if not self.enabled:
            raise LiveAddError("live_add.enabled is off in gallery.yaml")
        repo = parse_repo(repo_text)
        if repo is None:
            raise LiveAddError(f"not a GitHub repository: {repo_text!r}")
        last = self.job
        if last is not None and last.repo.lower() == repo.lower() and (last.running or (last.card and not last.introduced)):
            # the same add again (the presenter interrupted or went back during the wait):
            # keep waiting for that job / introduce what it made, instead of failing or "already shown"
            last.resumed = True
            return last
        if last is not None and last.running:
            raise LiveAddError(f"{last.repo} is still being added")
        entry = new_entry(self.app.settings, repo)
        known = self.app.gallery.get(entry["id"])
        if known is not None and known.ready:
            job = LiveJob(known.id, repo, existing=True, card=self.app.public_card(known))
            job.done.set()
            return job
        job = LiveJob(entry["id"], repo)
        self.job = job
        await self.app.broadcast("exhibit.pending", id=job.id, repo=repo, title=repo.split("/")[-1])
        job.task = asyncio.create_task(self._run(job, entry))
        return job

    async def _run(self, job: LiveJob, entry: dict) -> None:
        settings = self.app.settings
        llm = build_llm(settings, "live_llm")
        token = settings.secret(settings.github.get("token_env"))

        async def progress(stage: str, **data) -> None:
            job.stage = stage
            await self.app.broadcast("exhibit.progress", id=job.id, stage=stage, **data)

        try:
            if not llm.available:
                raise RuntimeError("LLM is not configured")
            async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=10.0), follow_redirects=True) as http:
                await asyncio.wait_for(ingest_one(settings, entry, llm, http, token, force=True, progress=progress,
                                                  code_wait=2.0), self.timeout)
            if entry.get("added"):
                remember_added(settings, entry["repo"], job.id)
            self.app.gallery.reload()
            exhibit = self.app.gallery.get(job.id)
            if exhibit is None or not exhibit.ready:
                raise RuntimeError("the card was not written")
            job.card = self.app.public_card(exhibit)
            log.info("live add %s ready in %.1fs", job.id, time.monotonic() - job.started)
            await self.app.broadcast("exhibit.added", exhibit=job.card)
        except asyncio.CancelledError:
            job.error = "cancelled"
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("live add %s failed: %s: %s", job.repo, type(exc).__name__, exc)
            job.error = "時間切れ" if isinstance(exc, TimeoutError) else f"{type(exc).__name__}: {exc}"[:160]
            if entry.get("added"):
                purge_generated(settings, job.id)
            await self.app.broadcast("exhibit.failed", id=job.id, message=job.error)
        finally:
            job.done.set()
            with contextlib.suppress(Exception):
                await llm.client.close()

    async def _cancel_running(self) -> str | None:
        job = self.job
        if job is None or not job.running or job.task is None:
            return None
        job.task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await job.task
        purge_generated(self.app.settings, job.id)
        return job.id

    async def remove(self, ex_id: str) -> bool:
        cancelled = await self._cancel_running() if self.job and self.job.id == ex_id else None
        ok = forget_added(self.app.settings, ex_id) or cancelled is not None
        if ok:
            self.app.gallery.reload()
            await self.app.broadcast("exhibit.removed", id=ex_id)
        return ok

    async def reset(self) -> list[str]:
        """Remove every added exhibit (rehearsal reset). gallery.yaml entries are never touched."""
        removed = []
        cancelled = await self._cancel_running()
        if cancelled:
            removed.append(cancelled)
        for entry in self.app.settings.added_exhibits:
            if forget_added(self.app.settings, entry["id"]) and entry["id"] not in removed:
                removed.append(entry["id"])
        self.app.gallery.reload()
        for ex_id in removed:
            await self.app.broadcast("exhibit.removed", id=ex_id)
        log.info("live add reset: removed %s", removed or "nothing")
        return removed
