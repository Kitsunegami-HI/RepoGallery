"""Speech-to-text providers."""

from __future__ import annotations

import logging
from typing import Protocol

import httpx

log = logging.getLogger(__name__)


class ASR(Protocol):
    available: bool

    async def transcribe(self, wav: bytes) -> str: ...


class NullASR:
    available = False

    async def transcribe(self, wav: bytes) -> str:
        return ""


class FishASR:
    def __init__(self, cfg: dict, api_key: str):
        from fish_audio_sdk import Session

        self.available = bool(api_key)
        self.language = cfg.get("language") or None
        self.session = Session(api_key or "missing")
        old = self.session._async_client
        self.session._async_client = httpx.AsyncClient(
            base_url=str(old.base_url), headers=old.headers,
            timeout=httpx.Timeout(30.0, connect=10.0),
            limits=httpx.Limits(max_connections=4, max_keepalive_connections=2, keepalive_expiry=120.0),
        )

    async def transcribe(self, wav: bytes) -> str:
        from fish_audio_sdk import ASRRequest

        # ignore_timestamps must be an explicit bool: the SDK serialises None as msgpack nil → HTTP 400.
        kw: dict = {"audio": wav, "ignore_timestamps": False}
        if self.language:
            kw["language"] = self.language
        resp = await self.session.asr.awaitable(ASRRequest(**kw))
        return (resp.text or "").strip()
