"""Pre-show check (run at the venue, with the backend already running):

    uv run python scripts/preflight.py

Checks that the backend is up and the LLM, TTS and ASR all answer, and prints the real
latencies on the venue network. Costs one short LLM turn plus a few seconds of TTS/ASR.
Also checks what the live add needs (GitHub reachable, the run sheet's repositories exist)
and which exhibits the guide can read the source of.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from pathlib import Path

import httpx
import websockets
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
BASE = os.environ.get("REPOGALLERY_URL", "http://127.0.0.1:8770")
COOKIES: dict[str, str] = {}  # a session for the owner account when login is on (signed locally)
WS = BASE.replace("http", "ws", 1) + "/ws"


def ok(label: str, good: bool, detail: str = "") -> bool:
    print(f"  {'OK ' if good else 'NG '} {label}{('  ' + detail) if detail else ''}", flush=True)
    return good


async def guide_turn() -> tuple[float | None, int, str]:
    headers = {"Cookie": "; ".join(f"{k}={v}" for k, v in COOKIES.items())} if COOKIES else None
    async with websockets.connect(WS, max_size=None, additional_headers=headers) as ws:
        await ws.send(json.dumps({"type": "hello", "mode": "exhibition"}))
        t0 = time.perf_counter()
        await ws.send(json.dumps({"type": "greet"}))
        first, size, text = None, 0, ""
        while True:
            raw = await asyncio.wait_for(ws.recv(), 30)
            if isinstance(raw, bytes):
                first = first or time.perf_counter() - t0
                size += len(raw)
                continue
            msg = json.loads(raw)
            if msg["type"] == "message.end":
                text = msg["text"]
            if msg["type"] in ("audio.end", "error"):
                return first, size, text or msg.get("message", "")


async def asr_roundtrip() -> tuple[str, float]:
    from fish_audio_sdk import ASRRequest, Session, TTSRequest

    s = Session(os.environ.get("FISH_AUDIO_API_KEY", ""))
    wav = b"".join(s.tts(TTSRequest(text="こんにちは、聞こえますか。", format="wav", sample_rate=16000), backend="s1"))
    t0 = time.perf_counter()
    text = (await s.asr.awaitable(ASRRequest(audio=wav, language="ja", ignore_timestamps=False))).text
    return text, time.perf_counter() - t0


def check_login() -> bool:
    """Login (gallery.yaml auth): an owner account must exist; sign a session for it locally
    (this script runs on the same machine and reads the same signing key)."""
    sys.path.insert(0, str(ROOT))
    from repogallery.auth import COOKIE, AuthManager
    from repogallery.config import Settings

    auth = AuthManager(Settings())
    if not auth.enabled:
        ok("login", True, "disabled in gallery.yaml")
        return True
    users = auth.store.load()
    owner = next((u for u in users.values() if u.get("role", "owner") == "owner"), None)
    if owner is None:
        return ok("login accounts", False, "no owner account — run: uv run python -m repogallery user add <name>")
    COOKIES[COOKIE] = auth.issue(owner)
    blocked = httpx.get(f"{BASE}/api/gallery", timeout=5).status_code
    needs = "whole site" if auth.protect == "site" else "presentation / console / owner tools"
    return ok("login accounts", blocked in (200, 401), f"{len(users)} account(s), login needed for: {needs}"
              + (" — anonymous /api/gallery is refused" if blocked == 401 else ""))


def check_live_add(gallery: dict, show: dict | None) -> bool:
    live = gallery.get("live_add") or {}
    added = [e["id"] for e in gallery["exhibits"] if e.get("added")]
    if added:
        print(f"     note: already added live: {', '.join(added)} — reset before the show if you want to add them again")
    if not live.get("enabled"):
        ok("live add", True, "disabled")
        return True
    token = os.environ.get("GITHUB_TOKEN", "")
    headers = {"User-Agent": "RepoGallery", **({"Authorization": f"Bearer {token}"} if token else {})}
    good = True
    try:
        t0 = time.perf_counter()
        rate = httpx.get("https://api.github.com/rate_limit", headers=headers, timeout=10).json()["resources"]["core"]
        good &= ok("GitHub API (live add)", rate["remaining"] > 50,
                   f"{(time.perf_counter() - t0):.2f}s, {rate['remaining']}/{rate['limit']} requests left")
    except Exception as exc:  # noqa: BLE001
        return ok("GitHub API (live add)", False, str(exc))
    for beat in (show or {}).get("beats", []):
        repo = beat.get("add_repo")
        if not repo:
            continue
        r = httpx.get(f"https://api.github.com/repos/{repo}", headers=headers, timeout=10)
        if r.status_code != 200:
            good &= ok(f"run sheet add_repo {repo}", False, f"HTTP {r.status_code}")
            continue
        readme = httpx.get(f"https://api.github.com/repos/{repo}/readme", headers=headers, timeout=10)
        good &= ok(f"run sheet add_repo {repo}", readme.status_code == 200,
                   ("private, " if r.json().get("private") else "") + ("README found" if readme.status_code == 200
                                                                        else "no README yet — is the repository pushed?"))
    ok("empty frames for live add", live.get("reserve", 0) > 0, str(live.get("reserve", 0)))
    return good


async def main() -> int:
    load_dotenv(ROOT / ".env")
    print(f"RepoGallery preflight → {BASE}")
    good = True
    try:
        health = httpx.get(f"{BASE}/api/health", timeout=5).json()
    except Exception as exc:  # noqa: BLE001
        ok("backend reachable", False, f"{exc} — start it with scripts\\start.cmd")
        return 1
    providers = health.get("providers", {})
    for name in ("llm", "tts", "asr"):
        good &= ok(f"{name} configured", bool(providers.get(name)))
    if not check_login():
        good = False
    resp = httpx.get(f"{BASE}/api/gallery", cookies=COOKIES, timeout=5)
    if resp.status_code != 200:  # e.g. no owner account yet, or the server signs with another key
        ok("gallery API", False, f"HTTP {resp.status_code} — log in once in the browser / check the login lines above")
        print("SOMETHING IS WRONG — see NG lines")
        return 1
    gallery = resp.json()
    ready = [e["id"] for e in gallery["exhibits"] if e.get("ready")]
    good &= ok("exhibit cards", len(ready) == len(gallery["exhibits"]), f"{len(ready)}/{len(gallery['exhibits'])} ready")
    show = gallery["modes"]["presentation"]["show"]
    ok("run sheet", show is not None, f"{show['title']} ({len(show['beats'])} beats)" if show else "missing")
    with_code = [e["id"] for e in gallery["exhibits"] if e.get("code")]
    ok("source for code questions", bool(with_code), f"{len(with_code)}/{len(gallery['exhibits'])}: {', '.join(with_code) or 'none — run ingest'}")
    good &= check_live_add(gallery, show)
    try:
        first, size, text = await guide_turn()
        good &= ok("guide turn (LLM + TTS)", bool(first and size), f"first audio {first:.2f}s, {size // 1024} KB — 「{text[:40]}」")
        if first and first > 2.5:
            print("     ↑ slow: check the venue network / tethering; the first turn after start is slower (warm-up)")
    except Exception as exc:  # noqa: BLE001
        good &= ok("guide turn (LLM + TTS)", False, str(exc))
    try:
        heard, secs = await asr_roundtrip()
        good &= ok("ASR", "こんにちは" in heard, f"{secs:.2f}s — 「{heard}」")
    except Exception as exc:  # noqa: BLE001
        good &= ok("ASR", False, str(exc))
    print("ALL GOOD" if good else "SOMETHING IS WRONG — see NG lines")
    return 0 if good else 1


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    raise SystemExit(asyncio.run(main()))
