"""Exhibit source code for the guide: fetched once into data/code/<id>.json, read locally on stage.

The guide searches and reads it (tools search_code / read_code) to answer technical
questions from the code instead of guessing. Only text source files are kept; files
that usually hold secrets are skipped and key-like strings are redacted, because
whatever she reads may end up on the projector or in her voice.

    fetch: tree (1 API call) → pick source files → tarball (1 call, normal repos)
           or per-file contents (repos with huge assets); all through api.github.com,
           the tarball's codeload redirect is followed without the token.
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import math
import posixpath
import re
import tarfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING
from urllib.parse import quote, urlparse

import httpx

if TYPE_CHECKING:
    from .config import Settings
    from .exhibits import Exhibit

log = logging.getLogger(__name__)

GH_API = "https://api.github.com"

CODE_EXT = {
    ".py", ".pyi", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".svelte", ".astro",
    ".java", ".kt", ".kts", ".scala", ".groovy", ".gradle", ".clj",
    ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx", ".m", ".mm", ".cs", ".fs", ".vb",
    ".rs", ".go", ".rb", ".php", ".swift", ".dart", ".lua", ".r", ".jl", ".pl", ".ex", ".exs", ".erl",
    ".hs", ".ml", ".zig", ".nim", ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1", ".bat", ".cmd",
    ".sql", ".graphql", ".proto", ".glsl", ".vert", ".frag", ".vsh", ".fsh", ".hlsl", ".wgsl",
    ".shader", ".cginc", ".compute", ".html", ".htm", ".css", ".scss", ".sass", ".less",
    ".mcfunction", ".zs", ".tf", ".nix", ".cmake",
}
# build / shell scripts: kept and searchable, but not "main files"
TOOLING_EXT = {".gradle", ".kts", ".cmd", ".bat", ".ps1", ".psm1", ".sh", ".bash", ".zsh", ".fish", ".cmake",
               ".nix", ".tf"}
DOC_EXT = {".md", ".markdown", ".rst", ".txt", ".adoc"}
CONF_EXT = {".json", ".jsonc", ".json5", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".xml",
            ".properties", ".mcmeta"}
CONF_NAMES = {"dockerfile", "makefile", "cmakelists.txt", "justfile", "procfile"}
SKIP_DIRS = {
    ".git", "node_modules", "dist", "build", "out", "target", ".gradle", ".idea", ".vscode", ".vs",
    "vendor", "__pycache__", ".venv", "venv", "env", ".tox", ".mypy_cache", ".pytest_cache",
    ".ruff_cache", ".next", ".nuxt", ".svelte-kit", "coverage", "bin", "obj", "run", "runs", "logs",
    ".cache", "site-packages", "third_party", "thirdparty", "generated", "pods", "deriveddata",
}
SKIP_NAMES = {"package-lock.json", "pnpm-lock.yaml", "yarn.lock", "poetry.lock", "uv.lock", "cargo.lock",
              "composer.lock", "gemfile.lock", "go.sum", "gradlew", "gradlew.bat"}
# files that typically hold credentials are never fetched
SECRET_FILE = re.compile(
    r"(^|/)(\.env(\..*)?|[^/]*\.(pem|key|p12|pfx|jks|keystore|crt|cer|der|kdbx|asc|gpg)"
    r"|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*(secret|credential|password)[^/]*|\.npmrc|\.pypirc|\.netrc|\.htpasswd)$",
    re.I)
# Minecraft-style resource/data packs: thousands of JSON files that only add search noise
ASSET_DATA = re.compile(r"/(models|blockstates|textures|sounds|loot_tables?|recipes?|advancements?|tags|"
                        r"structures|particles|atlases|font|worldgen|damage_type)/", re.I)
LOW_PRIORITY = re.compile(r"(^|/)(tests?|spec|specs|__tests__|testdata|fixtures|examples?|samples?|docs?|"
                          r"benchmarks?)/|(^|/)(test_[^/]*|[^/]*(_test|\.test|\.spec|Test|Tests)\.[a-z]+)$")
ENTRY_NAME = re.compile(r"(^|/)(main|app|index|server|cli|__main__|engine|core|session|manager|plugin)\.[a-z]+$"
                        r"|(Mod|Main|Plugin|Client|Server)\.(java|kt)$", re.I)

MAX_FILE = 200_000           # bytes per file
MAX_TOTAL = 5_000_000        # bytes of text per repo
MAX_FILES = 1500
TARBALL_LIMIT = 40_000_000   # whole-tree size above which files are fetched one by one
PER_FILE_LIMIT = 800         # files fetched one by one at most
READ_LINES = 160
READ_CHARS = 9000
LINE_CHARS = 240

# ── redaction ───────────────────────────────────────────────────
_TOKEN_SHAPES = [
    re.compile(r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----.{0,20000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----", re.S),
    re.compile(r"\b(?:sk|rk|pk)-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_\-]{16,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_\-]{30,}"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9\-]{10,}"),
    re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"),
    re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9_\-.=+/]{20,}"),
]
_KEYWORD = r"(?:api[_\-]?key|apikey|secret|token|passw(?:or)?d|pwd|access[_\-]?key|private[_\-]?key|credential|auth[_\-]?key)"
_HAS_KEYWORD = re.compile(_KEYWORD, re.I)
# Identifier parts are length-bounded and must start a [\w.-] run: an unbounded [\w.-]* restarted at
# every word boundary backtracks quadratically on long dotted / base64url runs, and `re` holds the
# GIL while it does (a thread does not protect the event loop).
_SECRET_NAME = r"(?<![\w.\-])[\w.\-]{0,64}" + _KEYWORD + r"[\w.\-]{0,64}"
_ASSIGNED_QUOTED = re.compile(r"(?i)(" + _SECRET_NAME + r"[\"']?[ \t]{0,4}[:=][ \t]{0,4}[a-z]?)([\"'])([^\"'\s]{8,512})\2")
# bare values (YAML / .properties); env-var *names* such as DEEPSEEK_API_KEY are not secrets
_ASSIGNED_BARE = re.compile(r"(?i)^([ \t]{0,40}" + _SECRET_NAME + r"[ \t]{0,4}[:=][ \t]{0,4})"
                            r"(?![A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+[ \t]*$)([A-Za-z0-9_\-./+=]{16,512})[ \t]*$")


def redact(text: str) -> str:
    for rx in _TOKEN_SHAPES:
        text = rx.sub("[REDACTED]", text)
    if not _HAS_KEYWORD.search(text):
        return text
    lines = text.split("\n")
    for i, line in enumerate(lines):
        if _HAS_KEYWORD.search(line):
            line = _ASSIGNED_QUOTED.sub(lambda m: f"{m.group(1)}{m.group(2)}[REDACTED]{m.group(2)}", line)
            lines[i] = _ASSIGNED_BARE.sub(lambda m: f"{m.group(1)}[REDACTED]", line)
    return "\n".join(lines)


# ── selection ───────────────────────────────────────────────────
def _suffix(name: str) -> str:
    return PurePosixPath(name).suffix.lower()


def wanted(path: str, size: int) -> bool:
    low = path.lower()
    parts = low.split("/")
    if any(p in SKIP_DIRS for p in parts[:-1]) or size > MAX_FILE:
        return False
    name = parts[-1]
    if name in SKIP_NAMES or SECRET_FILE.search(low) or name.endswith((".min.js", ".min.css", ".map")):
        return False
    ext = _suffix(name)
    if ext in CODE_EXT or name in CONF_NAMES:
        return True
    if ext in DOC_EXT:
        return size <= 60_000
    if ext in CONF_EXT:
        return size <= 30_000 and not ASSET_DATA.search("/" + low)
    return False


def priority(path: str) -> int:
    """0 = program source, 1 = docs / config / build scripts, 2 = tests, examples, docs folders."""
    if LOW_PRIORITY.search(path):
        return 2
    ext = _suffix(path)
    return 0 if ext in CODE_EXT and ext not in TOOLING_EXT else 1


def select(blobs: list[tuple[str, int]]) -> list[tuple[str, int]]:
    """Source files worth keeping, most useful first, within the size budget."""
    cands = sorted(((p, s) for p, s in blobs if wanted(p, s)), key=lambda ps: (priority(ps[0]), ps[0].count("/"), ps[0]))
    out, total = [], 0
    for path, size in cands:
        if len(out) >= MAX_FILES or total + size > MAX_TOTAL:
            continue
        out.append((path, size))
        total += size
    return out


def _decode(raw: bytes) -> str | None:
    if b"\x00" in raw[:8000]:
        return None
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("utf-8", errors="replace")


# ── fetching ────────────────────────────────────────────────────
def _headers(token: str, raw: bool = False) -> dict:
    h = {"Accept": "application/vnd.github.raw+json" if raw else "application/vnd.github+json",
         "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "RepoGallery"}
    if token:
        h["Authorization"] = f"Bearer {token}"
    return h


async def _via_tarball(http: httpx.AsyncClient, token: str, repo: str, ref: str, paths: set[str]) -> dict[str, str]:
    # api.github.com answers with a redirect to codeload; the token never follows it
    resp = await http.get(f"{GH_API}/repos/{repo}/tarball/{quote(ref, safe='')}", headers=_headers(token),
                          follow_redirects=False)
    if resp.status_code not in (301, 302, 303, 307, 308):
        resp.raise_for_status()
        raise RuntimeError(f"unexpected tarball response {resp.status_code}")
    url = resp.headers.get("location", "")
    host = urlparse(url).hostname or ""
    if urlparse(url).scheme != "https" or not (host == "github.com" or host.endswith((".github.com", ".githubusercontent.com"))):
        raise RuntimeError(f"unexpected tarball location {host}")
    data = bytearray()
    async with http.stream("GET", url, headers={"User-Agent": "RepoGallery"}, follow_redirects=True) as r:
        if r.status_code >= 400:  # never put the URL in the error: for private repos it carries a short-lived token
            raise RuntimeError(f"codeload returned HTTP {r.status_code}")
        async for chunk in r.aiter_bytes():
            data.extend(chunk)
            if len(data) > TARBALL_LIMIT * 1.2:
                raise RuntimeError("tarball too large")
    return await asyncio.to_thread(_read_tar, bytes(data), paths)


def _read_tar(data: bytes, paths: set[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for member in tar:
            if not member.isfile():
                continue
            _, _, path = member.name.partition("/")  # strip the "<owner>-<repo>-<sha>/" root
            if path not in paths:
                continue
            fh = tar.extractfile(member)
            if fh is None:
                continue
            text = _decode(fh.read(MAX_FILE + 1))
            if text is not None:
                out[path] = text
    return out


async def _via_contents(http: httpx.AsyncClient, token: str, repo: str, ref: str, paths: list[str]) -> dict[str, str]:
    sem = asyncio.Semaphore(12)
    out: dict[str, str] = {}

    async def one(path: str) -> None:
        async with sem:
            try:
                r = await http.get(f"{GH_API}/repos/{repo}/contents/{quote(path)}", params={"ref": ref},
                                   headers=_headers(token, raw=True))
            except httpx.HTTPError:
                return
            if r.status_code == 200:
                text = _decode(r.content[:MAX_FILE + 1])
                if text is not None:
                    out[path] = text

    await asyncio.gather(*(one(p) for p in paths))
    return out


async def fetch_code(http: httpx.AsyncClient, token: str, repo: str, ref: str) -> dict:
    """Download the repo's source files (filtered, redacted) — the content of data/code/<id>.json."""
    resp = await http.get(f"{GH_API}/repos/{repo}/git/trees/{quote(ref, safe='')}", params={"recursive": "1"},
                          headers=_headers(token))
    resp.raise_for_status()
    tree = resp.json()
    blobs = [(e["path"], int(e.get("size") or 0)) for e in tree.get("tree", []) if e.get("type") == "blob"]
    picked = select(blobs)
    whole = sum(s for _, s in blobs)
    if whole <= TARBALL_LIMIT:
        files = await _via_tarball(http, token, repo, ref, {p for p, _ in picked})
        how = "tarball"
    else:
        files = await _via_contents(http, token, repo, ref, [p for p, _ in picked[:PER_FILE_LIMIT]])
        how = "contents"
    files = await asyncio.to_thread(lambda: {p: redact(t) for p, t in sorted(files.items())})
    log.info("code %s: %d/%d files kept (%s, tree %.1f MB)", repo, len(files), len(blobs), how, whole / 1e6)
    return {"repo": repo, "ref": ref, "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "tree_files": len(blobs), "truncated": bool(tree.get("truncated")), "files": files}


# ── reading ─────────────────────────────────────────────────────
class CodeBase:
    """One repository's cached source, searchable and readable by line."""

    def __init__(self, ex_id: str, data: dict):
        self.id = ex_id
        self.repo: str = data.get("repo", "")
        self.files: dict[str, str] = data.get("files") or {}
        self.tree_files = int(data.get("tree_files") or len(self.files))
        self._lines: dict[str, list[str]] = {}

    def lines(self, path: str) -> list[str]:
        if path not in self._lines:
            self._lines[path] = self.files[path].splitlines()
        return self._lines[path]

    # paths
    def resolve(self, path: str) -> tuple[str | None, list[str]]:
        p = (path or "").strip().replace("\\", "/").strip("/")
        if p in self.files:
            return p, []
        lower = {k.lower(): k for k in self.files}
        if p.lower() in lower:
            return lower[p.lower()], []
        hits = [k for k in self.files if k.lower().endswith("/" + p.lower())]
        if not hits:
            base = p.lower().rsplit("/", 1)[-1]
            hits = [k for k in self.files if k.lower().rsplit("/", 1)[-1] == base]
        if len(hits) == 1:
            return hits[0], []
        return None, sorted(hits)[:8]

    def is_dir(self, path: str) -> bool:
        p = (path or "").strip().replace("\\", "/").strip("/")
        return p == "" or any(k.startswith(p + "/") for k in self.files)

    def listing(self, path: str = "", limit: int = 60) -> str:
        p = (path or "").strip().replace("\\", "/").strip("/")
        pre = p + "/" if p else ""
        dirs: Counter[str] = Counter()
        files: list[str] = []
        for k in self.files:
            if not k.startswith(pre):
                continue
            rest = k[len(pre):]
            if "/" in rest:
                dirs[rest.split("/", 1)[0]] += 1
            else:
                files.append(rest)
        rows = [f"{d}/（{n}ファイル）" for d, n in sorted(dirs.items())]
        rows += [f"{f}（{len(self.lines(pre + f))}行）" for f in sorted(files)]
        more = f"\n…ほか {len(rows) - limit} 件" if len(rows) > limit else ""
        return f"{p or '（ルート）'} の中身:\n" + "\n".join(rows[:limit]) + more

    # tools
    def read(self, path: str, start: int | None = None, end: int | None = None) -> dict:
        resolved, candidates = self.resolve(path)
        if resolved is None:
            if self.is_dir(path):
                return {"kind": "dir", "text": self.listing(path)}
            if candidates:
                return {"kind": "error", "text": f"「{path}」に当てはまるファイルが複数ある: " + ", ".join(candidates)}
            return {"kind": "error", "text": f"「{path}」は見つからない。search_code で探すか、path を空にして一覧を見る。"}
        lines = self.lines(resolved)
        total = len(lines)
        if total == 0:
            return {"kind": "error", "text": f"{resolved} は空のファイル（0行）。"}
        s = max(1, min(int(start or 1), max(1, total)))
        e = int(end) if end else s + READ_LINES - 1
        e = max(s, min(total, e, s + READ_LINES - 1))
        out, chars = [], 0
        for i in range(s, e + 1):
            line = lines[i - 1]
            if len(line) > LINE_CHARS:
                line = line[:LINE_CHARS] + "…"
            chars += len(line) + 6
            if chars > READ_CHARS and out:
                e = i - 1
                break
            out.append(line)
        return {"kind": "file", "path": resolved, "start": s, "end": e, "total": total, "lines": out}

    def search(self, query: str, max_files: int = 8, per_file: int = 3) -> dict:
        terms = [t for t in re.split(r"[|,\s、]+", query or "") if len(t) >= 2][:8]
        if not terms:
            return {"query": query, "files": 0, "lines": 0, "hits": []}
        rxs = [re.compile(re.escape(t), re.I) for t in terms]
        scored = []
        total_lines = 0
        for path in self.files:
            low = path.lower()
            path_hits = {i for i, t in enumerate(terms) if t.lower() in low}
            seen = set(path_hits)
            hits = []
            for n, line in enumerate(self.lines(path), 1):
                matched = {i for i, rx in enumerate(rxs) if rx.search(line)}
                if matched:
                    seen |= matched
                    hits.append((len(matched), n, line))
            if not hits and not path_hits:
                continue
            total_lines += len(hits)
            score = len(seen) * 10 + len(path_hits) * 4 + min(len(hits), 12) * 0.5
            if priority(path) == 1:
                score *= 0.6
            elif priority(path) == 2:
                score *= 0.8
            best = sorted(hits, key=lambda h: (-h[0], h[1]))[:per_file]
            scored.append((score, path, sorted(best, key=lambda h: h[1])))
        scored.sort(key=lambda x: (-x[0], x[1]))
        out = []
        for _, path, best in scored[:max_files]:
            if not best:
                out.append({"path": path, "line": 0, "text": "（ファイル名が一致）"})
            for _, n, line in best:
                out.append({"path": path, "line": n, "text": line.strip()[:160]})
        return {"query": " | ".join(terms), "files": len(scored), "lines": total_lines, "hits": out}

    # prompt
    def key_files(self, limit: int = 30) -> list[str]:
        code = [p for p in self.files if priority(p) == 0]
        if not code:
            code = list(self.files)
        ranked = sorted(code, key=lambda p: -(math.log(len(self.lines(p)) + 1) + (2.5 if ENTRY_NAME.search(p) else 0)
                                                 - 0.1 * p.count("/")))
        return sorted(ranked[:limit])

    def overview_text(self, limit: int = 30) -> str:
        exts = Counter(_suffix(p) or p.rsplit("/", 1)[-1] for p in self.files)
        kinds = "、".join(f"{e.lstrip('.')} {n}" for e, n in exts.most_common(6))
        code = [p for p in self.files if priority(p) == 0] or list(self.files)
        prefix = posixpath.commonpath([posixpath.dirname(p) for p in code]) if len(code) > 1 else ""
        if prefix.count("/") < 1:  # only worth abbreviating deep package roots (src/main/java/…)
            prefix = ""
        cut = len(prefix) + 1 if prefix else 0
        lines = [f"ファイル {len(self.files)} 個（{kinds}）"]
        if prefix:
            lines.append(f"ソースの根: {prefix}/（read_code ではこの部分を省略してよい）")
        folders = Counter(p[cut:].split("/", 1)[0] + "/" for p in code if "/" in p[cut:])
        if len(folders) > 1:
            lines.append("フォルダ: " + "、".join(f"{d} {n}" for d, n in folders.most_common(14)))
        lines.append("主なファイル:")
        for k in self.key_files(limit):
            shown = k[cut:] if prefix and k.startswith(prefix + "/") else k
            lines.append(f"- {shown}（{len(self.lines(k))}行）")
        return "\n".join(lines)


class CodeLibrary:
    """Lazy, mtime-checked cache of data/code/<id>.json."""

    def __init__(self, settings: "Settings"):
        self.settings = settings
        self._cache: dict[str, tuple[float, CodeBase]] = {}

    @property
    def dir(self) -> Path:
        return self.settings.data_dir / "code"

    def path(self, ex_id: str) -> Path:
        return self.dir / f"{ex_id}.json"

    def enabled(self) -> bool:
        return self.settings.guide.get("code_reading", True) is not False

    def has(self, exhibit: "Exhibit | None") -> bool:
        """Cheap check (no parsing): may the guide read this exhibit's code?"""
        return (exhibit is not None and self.enabled() and exhibit.code_allowed
                and self.path(exhibit.id).exists())

    def get(self, exhibit: "Exhibit | None") -> CodeBase | None:
        """The exhibit's code if the guide may read it (policy + cache present)."""
        if exhibit is None or not self.enabled() or not exhibit.code_allowed:
            return None
        path = self.path(exhibit.id)
        if not path.exists():
            return None
        mtime = path.stat().st_mtime
        hit = self._cache.get(exhibit.id)
        if hit and hit[0] == mtime:
            return hit[1]
        try:
            base = CodeBase(exhibit.id, json.loads(path.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError) as exc:
            log.warning("code cache %s unreadable: %s", path, exc)
            return None
        self._cache[exhibit.id] = (mtime, base)
        return base

    def save(self, ex_id: str, data: dict) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        self.path(ex_id).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        self._cache.pop(ex_id, None)

    def meta(self, ex_id: str) -> dict:
        """Cache header without the file bodies (for staleness checks)."""
        path = self.path(ex_id)
        if not path.exists():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        return {k: v for k, v in data.items() if k != "files"}

    def delete(self, ex_id: str) -> None:
        self.path(ex_id).unlink(missing_ok=True)
        self._cache.pop(ex_id, None)
