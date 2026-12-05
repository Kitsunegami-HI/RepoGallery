"""Settings: gallery.yaml (no secrets) + .env (secrets, referenced by `*_env` names).

Every provider (LLM / TTS / ASR / GitHub) is configured in gallery.yaml; keys are read
from environment variables whose *names* the YAML gives, so no key ever lives in code.
"""

from __future__ import annotations

import copy
import json
import logging
import os
from pathlib import Path
from typing import Any

import yaml
from dotenv import load_dotenv

log = logging.getLogger(__name__)

ROOT = Path(__file__).resolve().parent.parent


def deep_merge(base: dict, override: dict | None) -> dict:
    """Recursively merge `override` into a copy of `base` (override wins)."""
    out = copy.deepcopy(base)
    for key, value in (override or {}).items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = deep_merge(out[key], value)
        else:
            out[key] = copy.deepcopy(value)
    return out


class Settings:
    def __init__(self, path: str | Path | None = None):
        # .env never overrides variables that are already set (e.g. by docker/compose).
        load_dotenv(ROOT / ".env")
        self.path = Path(path or os.environ.get("REPOGALLERY_CONFIG") or ROOT / "gallery.yaml").resolve()
        self.root = self.path.parent
        self.raw: dict[str, Any] = yaml.safe_load(self.path.read_text(encoding="utf-8")) or {}
        # REPOGALLERY_PROFILE=<name> (environment or .env): gallery.yaml's profiles.<name> laid over the rest,
        # e.g. `gemini` on Colab. A name that is not there is an error, never a silent fallback.
        self.profile = os.environ.get("REPOGALLERY_PROFILE", "").strip() or None
        if self.profile:
            profiles = self.raw.get("profiles") if isinstance(self.raw.get("profiles"), dict) else {}
            if not isinstance(profiles.get(self.profile), dict):
                raise ValueError(f"REPOGALLERY_PROFILE={self.profile}: gallery.yaml has no profiles.{self.profile} "
                                 f"(available: {', '.join(profiles) or 'none'})")
            self.raw = deep_merge(self.raw, profiles[self.profile])

    # ── sections ────────────────────────────────────────────────
    def section(self, name: str) -> dict:
        value = self.raw.get(name)
        return value if isinstance(value, dict) else {}

    @property
    def site(self) -> dict:
        return self.section("site")

    @property
    def server(self) -> dict:
        return self.section("server")

    @property
    def guide(self) -> dict:
        return self.section("guide")

    @property
    def modes(self) -> dict:
        return self.section("modes")

    @property
    def speech(self) -> dict:
        return self.section("speech")

    @property
    def github(self) -> dict:
        return self.section("github")

    @property
    def exhibits(self) -> list[dict]:
        """The owner's list in gallery.yaml (the only place demos may run commands)."""
        return [e for e in (self.raw.get("exhibits") or []) if isinstance(e, dict) and e.get("repo")]

    @property
    def live_add(self) -> dict:
        return self.section("live_add")

    @property
    def added_path(self) -> Path:
        return self.data_dir / "added.json"

    @property
    def live_presets(self) -> dict[str, dict]:
        """Owner settings for repositories that will be added live (`live_add.presets`, keyed by
        owner/name): the same fields as an exhibits entry, except demos — a live-added exhibit
        never runs anything. Written in gallery.yaml, so `code: true` here is the owner's consent."""
        raw = self.live_add.get("presets")
        out: dict[str, dict] = {}
        for repo, cfg in (raw.items() if isinstance(raw, dict) else []):
            if isinstance(cfg, dict):
                out[str(repo).strip().lower()] = {k: v for k, v in cfg.items() if k not in ("repo", "demo", "added")}
        return out

    def preset_for(self, repo: str) -> dict:
        return copy.deepcopy(self.live_presets.get(repo.strip().lower(), {}))

    @property
    def added_exhibits(self) -> list[dict]:
        """Repositories added while the gallery was running (data/added.json) + their presets."""
        try:
            raw = json.loads(self.added_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return []
        return [{**self.preset_for(str(e["repo"])), "repo": str(e["repo"]), "id": str(e["id"]), "added": True}
                for e in (raw if isinstance(raw, list) else []) if isinstance(e, dict) and e.get("repo") and e.get("id")]

    @property
    def all_exhibits(self) -> list[dict]:
        from .exhibits import exhibit_id  # exhibits imports this module

        owner = self.exhibits
        taken = {exhibit_id(e) for e in owner}
        return owner + [e for e in self.added_exhibits if e["id"] not in taken]

    @property
    def language(self) -> str:
        return str(self.site.get("language") or "ja")

    def mode(self, name: str) -> dict:
        value = self.modes.get(name)
        return value if isinstance(value, dict) else {}

    def provider(self, name: str) -> dict:
        providers = self.section("providers")
        cfg = providers.get(name) if isinstance(providers.get(name), dict) else {}
        if name == "ingest_llm":  # inherits everything it does not override from `llm`
            cfg = deep_merge(providers.get("llm") or {}, cfg)
        elif name == "live_llm":  # live add: inherits from ingest_llm (and so from llm)
            cfg = deep_merge(self.provider("ingest_llm"), cfg)
        return cfg

    # ── secrets & files ────────────────────────────────────────
    @staticmethod
    def secret(env_name: str | None) -> str:
        return os.environ.get(env_name, "").strip() if env_name else ""

    def path_of(self, rel: str | None) -> Path | None:
        return (self.root / rel).resolve() if rel else None

    def read_text(self, rel: str | None) -> str:
        path = self.path_of(rel)
        if path is None:
            return ""
        if not path.exists():
            log.warning("config file not found: %s", rel)
            return ""
        return path.read_text(encoding="utf-8")

    @property
    def data_dir(self) -> Path:
        return self.root / "data"

    @property
    def cards_dir(self) -> Path:
        return self.data_dir / "exhibits"

    @property
    def media_dir(self) -> Path:
        return self.data_dir / "media"

    @property
    def assets_dir(self) -> Path:
        return self.root / "assets"
