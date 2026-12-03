"""Live demos.

kind url     → shown in an iframe overlay
kind video   → shown in a video overlay
kind command → a process started on this machine. Only commands written in the
               owner's gallery.yaml are ever run (never from a repo's own metadata).
               Optional `ready_url` is polled before the overlay opens `open_url`.
"""

from __future__ import annotations

import asyncio
import logging
import shlex
import subprocess
import sys
from typing import TYPE_CHECKING

import httpx

from .exhibits import as_url

if TYPE_CHECKING:
    from .config import Settings
    from .exhibits import Exhibit

log = logging.getLogger(__name__)


class DemoError(RuntimeError):
    pass


def _checked(url) -> str:
    """Only http(s) URLs or same-origin paths reach the demo iframe / video (never javascript: etc.)."""
    u = str(url or "").strip()
    if u.lower().startswith(("http://", "https://")) or (u.startswith("/") and not u.startswith("//")):
        return u
    raise DemoError(f"refusing demo address {u[:40]!r}")


class DemoManager:
    def __init__(self, settings: "Settings"):
        self.settings = settings
        self.procs: dict[str, asyncio.subprocess.Process] = {}

    async def open(self, exhibit: "Exhibit") -> dict:
        demo = exhibit.demo
        if not demo:
            raise DemoError("no demo")
        kind = demo.get("kind")
        title = demo.get("label") or exhibit.title
        if kind == "url":
            return {"action": "demo.open", "exhibit_id": exhibit.id, "kind": "url", "url": _checked(demo.get("url")),
                    "title": title}
        if kind == "video":
            return {"action": "demo.open", "exhibit_id": exhibit.id, "kind": "video",
                    "url": _checked(as_url(demo.get("src") or demo.get("url"))), "title": title}
        if kind == "command":
            if exhibit.entry.get("demo") is not demo:  # defence in depth: owner config only
                raise DemoError("command demos must be defined in gallery.yaml")
            await self._start(exhibit.id, demo)
            if demo.get("open_url"):
                return {"action": "demo.open", "exhibit_id": exhibit.id, "kind": "url",
                        "url": _checked(demo["open_url"]), "title": title}
            return {"action": "demo.open", "exhibit_id": exhibit.id, "kind": "native", "title": title}
        raise DemoError(f"unknown demo kind {kind!r}")

    async def _start(self, ex_id: str, demo: dict) -> None:
        proc = self.procs.get(ex_id)
        if proc is None or proc.returncode is not None:
            command = demo.get("command")
            cwd = str(self.settings.path_of(demo["cwd"])) if demo.get("cwd") else str(self.settings.root)
            flags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
            if isinstance(command, list):
                proc = await asyncio.create_subprocess_exec(*map(str, command), cwd=cwd, creationflags=flags)
            elif isinstance(command, str):
                proc = await asyncio.create_subprocess_shell(command, cwd=cwd, creationflags=flags)
            else:
                raise DemoError("demo.command missing")
            self.procs[ex_id] = proc
            log.info("demo %s started (pid %s): %s", ex_id, proc.pid, command if isinstance(command, str) else shlex.join(map(str, command)))
        ready_url = demo.get("ready_url")
        if ready_url:
            deadline = asyncio.get_running_loop().time() + float(demo.get("wait_s", 60))
            async with httpx.AsyncClient(timeout=3) as client:
                while True:
                    try:
                        if (await client.get(ready_url)).status_code < 500:
                            return
                    except httpx.HTTPError:
                        pass
                    if asyncio.get_running_loop().time() > deadline:
                        raise DemoError(f"{ready_url} not ready")
                    await asyncio.sleep(0.5)

    async def close(self, ex_id: str | None = None) -> None:
        """Called when a demo overlay closes; processes keep running unless keep_running is false."""
        for key, proc in list(self.procs.items()):
            if ex_id and key != ex_id:
                continue
            if proc.returncode is None and self._stop_on_close(key):
                proc.terminate()
                self.procs.pop(key, None)

    def _stop_on_close(self, ex_id: str) -> bool:
        for entry in self.settings.exhibits:
            if entry.get("id") == ex_id and isinstance(entry.get("demo"), dict):
                return entry["demo"].get("keep_running") is False
        return False

    async def shutdown(self) -> None:
        for proc in self.procs.values():
            if proc.returncode is None:
                proc.terminate()
        self.procs.clear()
