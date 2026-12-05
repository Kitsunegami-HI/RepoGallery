"""Visitors see each other in the hall (/ws/presence).

Every exhibition page says where it stands (`at`: the station it is looking at — an exhibit id,
"profile", or null for the entrance) and whether its guide is talking with it (`busy`). The server
keeps one small record per connection and tells everybody else when it changes; the pages draw each
record as a translucent figure at that station. Only changes travel (a few messages per visitor per
minute), so it stays light over a tunnel and on Colab.

A connection is invisible until it first says `at`, so the presentation stage and the invitation
screen can watch (and count) without appearing. Names come from the login, never from the page.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import secrets
import time
from collections import deque
from dataclasses import dataclass, field

from fastapi import WebSocket, WebSocketDisconnect

from .relay import QUEUE, offer, send_loop

log = logging.getLogger(__name__)

MAX_CHARS = 200                       # {"type":"at","at":"<64 chars>"} and {"type":"busy","on":true}
STATION = re.compile(r"[A-Za-z0-9_.:\-]{1,64}")
RATE = (40, 10.0)                     # at most 40 messages per 10 s from one page (it sends on change only)
NAME_LEN = 24


@dataclass(eq=False)
class Visitor:
    id: str
    no: int
    name: str
    host: bool
    queue: asyncio.Queue = field(repr=False)
    visible: bool = False
    at: str | None = None
    busy: bool = False

    def public(self) -> dict:
        return {"id": self.id, "no": self.no, "name": self.name, "host": self.host, "at": self.at, "busy": self.busy}


def parse(text: str) -> dict | None:
    """A known message with valid fields, or None."""
    if len(text) > MAX_CHARS:
        return None
    try:
        msg = json.loads(text)
    except (ValueError, RecursionError):
        return None
    if not isinstance(msg, dict):
        return None
    kind = msg.get("type")
    if kind == "at":
        at = msg.get("at")
        if at is None or (isinstance(at, str) and STATION.fullmatch(at)):
            return {"type": "at", "at": at}
    elif kind == "busy" and isinstance(msg.get("on"), bool):
        return {"type": "busy", "on": msg["on"]}
    return None


def dumps(msg: dict) -> str:
    return json.dumps(msg, ensure_ascii=False, separators=(",", ":"))


class Presence:
    def __init__(self) -> None:
        self.visitors: dict[WebSocket, Visitor] = {}
        self._seq = 0
        self.configure({})

    def configure(self, cfg: dict) -> None:
        """gallery.yaml `presence:` (re-applied on reload; open connections stay)."""
        self.enabled = bool(cfg.get("enabled", True))
        self.show_names = bool(cfg.get("show_names", True))
        self.on_stage = bool(cfg.get("on_stage", True))
        try:
            self.max = max(1, int(cfg.get("max_connections", 150)))
        except (TypeError, ValueError):
            self.max = 150

    def public(self) -> dict:
        return {"enabled": self.enabled, "names": self.show_names, "on_stage": self.on_stage}

    @property
    def full(self) -> bool:
        return len(self.visitors) >= self.max

    @property
    def count(self) -> int:
        return sum(1 for v in self.visitors.values() if v.visible)

    def _broadcast(self, source: Visitor, msg: dict) -> None:
        text = dumps(msg)
        for v in list(self.visitors.values()):
            if v is not source:
                offer(v.queue, text)

    async def run(self, ws: WebSocket, name: str, host: bool) -> None:
        """Serve one accepted socket until it closes."""
        self._seq += 1
        me = Visitor(id=secrets.token_hex(5), no=self._seq, name=name[:NAME_LEN] if self.show_names else "",
                     host=host, queue=asyncio.Queue(QUEUE))
        self.visitors[ws] = me
        sender = asyncio.create_task(send_loop(ws, me.queue))
        offer(me.queue, dumps({"type": "hello", "you": me.id,
                               "peers": [v.public() for v in self.visitors.values() if v.visible and v is not me]}))
        stamps: deque[float] = deque()
        try:
            while True:
                frame = await ws.receive()
                if frame.get("type") == "websocket.disconnect":
                    break
                text = frame.get("text")
                if text is None:
                    continue
                now = time.monotonic()
                while stamps and now - stamps[0] > RATE[1]:
                    stamps.popleft()
                if len(stamps) >= RATE[0]:
                    continue
                stamps.append(now)
                msg = parse(text)
                if msg is None:
                    continue
                if msg["type"] == "at":
                    if me.visible and me.at == msg["at"]:
                        continue
                    me.at = msg["at"]
                    if not me.visible:
                        me.visible = True
                        self._broadcast(me, {"type": "join", **me.public()})
                        log.info("presence: visitor #%d entered (%d in the hall)", me.no, self.count)
                    else:
                        self._broadcast(me, {"type": "move", "id": me.id, "at": me.at})
                elif me.visible and me.busy != msg["on"]:
                    me.busy = msg["on"]
                    self._broadcast(me, {"type": "busy", "id": me.id, "on": me.busy})
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            self.visitors.pop(ws, None)
            sender.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await sender
            if me.visible:
                self._broadcast(me, {"type": "leave", "id": me.id})
                log.info("presence: visitor #%d left (%d in the hall)", me.no, self.count)
