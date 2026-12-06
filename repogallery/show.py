"""Presentation run-sheet: only the structure is fixed; the guide's words are generated live."""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from pathlib import Path

import yaml

log = logging.getLogger(__name__)


@dataclass
class Beat:
    index: int
    id: str
    title: str
    lead: str = "presenter"          # who opens the beat: "guide" | "presenter"
    presenter: str = ""              # what the presenter roughly says (teleprompter only)
    goal: str = ""                   # what the guide should get across
    focus: str | None = None         # exhibit id (None = stay; "entrance" = overview)
    demo: str | None = None          # exhibit id whose demo opens after the guide's line
    notes: str = ""                  # extra direction for the guide in this beat
    add_repo: str | None = None      # live add: this repository becomes an exhibit during the beat
    code: bool = False               # the guide may search / read exhibit source in this beat

    def info(self) -> dict:
        return {"index": self.index, "id": self.id, "title": self.title, "lead": self.lead,
                "presenter": self.presenter, "goal": self.goal, "focus": self.focus, "demo": self.demo,
                "add_repo": self.add_repo, "code": self.code}


@dataclass
class Show:
    title: str
    duration_min: float
    notes: str
    beats: list[Beat] = field(default_factory=list)

    def summary(self) -> dict:
        return {"title": self.title, "duration_min": self.duration_min, "beats": [b.info() for b in self.beats]}

    def beat(self, index: int) -> Beat | None:
        return self.beats[index] if 0 <= index < len(self.beats) else None

    def state(self, index: int, running: bool) -> dict:
        cur, nxt = self.beat(index), self.beat(index + 1)
        return {"index": index, "total": len(self.beats), "beat": cur.info() if cur else None,
                "next": nxt.info() if nxt else None, "running": running}

    def run_sheet_text(self) -> str:
        """Stable part of the prompt (kept identical across turns for prefix caching)."""
        lines = [f"発表タイトル: {self.title}（持ち時間 約{self.duration_min:g}分）"]
        if self.notes.strip():
            lines.append("舞台全体の注意事項:\n" + self.notes.strip())
        lines.append("進行表（この順で進む。台詞は決まっていない。各場面の狙いだけ守る）:")
        for b in self.beats:
            who = "琴葉から" if b.lead == "guide" else "発表者から"
            line = f"{b.index + 1}. 「{b.title}」({who}) 狙い: {b.goal}"
            if b.add_repo:
                line += " ／ この場面で新しい作品が目の前で展示に加わる"
            if b.presenter:
                line += f" ／ 発表者の予定の台詞: {b.presenter}"
            lines.append(line)
        return "\n".join(lines)

    def current_text(self, index: int, elapsed_s: float | None) -> str:
        b = self.beat(index)
        if b is None:
            return "いまは進行表の最後まで終わったあと。締めの雑談として短く応じる。"
        lines = [f"いまの場面: {b.index + 1}/{len(self.beats)}「{b.title}」", f"この場面の狙い: {b.goal}"]
        if b.notes:
            lines.append(f"この場面の演出メモ: {b.notes}")
        nxt = self.beat(index + 1)
        if nxt:
            lines.append(f"次の場面: 「{nxt.title}」（先取りして話さない）")
        if elapsed_s is not None:
            left = self.duration_min * 60 - elapsed_s
            lines.append(f"経過 {elapsed_s / 60:.1f}分 / 残り 約{max(0.0, left) / 60:.1f}分"
                         + ("（押しているので特に短く）" if left < 60 else ""))
        return "\n".join(lines)


def load_show(path: Path | None) -> Show | None:
    if path is None or not path.exists():
        if path is not None:
            log.warning("show file not found: %s", path)
        return None
    raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    beats = []
    for i, b in enumerate(raw.get("beats") or []):
        if not isinstance(b, dict):
            continue
        beats.append(Beat(
            index=len(beats),
            id=str(b.get("id") or f"beat{i + 1}"),
            title=str(b.get("title") or b.get("id") or f"場面{i + 1}"),
            lead="guide" if str(b.get("lead", "presenter")) == "guide" else "presenter",
            presenter=str(b.get("presenter") or ""),
            goal=str(b.get("goal") or ""),
            focus=b.get("focus"),
            demo=b.get("demo"),
            notes=str(b.get("notes") or ""),
            add_repo=str(b["add_repo"]).strip() if b.get("add_repo") else None,
            code=bool(b.get("code", False)),
        ))
    return Show(title=str(raw.get("title") or "発表"), duration_min=float(raw.get("duration_min") or 5),
                notes=str(raw.get("notes") or ""), beats=beats)
