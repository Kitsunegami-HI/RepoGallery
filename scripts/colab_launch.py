"""RepoGallery on Google Colab (or any Linux machine): the notebook colab/RepoGallery.ipynb calls these.

    import sys; sys.path.insert(0, "/content/RepoGallery/scripts")
    import colab_launch as rg
    rg.setup()   # tools, Python + web dependencies, web build, .env from secrets, owner account, VRM, code caches
    rg.start()   # server + public https URL (Cloudflare quick tunnel) + QR code for the phone
    rg.watch()   # follow the server log; keeps the runtime busy (interrupting only stops the watching)
    rg.stop()

Secrets — Colab: the key icon in the left bar, with "Notebook access" on; elsewhere: environment variables.
    GEMINI_API_KEY (or GOOGLE_API_KEY)     the guide's words with setup(llm="gemini"), the default here
    DEEPSEEK_API_KEY                       instead, with setup(llm="deepseek")
    FISH_AUDIO_API_KEY                     the guide's voice and the presenter's speech recognition
    GITHUB_TOKEN                           optional (rate limit; needed for private repositories)
    RG_PASSWORD                            the owner's login password; without it a random one is shown once
They are written to .env on the runtime only, never printed.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import tunnel  # noqa: E402  (scripts/tunnel.py)

ROOT = Path(__file__).resolve().parent.parent
STATE = Path.home() / ".cache" / "repogallery"
TOOLS = STATE / "tools"
SERVER_LOG = STATE / "server.log"
TUNNEL_LOG = STATE / "tunnel.log"
VENV_PY = ROOT / ".venv" / "bin" / "python"
NODE_MIN = ((20, 19), (22, 12))  # Vite 8: ^20.19.0 || >=22.12.0
PASSWORD_SECRET = "RG_PASSWORD"
MIN_PUBLIC_PASSWORD = 12


# ── small helpers ──────────────────────────────────────────────
def _colab() -> bool:
    try:
        import google.colab  # noqa: F401
        return True
    except ImportError:
        return False


def _say(msg: str) -> None:
    print(msg, flush=True)


def _step(title: str) -> None:
    _say(f"\n▶ {title}")


def _run(cmd: list[str], *, cwd: Path = ROOT, stdin: str | None = None, quiet: bool = True,
         check: bool = True) -> subprocess.CompletedProcess:
    """Run a command; its output is shown only when it fails (or quiet=False)."""
    proc = subprocess.run(cmd, cwd=cwd, input=stdin, text=True, capture_output=True,
                          env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    if not quiet and proc.stdout.strip():
        _say(proc.stdout.rstrip())
    if check and proc.returncode != 0:
        tail = "\n".join((proc.stdout + proc.stderr).strip().splitlines()[-25:])
        raise RuntimeError(f"failed: {' '.join(cmd[:4])} …\n{tail}")
    return proc


def _secret(name: str) -> tuple[str | None, str]:
    """(value, where): Colab secrets first, then the environment."""
    if _colab():
        try:
            from google.colab import userdata

            value = (userdata.get(name) or "").strip()
            if value:
                return value, "Colab"
        except Exception as exc:  # noqa: BLE001 — SecretNotFoundError / NotebookAccessError / timeout
            if "Access" in type(exc).__name__:
                return None, "Colab（ノートブックからのアクセスがオフ）"
    value = os.environ.get(name, "").strip()
    return (value, "環境変数") if value else (None, "")


def _inspect() -> dict:
    """What gallery.yaml asks for, read by the app's own code inside its environment."""
    code = r"""
import json
from repogallery.auth import AuthManager
from repogallery.config import Settings
s = Settings()
a = AuthManager(s)
users = a.store.load()
keys = sorted({p.get("api_key_env") for p in s.section("providers").values() if isinstance(p, dict) and p.get("api_key_env")})
print(json.dumps({
    "auth": {"enabled": a.enabled, "protect": a.protect, "username": a.default_name, "users": list(users),
             "owners": [n for n in users if a.role_of(n) == "owner"], "unreadable": bool(a.store.error),
             "signup": a.signup},
    "port": int(s.server.get("port", 8770)),
    "keys": {k: bool(s.secret(k)) for k in keys},
    "llm": {"model": s.provider("llm").get("model"), "key_env": s.provider("llm").get("api_key_env"),
            "has_key": bool(s.secret(s.provider("llm").get("api_key_env")))},
    "vrm": str(s.guide.get("vrm") or ""),
}))
"""
    return json.loads(_run([str(VENV_PY), "-c", code]).stdout.strip().splitlines()[-1])


# ── tools ──────────────────────────────────────────────────────
def _uv() -> str:
    found = shutil.which("uv")
    if not found:
        _run([sys.executable, "-m", "pip", "install", "-q", "uv"])
        found = shutil.which("uv") or str(Path(sys.executable).parent / "uv")
    return found


def _node_ok() -> bool:
    try:
        out = subprocess.run(["node", "--version"], capture_output=True, text=True, timeout=20).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return False
    m = re.match(r"v(\d+)\.(\d+)", out)
    if not m:
        return False
    major, minor = int(m.group(1)), int(m.group(2))
    return (major == NODE_MIN[0][0] and minor >= NODE_MIN[0][1]) or (major == NODE_MIN[1][0] and minor >= NODE_MIN[1][1]) \
        or major > NODE_MIN[1][0]


def _node() -> None:
    """Node 22 from nodejs.org (checksum verified) when the machine's node is too old for Vite."""
    home = TOOLS / "node"
    if (home / "bin" / "node").exists():
        os.environ["PATH"] = f"{home / 'bin'}{os.pathsep}{os.environ['PATH']}"
    if _node_ok():
        return
    base = "https://nodejs.org/dist/latest-v22.x/"
    sums = urllib.request.urlopen(base + "SHASUMS256.txt", timeout=30).read().decode()
    line = next(ln for ln in sums.splitlines() if ln.endswith("-linux-x64.tar.xz"))
    digest, name = line.split()
    _say(f"  Node.js をダウンロード: {name}")
    TOOLS.mkdir(parents=True, exist_ok=True)
    archive = TOOLS / name
    urllib.request.urlretrieve(base + name, archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        archive.unlink(missing_ok=True)
        raise RuntimeError("Node.js のダウンロードが壊れています（チェックサム不一致）")
    shutil.rmtree(home, ignore_errors=True)
    with tarfile.open(archive) as tar:
        if hasattr(tarfile, "data_filter"):  # no paths outside TOOLS, no device files
            tar.extractall(TOOLS, filter="data")
        else:
            tar.extractall(TOOLS)  # noqa: S202 — checksum-verified archive from nodejs.org
    (TOOLS / name.removesuffix(".tar.xz")).rename(home)
    archive.unlink(missing_ok=True)
    os.environ["PATH"] = f"{home / 'bin'}{os.pathsep}{os.environ['PATH']}"
    if not _node_ok():
        raise RuntimeError("Node.js を用意できませんでした")


def _cloudflared() -> str:
    return tunnel.find_cloudflared() or tunnel.download_cloudflared(TOOLS)


# ── setup steps ────────────────────────────────────────────────
def _env_names() -> list[str]:
    names = re.findall(r"(?m)^([A-Z][A-Z0-9_]*)=", (ROOT / ".env.example").read_text(encoding="utf-8"))
    return list(dict.fromkeys(names))


ALIASES = {"GEMINI_API_KEY": ("GOOGLE_API_KEY",)}  # Colab's "import a Gemini key" may name it GOOGLE_API_KEY
LLM_PROFILES = {"gemini": "gemini", "deepseek": None}  # notebook choice -> gallery.yaml profiles.<name>


def write_env(llm: str = "gemini") -> None:
    """.env from the secrets (kept values that have no secret) + the LLM choice; never printed."""
    if llm not in LLM_PROFILES:
        raise ValueError(f"llm は {' / '.join(LLM_PROFILES)} のどれかにしてください（{llm!r}）")
    path = ROOT / ".env"
    current: dict[str, str] = {}
    if path.exists():
        for ln in path.read_text(encoding="utf-8").splitlines():
            m = re.match(r"^([A-Z][A-Z0-9_]*)=(.*)$", ln)
            if m:
                current[m.group(1)] = m.group(2)
    profile = LLM_PROFILES[llm]
    if profile:
        current["REPOGALLERY_PROFILE"] = profile
    else:
        current.pop("REPOGALLERY_PROFILE", None)
    _say(f"  LLM: {llm}" + (f"（gallery.yaml の profiles.{profile}）" if profile else "（gallery.yaml のまま）"))
    for name in _env_names():
        value, where = _secret(name)
        for alias in ALIASES.get(name, ()):
            if not value:
                value, alias_where = _secret(alias)
                where = f"{alias_where}: {alias}" if value else where
        if value:
            if "\n" in value or "\r" in value:
                raise RuntimeError(f"{name} に改行が含まれています")
            current[name] = value
            _say(f"  ✓ {name}（{where}）")
        elif current.get(name):
            _say(f"  ✓ {name}（既存の .env）")
        else:
            _say(f"  – {name}{'（' + where + '）' if where else ''}")
    path.write_text("".join(f"{k}={v}\n" for k, v in current.items()), encoding="utf-8")
    path.chmod(0o600)


def install() -> None:
    uv = _uv()
    _say("  Python の依存（uv sync）…")
    _run([uv, "sync", "--frozen"])
    if _run([str(VENV_PY), "scripts/needs_build.py"], check=False).returncode != 0:
        _say("  Web 画面はビルド済み")
        return
    _node()
    web = ROOT / "web"
    lock, stamp = web / "package-lock.json", web / "node_modules" / ".package-lock.json"
    if not stamp.exists() or stamp.stat().st_mtime < lock.stat().st_mtime:
        _say("  Web の依存（npm ci）…")
        _run(["npm", "ci", "--no-audit", "--no-fund"], cwd=web)
    _say("  Web 画面をビルド（npm run build）…")
    _run(["npm", "run", "build"], cwd=web)


def ensure_owner(info: dict) -> None:
    auth = info["auth"]
    if not auth["enabled"]:
        _say("  ! gallery.yaml の auth.enabled が false: 公開（start）はできません")
        return
    if auth["unreadable"]:
        raise RuntimeError("data/users.json が読めません")
    name = auth["username"]
    password, where = _secret(PASSWORD_SECRET)
    if password and len(password) < MIN_PUBLIC_PASSWORD:
        # the URL is public and the username is in the public gallery.yaml: the password is the only key
        raise RuntimeError(f"{PASSWORD_SECRET} は {MIN_PUBLIC_PASSWORD} 文字以上にしてください"
                           "（公開するので。スマホで打ちやすい長めのフレーズがおすすめ）")
    if password:
        if name in auth["users"]:
            same = _run([str(VENV_PY), "-c", "import sys; from repogallery.auth import AuthManager; "
                         "from repogallery.config import Settings; a = AuthManager(Settings()); "
                         f"sys.exit(0 if a.check_password({name!r}, sys.stdin.read()) else 1)"],
                        stdin=password, check=False).returncode == 0
            if same:
                _say(f"  ✓ 発表者アカウント {name}（{PASSWORD_SECRET} と一致）")
            else:
                _run([str(VENV_PY), "-m", "repogallery", "user", "passwd", name, "--password-stdin"], stdin=password)
                _say(f"  ✓ 発表者アカウント {name} のパスワードを {PASSWORD_SECRET} に合わせました")
        else:
            _run([str(VENV_PY), "-m", "repogallery", "user", "add", name, "--password-stdin"], stdin=password)
            _say(f"  ✓ 発表者アカウント {name} を作成（パスワード = {PASSWORD_SECRET}）")
    elif auth["owners"]:
        _say(f"  ✓ 発表者アカウント {', '.join(auth['owners'])}（パスワードは前回のまま）")
        return
    elif name in auth["users"]:
        raise RuntimeError(f"{name} は参観者です。gallery.yaml の auth.admins に入れるか、{PASSWORD_SECRET} を設定してください")
    else:
        generated = secrets.token_urlsafe(24)
        _run([str(VENV_PY), "-m", "repogallery", "user", "add", name, "--password-stdin"], stdin=generated)
        _say(f"  ✓ 発表者アカウントを作成しました（{PASSWORD_SECRET} が無いので自動生成。ここにだけ表示）\n"
             f"      ユーザー名: {name}\n      パスワード: {generated}\n"
             f"    → 次回からは Colab のシークレットに {PASSWORD_SECRET} を登録しておくと同じパスワードになります")
    if name not in _inspect()["auth"]["owners"]:  # e.g. another account came first while auth.admins is empty
        _say(f"  ! {name} は admin ではありません（admin は gallery.yaml の auth.admins、空なら最初のアカウント）")


def ensure_vrm(info: dict, vrm: str | None, upload: bool) -> None:
    url = info["vrm"]
    if not url or url.startswith(("http://", "https://")):
        return
    target = ROOT / url.lstrip("/") if url.startswith("/assets/") else ROOT / url
    if target.exists():
        _say(f"  ✓ VRM {target.relative_to(ROOT)}")
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    source: Path | None = None
    in_drive = bool(vrm) and (vrm.startswith("/content/drive/") or not Path(vrm).is_absolute())
    if vrm and not in_drive and Path(vrm).exists():
        source = Path(vrm)
    elif vrm and in_drive and _colab():
        # accepted: "RepoGallery/Kotoba.vrm", "MyDrive/RepoGallery/Kotoba.vrm", "/content/drive/…" (as is)
        candidate = Path(vrm) if vrm.startswith("/content/drive/") \
            else Path("/content/drive/MyDrive") / vrm.strip("/").removeprefix("MyDrive/")
        try:
            from google.colab import drive

            if not Path("/content/drive/MyDrive").exists():
                drive.mount("/content/drive")
            if candidate.exists():
                source = candidate
            else:
                _say(f"  ドライブに見つかりません: {candidate}")
        except Exception as exc:  # noqa: BLE001 — mount refused / timed out: fall back to the upload
            _say(f"  ドライブを使えませんでした（{type(exc).__name__}）")
    if source:
        shutil.copyfile(source, target)
        _say(f"  ✓ VRM をコピー: {source.name}")
        return
    if upload and _colab():
        try:
            from google.colab import files

            _say("  VRM ファイルを選んでください（このランタイムにだけ置かれます）")
            for fname, data in files.upload().items():
                if fname.lower().endswith(".vrm"):
                    target.write_bytes(data)
                    _say(f"  ✓ VRM をアップロード: {fname}")
                    return
        except Exception as exc:  # noqa: BLE001 — upload cancelled / failed: go on without the model
            _say(f"  アップロードできませんでした（{type(exc).__name__}）")
    _say(f"  ! VRM がありません（{target.relative_to(ROOT)}）: ステージに琴葉が表示されません")


def refresh_code() -> None:
    proc = _run([str(VENV_PY), "-m", "repogallery", "ingest", "--code-only"], check=False)
    for ln in proc.stdout.strip().splitlines():
        _say("  " + ln)
    if proc.returncode != 0:
        _say("  ! 一部のソースを取得できませんでした（その作品ではコードを読めません）")


def setup(vrm: str | None = "RepoGallery/Kotoba.vrm", upload_vrm: bool = True, llm: str = "gemini") -> None:
    """Everything before start(); safe to run again (only what is missing or changed is redone).

    vrm: path in Google Drive (MyDrive/...) or an absolute path on this machine.
    llm: "gemini" (gallery.yaml profiles.gemini, key GEMINI_API_KEY) or "deepseek" (gallery.yaml as is)."""
    t0 = time.monotonic()
    try:  # QR code for the phone in start()'s output; optional
        import segno  # noqa: F401
    except ImportError:
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "segno"], capture_output=True)
    _step("1/5 シークレット → .env")
    write_env(llm)
    _step("2/5 依存とビルド")
    install()
    info = _inspect()
    if not info["llm"]["has_key"]:  # without it the guide cannot say a word
        raise RuntimeError(f"{info['llm']['key_env']} がありません（{info['llm']['model']} 用）。"
                           "Colab の🔑シークレットに入れて「ノートブックからのアクセス」をオンにしてから、もう一度実行してください")
    _say(f"  ✓ 案内役の LLM: {info['llm']['model']}")
    missing = [k for k, ok in info["keys"].items() if not ok]
    if missing:
        _say(f"  ! 未設定のキー: {', '.join(missing)}（その機能は使えません）")
    _step("3/5 ログイン")
    ensure_owner(info)
    _step("4/5 案内役の VRM")
    ensure_vrm(info, vrm, upload_vrm)
    _step("5/5 コード読み上げ用のソース")
    refresh_code()
    _say(f"\n準備完了（{time.monotonic() - t0:.0f} 秒）。次は start()。")


# ── run ────────────────────────────────────────────────────────
_procs: dict[str, subprocess.Popen] = {}
_MARK = {"server": "repogallery", "tunnel": "cloudflared"}


def _pid(name: str) -> int | None:
    """PID of our running server / tunnel, or None. Checks the command line before trusting a PID file,
    so a stale file can never point stop() at someone else's process."""
    proc = _procs.get(name)
    if proc is not None and proc.poll() is not None:  # also reaps it (no zombie)
        _procs.pop(name, None)
        return None
    try:
        pid = int((STATE / f"{name}.pid").read_text())
    except (OSError, ValueError):
        return None
    proc_dir = Path(f"/proc/{pid}")
    if Path("/proc").is_dir():
        try:
            if ") Z" in (proc_dir / "stat").read_text() or \
                    _MARK[name] not in (proc_dir / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace"):
                return None
        except OSError:
            return None
        return pid
    try:
        os.kill(pid, 0)
        return pid
    except OSError:
        return None


def _health(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=3) as r:
            return r.status == 200
    except Exception:  # noqa: BLE001
        return False


def start(port: int | None = None, public: bool = True) -> str | None:
    """Server in the background (+ the public tunnel); returns the public URL."""
    stop(quiet=True)
    info = _inspect()
    port = port or info["port"]
    if public:
        auth = info["auth"]
        if not auth["enabled"] or auth["unreadable"] or not auth["owners"]:
            raise RuntimeError("ログインが有効で発表者（admin）のアカウントがある状態でないと公開しません（setup() を確認）")
        if auth["protect"] == "owner":
            _say("  ! auth.protect が owner: 展示モードはログインなしで誰でも使えます（LLM / TTS の利用料に注意）")
        if auth.get("signup"):
            _say("  ✓ 来館登録: 来場者はログイン画面でその場でアカウントを作れます（参観者のみ。gallery.yaml の auth.signup）")
    STATE.mkdir(parents=True, exist_ok=True)
    _step("サーバーを起動")
    with open(SERVER_LOG, "w", encoding="utf-8") as log:
        server = subprocess.Popen([str(VENV_PY), "-m", "repogallery", "serve", "--host", "127.0.0.1", "--port", str(port)],
                                  cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                  start_new_session=True,
                                  env={**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8",
                                       "FORWARDED_ALLOW_IPS": "127.0.0.1"})
    _procs["server"] = server
    (STATE / "server.pid").write_text(str(server.pid))
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and server.poll() is None and not _health(port):
        time.sleep(0.5)
    # our process must be the one answering (not e.g. an old server still holding the port)
    if server.poll() is not None or not _health(port):
        _say(_tail(SERVER_LOG, 30))
        stop(quiet=True)
        raise RuntimeError("サーバーが起動しませんでした（上のログ）")
    _say(f"  ✓ 127.0.0.1:{port}")
    if not public:
        return None
    problem = tunnel.running_problem(port)
    if problem:
        stop(quiet=True)
        raise RuntimeError(f"公開しません: {problem}")
    _step("公開用の https アドレス（Cloudflare Quick Tunnel）")
    proc, url = tunnel.open_tunnel(port, _cloudflared(), TUNNEL_LOG, detach=True)
    _procs["tunnel"] = proc
    (STATE / "tunnel.pid").write_text(str(proc.pid))
    (STATE / "url").write_text(url)
    reachable = tunnel.wait_public(url)
    _show(url, reachable, bool(info["auth"].get("signup")))
    return url


def _show(url: str, reachable: bool, signup: bool = False) -> None:
    p = tunnel.pages(url)
    rows = [("ステージ（プロジェクターに映す PC・F11 で全画面）", p["stage"]),
            ("発表者コンソール（スマホ）", p["console"]),
            ("展示モード（来場者・ゲスト）", p["exhibition"])]
    register = f"{url.rstrip('/')}/login.html?signup=1"
    if signup:
        rows.append(("来館登録（来場者がその場でアカウントを作る）", register))
    note = "" if reachable else "※ まだ外から届きません。数十秒後に開いてみてください。"
    try:
        from IPython import get_ipython
        from IPython.display import HTML, display

        if get_ipython() is None:
            raise ImportError
        qr = visitor_qr = ""
        try:
            import segno

            def img(href: str) -> str:
                return f'<img alt="QR" style="image-rendering:pixelated" src="{segno.make(href, error="m").png_data_uri(scale=5, border=2)}">'

            qr = img(p["console"])
            if signup:
                visitor_qr = f'<p>来場者の来館登録はこの QR から（スライドに貼っても使えます）:</p>{img(register)}'
        except ImportError:
            pass
        links = "".join(f'<tr><td style="padding:4px 12px 4px 0">{label}</td>'
                        f'<td><a href="{href}" target="_blank" style="font-family:monospace">{href}</a></td></tr>'
                        for label, href in rows)
        display(HTML(f'<div style="font-size:15px"><table>{links}</table>'
                     f'<p>どちらも発表者（admin）アカウントでログインします（トップページを開いても発表モードになります）。スマホはこの QR から:</p>{qr}'
                     f'{visitor_qr}<p style="color:#b45309">{note}</p></div>'))
        return
    except ImportError:
        pass
    for label, href in rows:
        _say(f"  {label}:\n    {href}")
    qr = tunnel.qr_text(p["console"])
    if qr:
        _say(qr)
    if note:
        _say("  " + note)


def _tail(path: Path, n: int) -> str:
    try:
        return "\n".join(path.read_text(encoding="utf-8", errors="replace").splitlines()[-n:])
    except OSError:
        return ""


def status() -> None:
    url = (STATE / "url").read_text().strip() if (STATE / "url").exists() else None
    _say(f"サーバー: {'動作中' if _pid('server') else '停止'} / 公開: {'動作中 ' + (url or '') if _pid('tunnel') else '停止'}")


def watch(lines: int = 15) -> None:
    """Follow the server log (and notice when the server or the tunnel stops). Interrupt to stop watching:
    the gallery keeps running. While this runs, the runtime counts as busy (no idle timeout)."""
    _say(_tail(SERVER_LOG, lines))
    pos = SERVER_LOG.stat().st_size if SERVER_LOG.exists() else 0
    alive = {"server": bool(_pid("server")), "tunnel": bool(_pid("tunnel"))}
    try:
        while True:
            time.sleep(2)
            if SERVER_LOG.exists():
                with open(SERVER_LOG, encoding="utf-8", errors="replace") as f:
                    f.seek(pos)
                    chunk = f.read()
                    pos = f.tell()
                if chunk:
                    print(chunk, end="", flush=True)
            for name in alive:
                now = bool(_pid(name))
                if alive[name] and not now:
                    _say(f"\n!!! {'サーバー' if name == 'server' else '公開トンネル'}が止まりました。start() でやり直してください"
                         + ("（アドレスが変わります）" if name == "tunnel" else ""))
                alive[name] = now
    except KeyboardInterrupt:
        _say("\n（ログの表示をやめました。ギャラリーは動き続けています）")


def stop(quiet: bool = False) -> None:
    for name in ("tunnel", "server"):
        pid = _pid(name)
        if pid:
            tunnel.stop_process(pid)
            proc = _procs.pop(name, None)
            if proc is not None:
                try:
                    proc.wait(10)
                except subprocess.TimeoutExpired:
                    proc.kill()
        (STATE / f"{name}.pid").unlink(missing_ok=True)
    (STATE / "url").unlink(missing_ok=True)
    if not quiet:
        _say("停止しました")
