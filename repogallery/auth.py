"""Username + password login — the event's required feature, modelled on the hands-on's
`demo.launch(auth=(user, password))` with a password from `secrets.token_urlsafe(24)`.

Kept from the hands-on: a username/password gate in front of the portfolio, and a strong
random password when none is chosen. Added on purpose:
- passwords are stored only as salted PBKDF2-SHA256 hashes (data/users.json, gitignored);
- the login lives in an HMAC-signed, HttpOnly, SameSite=Lax cookie (no server-side state);
  changing a password signs out that user's other sessions;
- repeated failures from one address are locked out for a few minutes;
- accounts are "owner" (may present, add repos live, reload) or "guest" (may only look);
- `auth.signup` lets visitors make their own account on the login page (always a visitor, never
  an admin; capped and rate-limited) — for an event where the audience joins from their phones;
- `auth.protect` decides what needs a login: `site` (everything, like the hands-on) or
  `owner` (visitors browse freely; presentation, presenter console and owner tools need it).

    uv run python -m repogallery user add <name>                # asks for the password (not echoed)
    uv run python -m repogallery user add <name> --generate     # random password, shown once
    uv run python -m repogallery user add <name> --guest --display 審査員
    uv run python -m repogallery user passwd <name> | remove <name> | list | ensure
    uv run python -m repogallery user purge                     # remove every self-registered account
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import posixpath
import re
import secrets
import threading
import time
import unicodedata
from collections import deque
from pathlib import Path
from typing import TYPE_CHECKING, Mapping

if TYPE_CHECKING:
    from .config import Settings

log = logging.getLogger(__name__)

COOKIE = "rg_session"
ITERATIONS = 600_000            # OWASP 2023 guidance for PBKDF2-HMAC-SHA256
# failed logins per address within the window → locked until the oldest failure leaves it.
# This machine (the stage laptop) gets more room: a typo streak on stage must not lock the show.
LIMITS = {"remote": (5, 300.0), "local": (10, 60.0)}
LOCAL = {"127.0.0.1", "::1", "localhost"}
HASH_SLOTS = 2                  # concurrent PBKDF2 checks (keeps login floods off the shared thread pool)
MAX_TRACKED = 5000              # addresses with recent failures kept in memory before old ones are dropped
NAME_RX = re.compile(r"^[A-Za-z0-9_.\-]{1,32}$")
PUBLIC_PATHS = {"/login.html", "/api/login", "/api/logout", "/api/signup", "/api/me", "/api/health", "/favicon.ico"}
# self-registration (auth.signup): accounts per address within the window, and in all. A venue's
# Wi-Fi puts the whole audience behind one address, so the per-address limit is generous.
SIGNUP_LIMITS = {"remote": (30, 600.0), "local": (60, 60.0)}
SIGNUP_MAX = 300
DISPLAY_LEN = 24


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def hash_password(password: str, iterations: int = ITERATIONS) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return f"pbkdf2_sha256${iterations}${_b64(salt)}${_b64(digest)}"


def verify_password(password: str, encoded: str) -> bool:
    try:
        algo, iterations, salt, digest = encoded.split("$")
        if algo != "pbkdf2_sha256":
            return False
        calc = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), _unb64(salt), int(iterations))
        return hmac.compare_digest(calc, _unb64(digest))
    except (ValueError, TypeError):
        return False


class UserStore:
    """data/users.json: [{name, display, role, hash, sv}] — `sv` (session version) is a fresh random
    value on every password change, so older sessions of that name never come back. The order matters
    (the first account is the admin while auth.admins is empty); the stored `role` is no longer used.

    A file that exists but cannot be read is never overwritten (and nobody can log in until it is
    fixed): losing every account to a stray BOM or typo would be worse than a locked door."""

    def __init__(self, path: Path):
        self.path = path
        self.error: str | None = None
        self._cache: tuple[float, dict[str, dict]] | None = None
        self._lock = threading.Lock()  # read-modify-write of the file (sign-ups arrive in parallel)

    def load(self) -> dict[str, dict]:
        try:
            mtime = self.path.stat().st_mtime
        except FileNotFoundError:
            self.error = None
            return {}
        except OSError as exc:
            self.error = f"{type(exc).__name__}: {exc}"
            return {}
        if self._cache and self._cache[0] == mtime:
            return self._cache[1]
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8-sig"))
            if not isinstance(raw, dict) or not isinstance(raw.get("users", []), list):
                raise ValueError("expected {\"users\": [...]}")
        except (OSError, ValueError) as exc:  # JSONDecodeError is a ValueError
            self.error = f"{type(exc).__name__}: {exc}"
            log.error("users file %s is unreadable (%s) — nobody can log in until it is fixed", self.path, self.error)
            self._cache = (mtime, {})
            return {}
        self.error = None
        users = {u["name"]: u for u in raw.get("users", [])
                 if isinstance(u, dict) and u.get("name") and u.get("hash")}
        self._cache = (mtime, users)
        return users

    def _for_update(self) -> dict[str, dict]:
        users = self.load()
        if self.error:
            raise ValueError(f"{self.path} を読めません（{self.error}）。中身を直すか別名で退避してから、もう一度実行してください。"
                             "既存のアカウントを消さないよう、上書きはしません。")
        return dict(users)

    def save(self, users: dict[str, dict]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f"{self.path.name}.{secrets.token_hex(4)}.tmp")
        tmp.write_text(json.dumps({"users": list(users.values())}, ensure_ascii=False, indent=2), encoding="utf-8")
        for attempt in range(5):  # Windows: the target may be open for a moment (antivirus, a reader)
            try:
                tmp.replace(self.path)
                break
            except PermissionError:
                if attempt == 4:
                    tmp.unlink(missing_ok=True)
                    raise
                time.sleep(0.1 * (attempt + 1))
        self._cache = None

    def get(self, name: str) -> dict | None:
        return self.load().get(name)

    def set_password(self, name: str, password: str, *, display: str | None = None, role: str | None = None) -> dict:
        if not NAME_RX.match(name):
            raise ValueError("ユーザー名は半角英数字と _ . - で 1〜32 文字にしてください")
        if len(password) < 8:
            raise ValueError("パスワードは 8 文字以上にしてください")
        encoded = hash_password(password)  # slow: outside the lock
        with self._lock:
            users = self._for_update()
            old = users.get(name) or {}
            users[name] = {
                "name": name,
                "display": display if display is not None else old.get("display", ""),
                "role": role or old.get("role") or "owner",
                "hash": encoded,
                "sv": secrets.token_hex(8),  # sessions signed before this change (or for a removed namesake) stop working
            }
            if old.get("signup"):
                users[name]["signup"] = True
            self.save(users)
            return users[name]

    def add_signup(self, name: str, password: str, display: str, *, cap: int) -> dict:
        """A visitor's own account (auth.signup). Never replaces an existing one."""
        encoded = hash_password(password)  # slow: outside the lock
        with self._lock:
            users = self._for_update()
            if any(n.casefold() == name.casefold() for n in users):
                raise ValueError("そのユーザー名はもう使われています。別の名前にしてください。")
            if sum(1 for u in users.values() if u.get("signup")) >= cap:
                raise ValueError("登録の受付は締め切りました。")
            users[name] = {"name": name, "display": display, "role": "guest", "hash": encoded,
                           "sv": secrets.token_hex(8), "signup": True}
            self.save(users)
            return users[name]

    def remove(self, name: str) -> bool:
        with self._lock:
            users = self._for_update()
            if users.pop(name, None) is None:
                return False
            self.save(users)
            return True

    def purge_signups(self) -> int:
        with self._lock:
            users = self._for_update()
            keep = {n: u for n, u in users.items() if not u.get("signup")}
            if len(keep) != len(users):
                self.save(keep)
            return len(users) - len(keep)


def public_user(user: dict) -> dict:
    return {"name": user["name"], "display": user.get("display") or user["name"],
            "role": "guest" if user.get("role") == "guest" else "owner"}


class AuthManager:
    def __init__(self, settings: "Settings"):
        cfg = settings.section("auth")
        self.enabled = bool(cfg.get("enabled", False))
        self.protect = "owner" if cfg.get("protect") == "owner" else "site"
        self.ttl = max(0.1, float(cfg.get("session_hours", 12))) * 3600
        # who presents (role "owner" = admin): the names in auth.admins, or — when that is empty — the first
        # account in users.json. Everyone else is a visitor ("guest"). The role stored per account is ignored.
        raw = cfg.get("admins")
        raw = raw if isinstance(raw, list) else [raw] if raw else []
        self.admins = [str(a).strip() for a in raw if str(a).strip()]
        # the account created when there is none yet (an admin, so the first login can present)
        self.default_name = self.admins[0] if self.admins else str(cfg.get("username") or "owner")
        self.store = UserStore(settings.path_of(cfg.get("users_file") or "data/users.json"))
        self.secret = self._secret(settings, cfg)
        self.signup = self.enabled and bool(cfg.get("signup", False))
        self._failures: dict[str, deque] = {}
        self._signups: dict[str, deque] = {}
        self._dummy: str | None = None

    @staticmethod
    def _secret(settings: "Settings", cfg: dict) -> bytes:
        """Cookie signing key: $SESSION_SECRET (or `secret_env`), else a random key kept in data/."""
        env = settings.secret(cfg.get("secret_env") or "SESSION_SECRET")
        if env:
            return env.encode("utf-8")
        path = settings.data_dir / ".session_secret"
        try:
            key = path.read_bytes()
            if len(key) >= 32:
                return key
        except OSError:
            pass
        key = secrets.token_bytes(32)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(key)
        return key

    # ── who is this? ───────────────────────────────────────────
    def issue(self, user: dict) -> str:
        payload = _b64(json.dumps({"u": user["name"], "sv": user.get("sv", 0),
                                   "exp": int(time.time() + self.ttl)}).encode("utf-8"))
        return f"{payload}.{_b64(hmac.new(self.secret, payload.encode('ascii'), hashlib.sha256).digest())}"

    def user_from_token(self, token: str | None) -> dict | None:
        if not token or token.count(".") != 1:
            return None
        payload, sig = token.split(".")
        expect = _b64(hmac.new(self.secret, payload.encode("ascii", "replace"), hashlib.sha256).digest())
        if not hmac.compare_digest(sig.encode("ascii", "replace"), expect.encode("ascii")):
            return None
        try:
            data = json.loads(_unb64(payload))
        except (ValueError, TypeError):
            return None
        if not isinstance(data, dict) or float(data.get("exp", 0)) < time.time():
            return None
        user = self.store.get(str(data.get("u")))
        if user is None or user.get("sv", 0) != data.get("sv"):
            return None
        return public_user(self._with_role(user))

    def user_from(self, cookies: Mapping[str, str]) -> dict | None:
        return self.user_from_token(cookies.get(COOKIE)) if self.enabled else None

    def role_of(self, name: str) -> str:
        """'owner' (admin: presents, console, live add) or 'guest' (visitor), from gallery.yaml."""
        if self.admins:
            return "owner" if name in self.admins else "guest"
        # a self-registered account is never "the first account", even if it ends up first in the file
        first = next((n for n, u in self.store.load().items() if not u.get("signup")), None)
        return "owner" if name == first else "guest"

    def _with_role(self, user: dict) -> dict:
        return {**user, "role": self.role_of(user["name"])}

    # ── what needs a login? ────────────────────────────────────
    def requirement(self, path: str, modes: list[str]) -> str | None:
        """None = open; "page" = redirect to the login page; "api" = answer 401.

        Decided on the path the static files will actually resolve: normalised, case-folded
        (Windows), with `..` / backslashes never counting as the public /_app/ folder."""
        if not self.enabled:
            return None
        odd = ".." in path or "\\" in path
        norm = posixpath.normpath("/" + path.lstrip("/")).lower()
        if not odd and (norm in PUBLIC_PATHS or norm.startswith("/_app/")):
            return None
        is_page = norm in ("/", "/index.html") or norm.endswith(".html")
        if self.protect == "site":
            return "page" if is_page else "api"
        if norm == "/presenter.html" or (norm in ("/", "/index.html") and "presentation" in modes):
            return "page"
        return "api" if norm == "/api/reload" else None

    # ── logging in ─────────────────────────────────────────────
    @staticmethod
    def _key(client: str) -> str:
        """Whose attempts these are. An IPv6 visitor (behind a tunnel: Cloudflare's view of them) can
        rotate through a whole /64 at will, so the /64 counts as one address."""
        try:
            ip = ipaddress.ip_address(client)
        except ValueError:
            return client
        if ip.version == 6 and not ip.is_loopback:
            return str(ipaddress.ip_network(f"{ip}/64", strict=False))
        return client

    def begin_attempt(self, client: str) -> float:
        """Count this attempt before the slow hash (parallel guesses cannot exceed the limit).
        Returns the seconds the address is still locked for (0 = go ahead)."""
        limit, window = LIMITS["local" if client in LOCAL else "remote"]
        now = time.monotonic()
        key = self._key(client)
        if len(self._failures) > MAX_TRACKED:  # many addresses: forget the ones with nothing left to count
            for k in [k for k, d in self._failures.items() if not d or now - d[-1] > LIMITS["remote"][1]]:
                del self._failures[k]
        tries = self._failures.setdefault(key, deque())
        while tries and now - tries[0] > window:
            tries.popleft()
        if len(tries) >= limit:
            return window - (now - tries[0])
        tries.append(now)
        return 0.0

    def attempt_succeeded(self, client: str) -> None:
        """A correct password takes back only its own attempt: earlier failures keep counting,
        so logging in with one account cannot reset guesses against another."""
        key = self._key(client)
        tries = self._failures.get(key)
        if tries:
            tries.pop()
        if not tries:
            self._failures.pop(key, None)

    # ── signing up (auth.signup) ───────────────────────────────
    def begin_signup(self, client: str) -> float:
        """Count a sign-up from this address. Returns the seconds to wait (0 = go ahead)."""
        limit, window = SIGNUP_LIMITS["local" if client in LOCAL else "remote"]
        now = time.monotonic()
        key = self._key(client)
        if len(self._signups) > MAX_TRACKED:
            for k in [k for k, d in self._signups.items() if not d or now - d[-1] > SIGNUP_LIMITS["remote"][1]]:
                del self._signups[k]
        tries = self._signups.setdefault(key, deque())
        while tries and now - tries[0] > window:
            tries.popleft()
        if len(tries) >= limit:
            return window - (now - tries[0])
        tries.append(now)
        return 0.0

    def signup_problem(self, name: str, password: str) -> str | None:
        """Quick checks before the slow hash. None = fine."""
        if not NAME_RX.match(name):
            return "ユーザー名は半角英数字と _ . - で 1〜32 文字にしてください。"
        if len(password) < 8:
            return "パスワードは 8 文字以上にしてください。"
        reserved = {a.casefold() for a in self.admins} | {self.default_name.casefold()}
        users = self.store.load()
        if self.store.error:
            return "いまは登録できません（アカウントのファイルを読めません）。"
        if name.casefold() in reserved or any(n.casefold() == name.casefold() for n in users):
            return "そのユーザー名はもう使われています。別の名前にしてください。"
        if not any(self.role_of(n) == "owner" for n in users):
            return "まだ受付前です（発表者のアカウントがありません）。"
        return None

    @staticmethod
    def clean_display(text: str, fallback: str) -> str:
        """The name on the invitation and above the figure: one line, no control characters."""
        text = " ".join(unicodedata.normalize("NFKC", text).split())  # tabs and line breaks become spaces first
        text = "".join(ch for ch in text if unicodedata.category(ch)[0] != "C")
        text = " ".join(text.split())[:DISPLAY_LEN]
        return text or fallback

    def create_visitor(self, name: str, password: str, display: str) -> dict:
        """Slow on purpose (PBKDF2): call it in a thread. Raises ValueError with a message for the page."""
        problem = self.signup_problem(name, password)  # again: the file may have changed meanwhile
        if problem:
            raise ValueError(problem)
        user = self.store.add_signup(name, password, self.clean_display(display, name), cap=SIGNUP_MAX)
        return self._with_role(user)

    def check_password(self, name: str, password: str) -> dict | None:
        """Slow on purpose (PBKDF2): call it in a thread. Unknown names cost the same time."""
        user = self.store.get(name)
        if user is None:
            self._dummy = self._dummy or hash_password(secrets.token_urlsafe(16))
            verify_password(password, self._dummy)
            return None
        return self._with_role(user) if verify_password(password, user["hash"]) else None

    def ensure_first_user(self) -> tuple[str, str] | None:
        """No account yet: create the owner like the hands-on does (password = token_urlsafe(24)).
        Returns (name, password) so the caller can show it once; nothing is stored in clear."""
        if not self.enabled or self.store.load() or self.store.error:  # never overwrite an unreadable file
            return None
        password = secrets.token_urlsafe(24)
        self.store.set_password(self.default_name, password, display="", role="owner")
        return self.default_name, password


# ── CLI: python -m repogallery user … ──────────────────────────
def _ask_password(stdin: bool) -> str:
    import getpass
    import sys

    if stdin:  # bytes → UTF-8 (the console code page may be cp932; a PowerShell BOM is dropped)
        return sys.stdin.buffer.readline().decode("utf-8-sig").rstrip("\r\n")
    first = getpass.getpass("パスワード（8文字以上・表示されません）: ")
    if first != getpass.getpass("もう一度: "):
        raise SystemExit("パスワードが一致しませんでした")
    return first


def cli(settings: "Settings", args) -> None:
    auth = AuthManager(settings)
    store = auth.store
    if args.action == "list":
        users = store.load()
        for u in users.values():
            kind = "admin" if auth.role_of(u["name"]) == "owner" else "signup" if u.get("signup") else "visitor"
            print(f"{u['name']:20} {kind:8} {u.get('display') or ''}")
        print(f"({len(users)} accounts in {store.path}; login {'on, protect=' + auth.protect if auth.enabled else 'off'};"
              f" admin = {'auth.admins ' + str(auth.admins) if auth.admins else 'the first account (auth.admins is empty)'})")
        missing = [a for a in auth.admins if a not in users]
        if missing:
            print(f"  note: no account yet for admin {', '.join(missing)} (user add {missing[0]})")
        return
    if args.action == "ensure":  # start.cmd: make sure the owner can log in before the show
        if not auth.enabled or store.load():
            return
        if store.error:
            print(f"!! {store.path} を読めません（{store.error}）。ログインできないので、ファイルを直してください。")
            return
        import getpass
        import sys

        if not sys.stdin.isatty():
            return  # the server creates one and prints it once
        print("ログインが有効ですが、アカウントがまだありません。発表者（admin）のアカウントを作ります。")
        print("（パスワードを空のまま Enter すると、ハンズオンと同じ方法で安全なパスワードを生成します）")
        for _ in range(3):
            name = input(f"ユーザー名 [{auth.default_name}]: ").strip() or auth.default_name
            password = getpass.getpass("パスワード（8文字以上・表示されません）: ")
            if password and password != getpass.getpass("もう一度: "):
                print("パスワードが一致しませんでした。もう一度どうぞ。")
                continue
            generated = not password
            password = password or secrets.token_urlsafe(24)
            try:
                store.set_password(name, password, role="owner")
            except ValueError as exc:
                print(f"{exc}。もう一度どうぞ。")
                continue
            print(f"作成しました: {name}" + (f"\n  パスワード: {password}\n  （この画面にだけ表示されます。控えてください）" if generated else ""))
            if auth.role_of(name) != "owner":
                print(f"  注意: {name} は gallery.yaml の auth.admins にないので参観者です（発表するには admins に追加）")
            return
        print("アカウントを作れませんでした。あとで: uv run python -m repogallery user add <名前>")
        return
    if args.action == "purge":  # after the event: every account visitors made themselves
        try:
            print(f"removed {store.purge_signups()} self-registered accounts")
        except ValueError as exc:
            raise SystemExit(str(exc)) from None
        return
    name = args.name
    if not name:
        raise SystemExit(f"user {args.action} needs a name")
    if args.action == "remove":
        try:
            print("removed" if store.remove(name) else f"no account named {name}")
        except ValueError as exc:
            raise SystemExit(str(exc)) from None
        return
    if args.action == "passwd" and store.get(name) is None:
        raise SystemExit(f"no account named {name} (use: user add {name})")
    if args.action == "add" and store.get(name) is not None:
        raise SystemExit(f"{name} already exists (use: user passwd {name})")
    generated = bool(args.generate)
    password = secrets.token_urlsafe(24) if generated else _ask_password(args.password_stdin)
    try:
        user = store.set_password(name, password, display=args.display)
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    admin = auth.role_of(user["name"]) == "owner"
    print(f"{args.action}: {user['name']} ({'admin' if admin else 'visitor'})")
    if args.action == "add":
        if args.guest and admin:
            print("  note: --guest is ignored — " + ("it is listed in auth.admins" if auth.admins else
                                                     "the first account is the admin while auth.admins is empty"))
        elif not admin and not args.guest:
            print("  (visitor: logs in to the exhibition. To let it present, add it to auth.admins in gallery.yaml)")
    if generated:
        print(f"  パスワード: {password}\n  （この画面にだけ表示されます。控えてください）")
    if not auth.enabled:
        print("  note: auth.enabled is false in gallery.yaml — the login is not active yet")
