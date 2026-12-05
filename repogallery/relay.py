"""Presenter console <-> stage window across devices (/ws/show).

Inside one browser the two pages talk over a BroadcastChannel. That cannot reach another device, so
with the console on a phone (through a tunnel, or on Colab) the server relays the same messages:
every message from one peer goes to all the other peers, exactly like the channel. Only the owner may
connect (app.py checks that before handing the socket over); the pages drop a message that arrives
over both paths by its id.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections import deque

from fastapi import WebSocket, WebSocketDisconnect

log = logging.getLogger(__name__)

KINDS = {"state", "cmd", "claim", "hello"}
MAX_CHARS = 64_000      # a state message (beat texts, subtitle) is a few KB
QUEUE = 64              # messages waiting for one slow peer; the oldest are dropped
RATE = (150, 10.0)      # at most 150 messages per 10 s from one peer (the stage sends a state per subtitle)
SEND_TIMEOUT = 5.0      # a peer that cannot take a message for this long is disconnected


def clean(text: str) -> str | None:
    """A relayable message as compact JSON, or None (not JSON, not a known kind, oversized id)."""
    if len(text) > MAX_CHARS:
        return None
    try:
        msg = json.loads(text)
    except (ValueError, RecursionError):
        return None
    if not isinstance(msg, dict) or not isinstance(msg.get("kind"), str) or msg["kind"] not in KINDS:
        return None
    mid = msg.get("mid")
    if mid is not None and (not isinstance(mid, str) or len(mid) > 64):
        return None
    return json.dumps(msg, ensure_ascii=False, separators=(",", ":"))


class ShowRelay:
    def __init__(self) -> None:
        self.peers: dict[WebSocket, asyncio.Queue[str]] = {}

    @property
    def count(self) -> int:
        return len(self.peers)

    async def run(self, ws: WebSocket, who: str) -> None:
        """Serve one accepted socket until it closes."""
        queue: asyncio.Queue[str] = asyncio.Queue(QUEUE)
        self.peers[ws] = queue
        sender = asyncio.create_task(send_loop(ws, queue))
        stamps: deque[float] = deque()
        log.info("show relay: %s joined (%d connected)", who, len(self.peers))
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
                msg = clean(text)
                if msg is None:
                    continue
                for peer, q in list(self.peers.items()):
                    if peer is not ws:
                        offer(q, msg)
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            self.peers.pop(ws, None)
            sender.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await sender
            log.info("show relay: %s left (%d connected)", who, len(self.peers))


async def send_loop(ws: WebSocket, queue: asyncio.Queue[str]) -> None:
    """Send queued messages one by one (a slow peer never blocks the others)."""
    try:
        while True:
            text = await queue.get()
            await asyncio.wait_for(ws.send_text(text), SEND_TIMEOUT)
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 — stuck or gone: close it, its receive loop then cleans up
        with contextlib.suppress(Exception):
            await ws.close(code=1011)


def offer(queue: asyncio.Queue[str], msg: str) -> None:
    """Queue a message; when the peer is far behind, drop its oldest one."""
    if queue.full():
        with contextlib.suppress(asyncio.QueueEmpty):
            queue.get_nowait()
    with contextlib.suppress(asyncio.QueueFull):
        queue.put_nowait(msg)
