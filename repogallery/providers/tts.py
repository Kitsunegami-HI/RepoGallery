"""Text-to-speech providers.

FishAudio is used per *sentence* (whole-sentence HTTP streaming), not the live
websocket: the live endpoint non-deterministically repeats a sentence's tail
(found in the open-day project). The SDK's async client is replaced by one with a
long keep-alive so consecutive turns reuse the warm TLS connection.
"""

from __future__ import annotations

import asyncio
import logging
from typing import AsyncIterator, Protocol

import httpx

log = logging.getLogger(__name__)


class TTS(Protocol):
    available: bool
    tag_style: str  # "bracket" | "paren" | "none": which inline tags the engine understands

    def stream(self, text: str, cancelled: asyncio.Event) -> AsyncIterator[bytes]: ...

    async def ping(self) -> None: ...


class NullTTS:
    """Text-only mode (no key / provider 'none')."""

    available = False
    tag_style = "none"

    async def stream(self, text: str, cancelled: asyncio.Event) -> AsyncIterator[bytes]:
        if False:  # pragma: no cover
            yield b""

    async def ping(self) -> None:
        return None


class FishTTS:
    def __init__(self, cfg: dict, api_key: str):
        from fish_audio_sdk import Session

        self.available = bool(api_key)
        self.tag_style = str(cfg.get("tag_style") or "bracket")
        self.backend = str(cfg.get("model") or "s1")
        self.reference_id = cfg.get("reference_id") or None
        self.latency = str(cfg.get("latency") or "balanced")
        self.format = str(cfg.get("format") or "mp3")
        self.prosody = cfg.get("prosody") or None  # {speed, volume}
        self.session = Session(api_key or "missing")
        old = self.session._async_client
        self.session._async_client = httpx.AsyncClient(
            base_url=str(old.base_url), headers=old.headers,
            timeout=httpx.Timeout(30.0, connect=10.0),
            limits=httpx.Limits(max_connections=10, max_keepalive_connections=6, keepalive_expiry=120.0),
        )

    def _request(self, text: str):
        from fish_audio_sdk import Prosody, TTSRequest

        kw: dict = {"text": text, "format": self.format, "latency": self.latency, "reference_id": self.reference_id}
        if self.prosody:
            kw["prosody"] = Prosody(**self.prosody)
        return TTSRequest(**kw)

    async def stream(self, text: str, cancelled: asyncio.Event) -> AsyncIterator[bytes]:
        agen = self.session.tts.awaitable(self._request(text), backend=self.backend)
        try:
            async for chunk in agen:
                if cancelled.is_set():
                    return
                if chunk:
                    yield chunk
        finally:
            await agen.aclose()

    async def ping(self) -> None:
        await self.session.get_api_credit.awaitable()
