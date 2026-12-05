"""A public https URL for the running gallery: a Cloudflare quick tunnel (free, no account needed).

On this machine, with the server already running (start.cmd):
    scripts\\tunnel.cmd          (= uv run --with segno python scripts/tunnel.py)
prints the URLs and a QR code: scan it with the phone to open the presenter console there.
On Colab, colab_launch.start() uses the same functions.

Everything stays behind the login (gallery.yaml `auth`): without it no tunnel is opened.
The URL is random, changes on every start and lives as long as cloudflared runs (Cloudflare: meant
for demos and testing, no uptime guarantee).
"""

from __future__ import annotations

import argparse
import io
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# the tunnel's own name — not api.trycloudflare.com, which cloudflared names in its errors
URL_RX = re.compile(r"https://(?!api\.)[-a-z0-9]+\.trycloudflare\.com")
RELEASE = "https://github.com/cloudflare/cloudflared/releases/latest/download/"


# ── cloudflared ────────────────────────────────────────────────
def find_cloudflared() -> str | None:
    found = shutil.which("cloudflared")
    if found:
        return found
    if os.name == "nt":  # winget / the MSI do not always put it on PATH for an already open console
        for base, rel in ((os.environ.get("ProgramFiles(x86)"), r"cloudflared\cloudflared.exe"),
                          (os.environ.get("ProgramFiles"), r"cloudflared\cloudflared.exe"),
                          (os.environ.get("LOCALAPPDATA"), r"Microsoft\WinGet\Links\cloudflared.exe")):
            if base and (Path(base) / rel).exists():
                return str(Path(base) / rel)
    return None


def download_cloudflared(tools: Path) -> str:
    """Linux binary from Cloudflare's GitHub releases (Colab, WSL); reused on the next run."""
    arch = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine().lower())
    if not sys.platform.startswith("linux") or not arch:
        raise RuntimeError("cloudflared is not installed (Windows: winget install --id Cloudflare.cloudflared)")
    dest = tools / "cloudflared"
    if not dest.exists():
        tools.mkdir(parents=True, exist_ok=True)
        part = dest.with_name("cloudflared.part")
        urllib.request.urlretrieve(RELEASE + f"cloudflared-linux-{arch}", part)
        part.chmod(0o755)
        part.replace(dest)
    out = subprocess.run([str(dest), "--version"], capture_output=True, text=True, timeout=30)
    if out.returncode != 0:
        dest.unlink(missing_ok=True)
        raise RuntimeError("the downloaded cloudflared does not run")
    return str(dest)


# Cloudflare refusing a new quick tunnel for a while (seen: "status 429 … Tunnelstore request failed",
# e.g. many tunnels from one shared address such as Colab's): worth waiting and asking again
BUSY_RX = re.compile(r"status 429|Tunnelstore request failed|failed to request quick Tunnel|error unmarshaling QuickTunnel", re.I)
RETRY_DELAYS = (10, 30, 60)


class _Busy(Exception):
    pass


def open_tunnel(port: int, cloudflared: str, log_path: Path, *, detach: bool = False,
                timeout: float = 60.0) -> tuple[subprocess.Popen, str]:
    """Start a quick tunnel to 127.0.0.1:<port>; returns (process, https URL).

    127.0.0.1, not localhost: uvicorn trusts X-Forwarded-For / -Proto only from 127.0.0.1, so the server
    sees each visitor's address (login lockout) and https (Secure cookie). cloudflared keeps the public
    Host header, which the server's same-site check compares with the page's Origin.
    detach: own session, survives the notebook cell / kernel (Colab); log goes to a file either way.
    When Cloudflare is busy, waits and tries again (10 s, 30 s, 60 s) before giving up."""
    if (Path.home() / ".cloudflared" / "config.yml").exists() or (Path.home() / ".cloudflared" / "config.yaml").exists():
        print("  注意: ~/.cloudflared/config.yml があると Quick Tunnel が動かないことがあります（一時的に名前を変えてください）")
    for attempt in range(len(RETRY_DELAYS) + 1):
        try:
            return _open_once(port, cloudflared, log_path, detach=detach, timeout=timeout)
        except _Busy as busy:
            if attempt == len(RETRY_DELAYS):
                raise RuntimeError(f"Cloudflare が Quick Tunnel を作ってくれません（{busy}）。"
                                   "数分おいてからもう一度試してください。") from None
            print(f"  Cloudflare が混み合っています（{busy}）。{RETRY_DELAYS[attempt]} 秒後にもう一度…", flush=True)
            time.sleep(RETRY_DELAYS[attempt])
    raise AssertionError("unreachable")


def _open_once(port: int, cloudflared: str, log_path: Path, *, detach: bool,
               timeout: float) -> tuple[subprocess.Popen, str]:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with open(log_path, "w", encoding="utf-8") as log:
        kwargs: dict = {"stdout": log, "stderr": subprocess.STDOUT, "stdin": subprocess.DEVNULL}
        if detach and os.name != "nt":
            kwargs["start_new_session"] = True
        # http2 (TCP) instead of QUIC: networks that drop UDP would otherwise stall the start
        proc = subprocess.Popen([cloudflared, "tunnel", "--no-autoupdate", "--protocol", "http2",
                                 "--url", f"http://127.0.0.1:{port}"], **kwargs)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = URL_RX.search(log_path.read_text(encoding="utf-8", errors="replace"))
        if found:
            return proc, found.group(0)
        if proc.poll() is not None:
            break
        time.sleep(0.3)
    stop_process(proc.pid)
    text = log_path.read_text(encoding="utf-8", errors="replace")
    busy = BUSY_RX.search(text)
    if busy:
        raise _Busy(busy.group(0))
    tail = text.strip().splitlines()[-8:]
    raise RuntimeError("cloudflared did not report a URL:\n    " + "\n    ".join(tail))


def wait_public(url: str, timeout: float = 90.0) -> bool:
    """A new trycloudflare name can take a few seconds to resolve; /api/health is open without login."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url + "/api/health", timeout=10) as r:
                if r.status == 200:
                    return True
        except Exception:  # noqa: BLE001 — not reachable yet
            time.sleep(2)
    return False


def stop_process(pid: int) -> None:
    """Stop a process (and, on POSIX, its session/group)."""
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
            return
        try:
            os.killpg(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            os.kill(pid, signal.SIGTERM)
    except (ProcessLookupError, OSError):
        pass


# ── what to open where ─────────────────────────────────────────
def pages(base: str) -> dict[str, str]:
    return {"stage": f"{base}/?mode=presentation", "console": f"{base}/presenter.html", "exhibition": f"{base}/"}


def qr_text(text: str) -> str | None:
    """QR code drawn with block characters (needs segno; None without it)."""
    try:
        import segno
    except ImportError:
        return None
    buf = io.StringIO()
    segno.make(text, error="m").terminal(out=buf, compact=True)
    return buf.getvalue()


def server_auth(port: int) -> dict | None:
    """The login settings of the server that is actually running (/api/me is always open), or None."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/me", timeout=5) as r:
            return json.load(r).get("auth")
    except Exception:  # noqa: BLE001 — not running / not this app
        return None


def running_problem(port: int) -> str | None:
    """Why the running server must not go public, or None. Asks the server itself: gallery.yaml may
    have been edited since it started, and only the running process decides who gets in."""
    auth = server_auth(port)
    if auth is None:
        return f"127.0.0.1:{port} で RepoGallery が動いていません。"
    if not auth.get("enabled"):
        return ("動いているサーバーはログインが無効です。gallery.yaml の auth.enabled を true にして、"
                "サーバーを起動し直してから実行してください。")
    return None


def login_problem(settings) -> str | None:
    """Why the gallery must not go public as it is configured, or None."""
    from repogallery.auth import AuthManager

    auth = AuthManager(settings)
    if not auth.enabled:
        return "gallery.yaml の auth.enabled が false です。公開する前にログインを有効にしてください。"
    users = auth.store.load()
    if auth.store.error:
        return f"{auth.store.path} が読めません（壊れていませんか）。"
    if not any(auth.role_of(name) == "owner" for name in users):
        return f"発表者（admin）のアカウントがありません: uv run python -m repogallery user add {auth.default_name}"
    return None


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    sys.path.insert(0, str(ROOT))
    from repogallery.config import Settings

    ap = argparse.ArgumentParser(description="open the running gallery to your phone through a Cloudflare quick tunnel")
    ap.add_argument("--port", type=int)
    ap.add_argument("--config", help="the gallery.yaml the server runs with (default: the repository's)")
    args = ap.parse_args()
    settings = Settings(args.config)
    port = args.port or int(settings.server.get("port", 8770))
    if server_auth(port) is None:
        sys.exit(f"[tunnel] サーバーが動いていません（127.0.0.1:{port}）。先に scripts\\start.cmd を実行してください。")
    problem = running_problem(port) or login_problem(settings)
    if problem:
        sys.exit(f"[tunnel] 公開しません: {problem}")
    if server_auth(port).get("protect") == "owner":
        print("[tunnel] 注意: auth.protect が owner なので、展示モードはログインなしで誰でも使えます（LLM / TTS の利用料に注意）")
    cloudflared = find_cloudflared()
    if cloudflared is None:
        if sys.platform.startswith("linux"):
            cloudflared = download_cloudflared(Path.home() / ".cache" / "repogallery" / "tools")
        else:
            sys.exit("[tunnel] cloudflared が見つかりません。インストール: winget install --id Cloudflare.cloudflared\n"
                     "         （インストール後、新しいウィンドウでもう一度実行）")
    log = settings.data_dir / "tunnel.log"
    print("[tunnel] Cloudflare に接続しています…", flush=True)
    proc, url = open_tunnel(port, cloudflared, log)
    ok = wait_public(url)
    p = pages(url)
    print("\n" + "=" * 64)
    print("  スマホ用の発表者コンソール（発表者 = admin のアカウントでログイン）:")
    print(f"    {p['console']}")
    qr = qr_text(p["console"])
    if qr:
        print(qr)
    print(f"  ステージ（別の端末で映す場合）: {p['stage']}")
    print(f"  展示モード（来場者・ゲスト）:   {p['exhibition']}")
    if not ok:
        print("  ※ まだ外から届きません。数十秒待ってから開いてみてください。")
    print("  公開中はパスワードが唯一の鍵です（短いなら user passwd で長いフレーズに）。")
    print("  このウィンドウを閉じると公開も終わります。")
    print("=" * 64, flush=True)
    try:
        proc.wait()
        print(f"[tunnel] cloudflared が終了しました（ログ: {log}）")
    except KeyboardInterrupt:
        stop_process(proc.pid)
        print("[tunnel] 公開を終了しました")


if __name__ == "__main__":
    main()
