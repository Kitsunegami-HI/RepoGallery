"""Visitors see each other in the hall (/ws/presence).

Every exhibition page says where it stands (`at`: the station it is looking at — an exhibit id,
"profile", or null for the entrance) and whether its guide is talking with it (`busy`). The server
keeps one small record per connection and tells everybody else when it changes; the pages draw each
record as a translucent figure at that station. Only changes travel (a few messages per visitor per
minute), so it stays light over a tunnel and on Colab.

A connection is invisible until it first says `at`, so the presentation stage and the invitation
screen can watch (and count) without appearing. Names come from the login, never from the page.

Comments (弾幕, gallery.yaml `danmaku:`) travel on the same socket: a visitor in the hall says one
line (`say`), and every other page lets it drift across the screen. One line per few seconds per
visitor, a few dozen characters, control characters dropped; lines with a blocked word reach nobody
(the sender's own page still shows it, so nobody is encouraged to try variants).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import secrets
import time
import unicodedata
from collections import deque
from dataclasses import dataclass, field

from fastapi import WebSocket, WebSocketDisconnect

from .relay import QUEUE, offer, send_loop

log = logging.getLogger(__name__)

MAX_CHARS = 800                       # {"type":"at","at":"<64 chars>"}, {"type":"busy",…}, {"type":"say","text":…}
SAY_RAW = 400                         # longest comment accepted before cleaning (then cut to danmaku.max_chars)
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
    elif kind == "say" and isinstance(msg.get("text"), str) and len(msg["text"]) <= SAY_RAW:
        return {"type": "say", "text": msg["text"]}
    return None


def clean_comment(text: str, limit: int) -> str:
    """One line: no control or formatting characters (bidi overrides included), spaces collapsed."""
    text = " ".join(text.split())  # tabs and line breaks become spaces first
    text = "".join(ch for ch in text if unicodedata.category(ch)[0] != "C")
    return " ".join(text.split())[:limit]


def dumps(msg: dict) -> str:
    return json.dumps(msg, ensure_ascii=False, separators=(",", ":"))


class Presence:
    def __init__(self) -> None:
        self.visitors: dict[WebSocket, Visitor] = {}
        self._seq = 0
        self.configure({})
        self.configure_danmaku({})

    def configure(self, cfg: dict) -> None:
        """gallery.yaml `presence:` (re-applied on reload; open connections stay)."""
        self.enabled = bool(cfg.get("enabled", True))
        self.show_names = bool(cfg.get("show_names", True))
        self.on_stage = bool(cfg.get("on_stage", True))
        try:
            self.max = max(1, int(cfg.get("max_connections", 150)))
        except (TypeError, ValueError):
            self.max = 150

    def configure_danmaku(self, cfg: dict) -> None:
        """gallery.yaml `danmaku:` (needs presence: it rides on the same socket)."""
        self.dm_enabled = bool(cfg.get("enabled", True))
        self.dm_on_stage = bool(cfg.get("on_stage", True))
        try:
            self.dm_chars = min(100, max(1, int(cfg.get("max_chars", 40))))
        except (TypeError, ValueError):
            self.dm_chars = 40
        try:
            self.dm_cooldown = min(60.0, max(0.5, float(cfg.get("cooldown", 3))))
        except (TypeError, ValueError):
            self.dm_cooldown = 3.0
        words = cfg.get("blocked_words") or []
        self.dm_blocked = [str(w).casefold() for w in (words if isinstance(words, list) else [words]) if str(w).strip()]

    def public(self) -> dict:
        return {"enabled": self.enabled, "names": self.show_names, "on_stage": self.on_stage}

    def danmaku_public(self) -> dict:
        return {"enabled": self.enabled and self.dm_enabled, "on_stage": self.dm_on_stage,
                "max_chars": self.dm_chars, "cooldown": self.dm_cooldown}

    def _say(self, me: Visitor, raw: str) -> None:
        text = clean_comment(raw, self.dm_chars)
        if not text:
            return
        folded = text.casefold()
        if any(w in folded for w in self.dm_blocked):
            log.info("danmaku: #%d's line held back (blocked word)", me.no)
            return
        log.info("danmaku #%d: %s", me.no, text)
        self._broadcast(me, {"type": "say", "id": me.id, "name": me.name, "host": me.host, "text": text})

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
        said = -1e9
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
                elif msg["type"] == "say":
                    # only someone in the hall, with comments on, and not faster than the cooldown
                    # (a little slack: the page waits the same time, and clocks differ)
                    if me.visible and self.dm_enabled and now - said >= self.dm_cooldown - 0.25:
                        said = now
                        self._say(me, msg["text"])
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
