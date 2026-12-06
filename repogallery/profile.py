"""The museum's director — the portfolio's author: profile.yaml → the entrance "staff" panel,
and everything the guide may say about the author. Re-read when the file changes (edit it live,
like the prompts). Only what the file says is ever told; it lives in git, so public facts only."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import TYPE_CHECKING

import yaml

from .exhibits import HINT_KEYS, SAFE_URL, as_url

if TYPE_CHECKING:
    from .config import Settings

log = logging.getLogger(__name__)

PROFILE_ID = "profile"  # station / focus id of the entrance panel


class Profile:
    def __init__(self, settings: "Settings"):
        self.settings = settings
        self._cache: tuple[float, dict] | None = None

    @property
    def path(self) -> Path | None:
        return self.settings.path_of(self.settings.site.get("profile_file") or "profile.yaml")

    def data(self) -> dict:
        path = self.path
        if path is None or not path.exists():
            return {}
        mtime = path.stat().st_mtime
        if self._cache and self._cache[0] == mtime:
            return self._cache[1]
        try:
            raw = yaml.safe_load(path.read_text(encoding="utf-8-sig")) or {}
        except (OSError, yaml.YAMLError) as exc:  # a typo while editing must not take the panel down
            log.warning("profile %s unreadable, keeping the previous one: %s", path.name, exc)
            return self._cache[1] if self._cache else {}
        raw = raw if isinstance(raw, dict) else {}
        self._cache = (mtime, raw)
        return raw

    @property
    def available(self) -> bool:
        return bool(self.data().get("name"))

    def public(self) -> dict | None:
        """What the page shows (panel + info card)."""
        d = self.data()
        if not d.get("name"):
            return None
        name = str(d["name"])
        links = [{"label": str(link.get("label") or link["url"]), "url": str(link["url"])}
                 for link in d.get("links") or []
                 if isinstance(link, dict) and SAFE_URL.match(str(link.get("url") or ""))]
        staff = [{"name": str(s["name"]), "role": str(s.get("role") or ""), "note": str(s.get("note") or "").strip()}
                 for s in d.get("staff") or [] if isinstance(s, dict) and s.get("name")]
        return {
            "id": PROFILE_ID,
            "name": name,
            "reading": str(d.get("reading") or ""),
            "role": str(d.get("role") or "館長"),
            "tagline": str(d.get("tagline") or ""),
            "emblem": str(d.get("emblem") or name[:1])[:2],
            "photo": as_url(str(d["photo"])) if d.get("photo") else None,
            "greeting": str(d.get("greeting") or "").strip(),
            "skills": [str(s) for s in d.get("skills") or []][:10],
            "links": links[:6],
            "staff": staff[:3],
        }

    def aliases(self) -> list[str]:
        """Words that send the visitor to the panel ("館長" / the author's name), never 作者さん:
        she says that all the time about every work."""
        d = self.data()
        names = [d.get("name"), d.get("reading"), d.get("role"), "プロフィール"]
        return [str(n).strip().lower() for n in names if n and len(str(n).strip()) >= 2]

    def detail_text(self) -> str:
        """Grounding for the guide: everything she may say about the author."""
        d = self.data()
        if not d.get("name"):
            return ""
        reading = f"（読み方: {d['reading']}。話すときはこの読み方を使う）" if d.get("reading") else ""
        call_name = f"{d.get('reading') or d['name']}さん"
        lines = [f"名前: {d['name']}{reading}",
                 f"肩書き: {d.get('role') or '館長'}。この美術館の作者で、発表の相方。呼ぶときは「{call_name}」。"]
        if d.get("tagline"):
            lines.append(f"ひとこと: {d['tagline']}")
        if d.get("greeting"):
            lines.append("入口のパネルに載っているごあいさつ: " + " ".join(str(d["greeting"]).split()))
        about = [str(a) for a in d.get("about") or [] if str(a).strip()]
        if about:
            lines.append(f"{call_name}についての事実（ここに書いていないことは話さない。推測もしない）:\n"
                         + "\n".join(f"- {a}" for a in about))
        if d.get("skills"):
            lines.append("得意なこと: " + "、".join(map(str, d["skills"])))
        hints = d.get("guide") if isinstance(d.get("guide"), dict) else {}
        labels = {"emphasize": "紹介で重点的に伝えること", "avoid": "触れないこと", "audience": "想定する聞き手",
                  "tone": "話し方の方向性", "facts": "確定している事実"}
        for key in HINT_KEYS:
            value = hints.get(key)
            if value:
                lines.append(f"{labels[key]}: {' / '.join(map(str, value)) if isinstance(value, list) else value}")
        return "\n".join(lines)
