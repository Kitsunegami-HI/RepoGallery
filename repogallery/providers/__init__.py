"""Provider factories: every backend service is chosen in gallery.yaml (`providers:`)."""

from __future__ import annotations

import logging

from ..config import Settings
from .asr import ASR, FishASR, NullASR
from .llm import LLM
from .tts import TTS, FishTTS, NullTTS

log = logging.getLogger(__name__)


def build_llm(settings: Settings, name: str = "llm") -> LLM:
    cfg = settings.provider(name)
    kind = cfg.get("kind", "openai")
    if kind != "openai":
        raise ValueError(f"providers.{name}.kind={kind!r} is not supported (use 'openai' for any OpenAI-compatible API)")
    key = settings.secret(cfg.get("api_key_env"))
    if not key:
        log.warning("providers.%s: env %s is empty — LLM disabled", name, cfg.get("api_key_env"))
    return LLM(cfg, key)


def build_tts(settings: Settings) -> TTS:
    cfg = settings.provider("tts")
    kind = cfg.get("kind", "none")
    if kind == "fishaudio":
        key = settings.secret(cfg.get("api_key_env"))
        if key:
            return FishTTS(cfg, key)
        log.warning("providers.tts: env %s is empty — text-only mode", cfg.get("api_key_env"))
    elif kind not in ("none", ""):
        log.warning("providers.tts.kind=%r unknown — text-only mode", kind)
    return NullTTS()


def build_asr(settings: Settings) -> ASR:
    cfg = settings.provider("asr")
    kind = cfg.get("kind", "none")
    if kind == "fishaudio":
        key = settings.secret(cfg.get("api_key_env"))
        if key:
            return FishASR(cfg, key)
        log.warning("providers.asr: env %s is empty — voice input disabled", cfg.get("api_key_env"))
    elif kind not in ("none", ""):
        log.warning("providers.asr.kind=%r unknown — voice input disabled", kind)
    return NullASR()
