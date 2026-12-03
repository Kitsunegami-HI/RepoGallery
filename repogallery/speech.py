"""Text plumbing between the LLM stream and the voice.

- SpeakableFilter: drops code fences / math that must never be read aloud
  (from the companion bridge; tokens arrive in fragments, so it is stateful).
- SentenceSplitter: token stream → sentences for per-sentence TTS. Never cuts
  inside a `[tag]`, keeps closing quotes with their sentence, and can cut the
  *first* sentence early at a comma to get the first audio out sooner.
- for_tts / for_subtitle / detect_emotion: what goes to TTS vs the screen.
"""

from __future__ import annotations

import re

SENTENCE_ENDS = frozenset("。？！?!\n")
CLOSERS = frozenset("」』）)】〉》\"'”’")
SOFT_BREAKS = frozenset("、，,")

BRACKET_TAG = re.compile(r"\[[^\[\]\n]{1,60}\]")
PAREN_SPAN = re.compile(r"[（(][^（）()\n]{0,60}[）)]")
PHONEME = re.compile(r"<\|phoneme_start\|>.*?<\|phoneme_end\|>")
EMOJI = re.compile(
    "[\U0001F000-\U0001FAFF\U00002600-\U000027BF\U0001F900-\U0001F9FF\U00002B00-\U00002BFF️‍]+"
)
MARKDOWN_NOISE = re.compile(r"[*#`_]{1,3}")
HAS_SPEECH = re.compile(r"[0-9A-Za-z぀-ヿ㐀-鿿가-힯]")
SPACES = re.compile(r"[ \t　]{2,}")


class SpeakableFilter:
    """Remove fenced code blocks, $$ math $$ and $ inline math $ from a token stream."""

    def __init__(self) -> None:
        self._in_fence = False
        self._in_math_block = False
        self._in_inline_math = False
        self._pending = ""

    def _suppress(self) -> bool:
        return self._in_fence or self._in_math_block or self._in_inline_math

    def feed(self, text: str) -> str:
        out: list[str] = []
        buf = self._pending + text
        self._pending = ""
        i, n = 0, len(buf)
        while i < n:
            ch = buf[i]
            if ch == "`":
                j = i
                while j < n and buf[j] == "`":
                    j += 1
                run = j - i
                if run >= 3:
                    if not self._in_math_block and not self._in_inline_math:
                        self._in_fence = not self._in_fence
                    i = j
                    continue
                if j == n:
                    self._pending = "`" * run
                    break
                i = j
                continue
            if ch == "$" and not self._in_fence:
                j = i
                while j < n and buf[j] == "$":
                    j += 1
                run = j - i
                if run == 1 and j == n:
                    self._pending = "$"
                    break
                if run >= 2:
                    self._in_math_block = not self._in_math_block
                else:
                    self._in_inline_math = not self._in_inline_math
                i = j
                continue
            if ch == "\n" and self._in_inline_math:
                self._in_inline_math = False
            if not self._suppress():
                out.append(ch)
            i += 1
        return "".join(out)

    def flush(self) -> str:
        tail = "" if self._suppress() else self._pending
        self._pending = ""
        return tail


class SentenceSplitter:
    def __init__(self, first_chunk_min_chars: int = 0, max_chars: int = 140) -> None:
        self._buf = ""
        self._emitted = 0
        self.first_min = max(0, int(first_chunk_min_chars or 0))
        self.max_chars = max_chars

    def feed(self, text: str) -> list[str]:
        self._buf += text
        out: list[str] = []
        while True:
            cut = self._find_cut()
            if cut is None:
                break
            piece, self._buf = self._buf[:cut].strip(), self._buf[cut:]
            if piece:
                out.append(piece)
                self._emitted += 1
        return out

    def flush(self) -> list[str]:
        piece, self._buf = self._buf.strip(), ""
        if piece:
            self._emitted += 1
            return [piece]
        return []

    def _find_cut(self) -> int | None:
        buf, n, depth = self._buf, len(self._buf), 0
        for i, ch in enumerate(buf):
            if ch == "[":
                depth += 1
            elif ch == "]":
                depth = max(0, depth - 1)
            elif depth == 0 and ch in SENTENCE_ENDS:
                j = i + 1
                while j < n and (buf[j] in SENTENCE_ENDS or buf[j] in CLOSERS):
                    j += 1
                if j == n and ch != "\n":
                    return None  # a closing quote or more text may still follow; wait for the next delta
                return j
        if self._emitted == 0 and self.first_min:
            visible, depth = 0, 0
            for i, ch in enumerate(buf):
                if ch == "[":
                    depth += 1
                elif ch == "]":
                    depth = max(0, depth - 1)
                elif depth == 0:
                    visible += 1
                    if ch in SOFT_BREAKS and visible >= self.first_min and i + 1 < n:
                        return i + 1
        if self.max_chars and n > self.max_chars:
            k = max(buf.rfind(c) for c in SOFT_BREAKS)
            if k > 0:
                return k + 1
        return None


def _tidy(text: str) -> str:
    text = EMOJI.sub("", text)
    text = SPACES.sub(" ", text)
    return text.strip()


def for_tts(sentence: str, tag_style: str) -> str:
    """Text sent to TTS. Returns '' when nothing speakable is left."""
    text = MARKDOWN_NOISE.sub("", sentence)
    if tag_style == "bracket":
        text = PAREN_SPAN.sub(" ", text)          # stage directions out, [tags] stay for the engine
    elif tag_style == "paren":
        text = BRACKET_TAG.sub(" ", text)
    else:
        text = PAREN_SPAN.sub(" ", BRACKET_TAG.sub(" ", text))
        text = PHONEME.sub("", text)
    text = _tidy(text)
    probe = PHONEME.sub("x", BRACKET_TAG.sub("", PAREN_SPAN.sub("", text)))
    return text if HAS_SPEECH.search(probe) else ""


def for_subtitle(text: str) -> str:
    text = BRACKET_TAG.sub("", text)
    text = PAREN_SPAN.sub("", text)
    text = PHONEME.sub("", text)
    text = MARKDOWN_NOISE.sub("", text)
    return _tidy(text)


_EMOTION_KEYWORDS: list[tuple[str, tuple[str, ...]]] = [
    ("happy", ("happy", "excit", "delight", "joy", "laugh", "chuckl", "giggl", "proud", "satisf", "grate",
               "hope", "optimis", "cheer", "smil", "playful", "嬉", "楽", "笑", "喜", "わくわく", "にこ", "开心", "高兴")),
    ("surprised", ("surpris", "gasp", "shock", "amaz", "astonish", "wow", "驚", "びっくり", "惊")),
    ("sad", ("sad", "upset", "lonely", "regret", "disappoint", "sob", "cry", "moved", "nostalg", "sorrow",
             "悲", "寂", "泣", "しょんぼり", "难过", "伤心")),
    ("angry", ("angry", "frustrat", "annoy", "irritat", "pout", "怒", "むっ", "ぷんぷん", "生气")),
    ("relaxed", ("relax", "calm", "soft", "gentle", "whisper", "sleep", "yawn", "sigh", "tired", "lazy", "drows",
                 "peace", "dreamy", "眠", "ねむ", "のんびり", "穏", "優し", "ささや", "ふわ", "放松", "温柔")),
]


def detect_emotion(sentence: str, allowed: set[str]) -> str | None:
    """Map the sentence's [tags] to one whitelisted VRM preset (first match wins)."""
    for tag in BRACKET_TAG.findall(sentence):
        word = tag[1:-1].strip().lower()
        for preset, keys in _EMOTION_KEYWORDS:
            if preset in allowed and any(k in word for k in keys):
                return preset
    return None
