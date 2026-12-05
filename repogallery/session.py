"""GuideSession — one browser connection.

    browser ──WS──  GuideSession ── LLM (stream) ─┐
                         │                         ├─ Speaker: ordered sentences + UI commands
                         └── ASR                   └─ TTS per sentence (look-ahead)

Latency design (inherited from the companion bridge, plus a few more):
- LLM deltas go to the browser immediately (`message.delta`); sentence assembly
  feeds TTS without waiting for the reply to finish.
- The first sentence may be cut early at a comma (`speech.first_chunk_min_chars`).
- TTS look-ahead: the next sentence is synthesised while the current one streams,
  so there is no gap between sentences; delivery order stays strict.
- Clicks, beats and exhibit names in the user's words move the camera
  deterministically *before* the LLM runs — no tool round-trip.
- Every turn has its own cancel Event and task; a new turn or `interrupt` cancels
  LLM + TTS at once (no shared-flag race).
- Code questions: the first code lookup is covered by a short spoken filler while
  the next LLM round runs, and the code she reads is shown on screen.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import random
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Awaitable, Callable

from fastapi import WebSocket

from . import prompts
from .live import LiveAddError
from .profile import PROFILE_ID
from .providers.llm import assistant_tool_message
from .speech import SentenceSplitter, SpeakableFilter, detect_emotion, for_subtitle, for_tts
from .tools import CODE_TOOLS, run_tool, tool_specs

if TYPE_CHECKING:
    from .app import AppState
    from .show import Show

log = logging.getLogger(__name__)

MAX_AUDIO_BYTES = 8 * 1024 * 1024
MAX_TOOL_ROUNDS = 3  # tool rounds per turn; one more round then must answer


@dataclass
class _Sentence:
    subtitle: str
    emotion: str | None
    tts_text: str
    chunks: asyncio.Queue = field(default_factory=asyncio.Queue)
    task: asyncio.Task | None = None


@dataclass
class _Command:
    payload: dict


class Speaker:
    """Ordered output of one turn: sentences (with TTS look-ahead) and UI commands."""

    def __init__(self, session: "GuideSession", cancelled: asyncio.Event):
        self.session = session
        self.app = session.app
        self.cancelled = cancelled
        lookahead = int(self.app.settings.speech.get("tts_lookahead", 2) or 1)
        self.sem = asyncio.Semaphore(max(1, lookahead))
        self.jobs: asyncio.Queue = asyncio.Queue()
        self.allowed = set(self.app.settings.guide.get("expressions") or [])
        self.started_speaking = False
        self.said = 0  # sentences queued so far
        self.sender = asyncio.create_task(self._send_loop())

    def say(self, raw: str) -> None:
        subtitle = for_subtitle(raw)
        tts = self.app.tts
        tts_text = for_tts(raw, tts.tag_style) if tts.available else ""
        if not subtitle and not tts_text:
            return
        job = _Sentence(subtitle, detect_emotion(raw, self.allowed), tts_text)
        if tts_text:
            job.task = asyncio.create_task(self._synth(job))
        self.said += 1
        self.jobs.put_nowait(job)

    def command(self, payload: dict) -> None:
        self.jobs.put_nowait(_Command(payload))

    async def finish(self) -> None:
        self.jobs.put_nowait(None)
        await self.sender

    def abort(self) -> None:
        self.cancelled.set()
        if not self.sender.done():
            self.sender.cancel()
        while not self.jobs.empty():
            job = self.jobs.get_nowait()
            if isinstance(job, _Sentence) and job.task and not job.task.done():
                job.task.cancel()

    async def _synth(self, job: _Sentence) -> None:
        try:
            async with self.sem:
                if self.cancelled.is_set():
                    return
                async for chunk in self.app.tts.stream(job.tts_text, self.cancelled):
                    job.chunks.put_nowait(chunk)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("tts failed for %.30r: %s", job.tts_text, exc)
        finally:
            job.chunks.put_nowait(None)

    async def _send_loop(self) -> None:
        s = self.session
        while True:
            job = await self.jobs.get()
            if job is None:
                return
            if self.cancelled.is_set():
                if isinstance(job, _Sentence) and job.task:
                    job.task.cancel()
                continue
            if isinstance(job, _Command):
                await s.send_json("ui.command", **job.payload)
                continue
            if not self.started_speaking:
                self.started_speaking = True
                await s.send_json("status", state="speaking")
            s.seq += 1
            await s.send_json("sentence", seq=s.seq, text=job.subtitle, emotion=job.emotion)
            if job.task is None:
                continue
            while True:
                chunk = await job.chunks.get()
                if chunk is None or self.cancelled.is_set():
                    break
                await s.send_bytes(chunk)


class GuideSession:
    def __init__(self, ws: WebSocket, app: "AppState"):
        self.ws = ws
        self.app = app
        self.mode = "exhibition"
        self.history: list[dict] = []
        self.current: str | None = None
        self.seq = 0
        self.turn_task: asyncio.Task | None = None
        self.cancel_event = asyncio.Event()
        self.speaker: Speaker | None = None
        self.audio_buf = bytearray()
        self.send_lock = asyncio.Lock()
        self.closed = False
        self.trusted = False  # set by the app: owner-only actions (signed-in owner, or this machine without login)
        self.user: dict | None = None  # signed-in account {name, display, role}, if any
        self.beat_running = False
        # every message carries the turn id; after an interrupt the client drops stale turns'
        # sentences/commands and the audio frames that follow them
        self.turn_id = 0

    # ── show progress lives on the app so a reconnect resumes the same beat ──
    @property
    def show(self) -> "Show | None":
        return self.app.get_show() if self.mode == "presentation" else None

    @property
    def beat_index(self) -> int:
        return self.app.show_progress["index"]

    @beat_index.setter
    def beat_index(self, value: int) -> None:
        self.app.show_progress["index"] = value

    def elapsed(self) -> float | None:
        started = self.app.show_progress.get("started_at")
        return None if started is None else time.monotonic() - started

    # ── transport ───────────────────────────────────────────────
    async def send_json(self, type_: str, **data) -> None:
        if self.closed:
            return
        try:
            async with self.send_lock:
                await self.ws.send_text(json.dumps({"type": type_, "turn": self.turn_id, **data}, ensure_ascii=False))
        except Exception:  # noqa: BLE001 — socket gone
            self.closed = True

    async def send_bytes(self, data: bytes) -> None:
        if self.closed:
            return
        try:
            async with self.send_lock:
                await self.ws.send_bytes(data)
        except Exception:  # noqa: BLE001
            self.closed = True

    async def handle_text(self, raw: str) -> None:
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            return
        t = msg.get("type")
        if t == "hello":
            await self._hello(msg)
        elif t == "greet":
            await self.start_turn(self._greet)
        elif t == "visit":
            ex_id = msg.get("exhibit_id")
            await self.start_turn(lambda: self._visit(ex_id))
        elif t == "text":
            text = str(msg.get("text") or "").strip()
            if text:
                await self.start_turn(lambda: self._input(text))
        elif t == "audio.end":
            wav = bytes(self.audio_buf)
            self.audio_buf.clear()
            if wav:
                await self.start_turn(lambda: self._voice(wav))
        elif t == "interrupt":
            await self.cancel_turn()
            await self.send_json("status", state="idle")
        elif t == "cue":
            await self._cue(msg)
        elif t == "demo.closed":
            await self.app.demos.close(msg.get("exhibit_id"))
        elif t in ("exhibit.add", "exhibit.reset", "exhibit.remove"):
            await self._owner_action(t, msg)
        elif t == "ping":
            await self.send_json("pong")

    async def handle_bytes(self, data: bytes) -> None:
        if len(self.audio_buf) + len(data) <= MAX_AUDIO_BYTES:
            self.audio_buf.extend(data)

    async def close(self) -> None:
        self.closed = True
        await self.cancel_turn()

    # ── turn lifecycle ──────────────────────────────────────────
    async def start_turn(self, factory: Callable[[], Awaitable[None]]) -> None:
        await self.cancel_turn()
        self.turn_id += 1
        self.cancel_event = asyncio.Event()
        self.turn_task = asyncio.create_task(self._guard(factory))

    async def _guard(self, factory: Callable[[], Awaitable[None]]) -> None:
        try:
            await factory()
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("turn failed")
            await self.send_json("error", code="turn", message="internal error")
            await self.send_json("status", state="idle")

    async def cancel_turn(self) -> None:
        self.cancel_event.set()
        if self.speaker is not None:
            self.speaker.abort()
            self.speaker = None
        task, self.turn_task = self.turn_task, None
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

    # ── UI helpers usable from tools ────────────────────────────
    def ui(self, payload: dict) -> None:
        """Queue a UI command in order with the speech of the current turn."""
        if self.speaker is not None:
            self.speaker.command(payload)
        else:
            asyncio.create_task(self.send_json("ui.command", **payload))

    def focus(self, ex_id: str | None) -> None:
        """Mid-turn focus (from a tool): ordered after the sentences already queued."""
        self.current = ex_id
        self.ui({"action": "focus", "exhibit_id": ex_id})

    async def focus_now(self, ex_id: str | None) -> None:
        """Focus before the guide speaks: the camera starts moving while the LLM thinks."""
        self.current = ex_id
        await self.send_json("ui.command", action="focus", exhibit_id=ex_id)

    # ── message handlers ────────────────────────────────────────
    async def _hello(self, msg: dict) -> None:
        mode = msg.get("mode")
        self.mode = mode if mode in ("exhibition", "presentation") else "exhibition"
        if self.mode == "presentation" and self.app.auth.enabled and not self.trusted:
            # the stage page is behind the login; a connection without it only gets the open gallery
            self.mode = "exhibition"
            await self.send_json("error", code="login", message="発表モードには作者アカウントでのログインが必要です")
        await self.send_json("ready", mode=self.mode, guide_name=self.app.settings.guide.get("name", ""),
                             user=self.user)
        await self.send_json("status", state="idle")
        if self.mode == "presentation":
            if msg.get("reset"):
                self.app.show_progress.update(index=0, started_at=None)
            await self.send_show_state()
        asyncio.create_task(self.app.warmup())

    async def _greet(self) -> None:
        user = self.user
        if user and user["role"] == "owner":
            await self._speak(prompts.GREET_OWNER, record_user="（作者さんがログインして入館した）")
        elif user:
            name = user["display"] or user["name"]
            await self._speak(prompts.GREET_USER.format(name=name), record_user=f"（{name}さんがログインして入館した）")
        else:
            await self._speak(prompts.GREET, record_user="（入館した）")

    async def _visit(self, ex_id: str | None) -> None:
        if ex_id == PROFILE_ID and self.app.profile.available:
            await self.focus_now(PROFILE_ID)
            await self._speak(prompts.VISIT_PROFILE, record_user="（入口のスタッフ紹介パネルの前に来た）")
            return
        exhibit = self.app.gallery.get(ex_id)
        await self.focus_now(exhibit.id if exhibit else None)
        if exhibit is None:
            await self._speak(prompts.ENTRANCE, record_user="（入口に戻った）")
        else:
            await self._speak(prompts.VISIT.format(title=exhibit.title),
                              record_user=f"（「{exhibit.title}」の前に来た）")

    async def _input(self, text: str) -> None:
        if self.mode == "presentation":
            await self._beat(presenter_text=text)
            return
        matched = self.app.gallery.match(text) or self._profile_named(text)
        if matched and matched != self.current:
            await self.focus_now(matched)
        await self._speak(text, record_user=text, tools={"nav", "code"})

    async def _voice(self, wav: bytes) -> None:
        await self.send_json("status", state="thinking")
        try:
            text = await self.app.asr.transcribe(wav)
        except Exception as exc:  # noqa: BLE001
            log.warning("ASR failed: %s", exc)
            text = ""
        if not text:
            await self.send_json("status", state="idle")
            return
        await self.send_json("transcript.user", text=text)
        await self._input(text)

    def _profile_named(self, text: str) -> str | None:
        """The author's panel, when the visitor names the director (館長 / the author's name)."""
        low = text.lower()
        profile = self.app.profile
        return PROFILE_ID if profile.available and any(a in low for a in profile.aliases()) else None

    # ── presentation ────────────────────────────────────────────
    async def send_show_state(self) -> None:
        show = self.show
        if show is not None:
            await self.send_json("show.state", **show.state(self.beat_index, self.beat_running))

    async def _cue(self, msg: dict) -> None:
        show = self.show
        if show is None:
            return
        action = msg.get("action")
        if action == "go":
            await self.start_turn(lambda: self._beat(None))
            return
        await self.cancel_turn()
        total = len(show.beats)
        if action == "next":
            self.beat_index = min(total, self.beat_index + 1)
        elif action == "prev":
            self.beat_index = max(0, self.beat_index - 1)
        elif action == "goto" and isinstance(msg.get("index"), int):
            self.beat_index = max(0, min(total, msg["index"]))
        self.beat_running = False
        await self.send_json("status", state="idle")
        await self.send_show_state()

    async def _beat(self, presenter_text: str | None) -> None:
        show = self.show
        beat = show.beat(self.beat_index) if show else None
        if beat is None:  # run sheet finished (or missing): just converse
            content = prompts.BEAT_PRESENTER.format(text=presenter_text, title="終演後", goal="短く自然に応じる") \
                if presenter_text else prompts.GREET
            await self._speak(content, record_user=presenter_text or "")
            return
        if self.app.show_progress.get("started_at") is None:
            self.app.show_progress["started_at"] = time.monotonic()
        self.beat_running = True
        await self.send_show_state()
        try:
            if beat.focus == PROFILE_ID and self.app.profile.available:
                if self.current != PROFILE_ID:
                    await self.focus_now(PROFILE_ID)
            elif beat.focus:
                target = None if beat.focus == "entrance" else self.app.gallery.get(beat.focus)
                target_id = target.id if target else None
                if (beat.focus == "entrance" or target is not None) and target_id != self.current:
                    await self.focus_now(target_id)
            elif beat.code and presenter_text:
                # a question about a named work: go to it, so the answer (and the code on screen) is about it
                named = self.app.gallery.match(presenter_text)
                if named and named != self.current:
                    await self.focus_now(named)
            if presenter_text:
                content = prompts.BEAT_PRESENTER.format(text=presenter_text, title=beat.title, goal=beat.goal)
                record = f"作者「{presenter_text}」"
            else:
                content = prompts.BEAT_GUIDE_LEAD.format(title=beat.title, goal=beat.goal)
                record = f"（場面「{beat.title}」）"

            async def open_demo(speaker: Speaker) -> None:
                exhibit = self.app.gallery.get(beat.demo)
                if exhibit is None or not exhibit.demo:
                    return
                try:
                    speaker.command(await self.app.demos.open(exhibit))
                except Exception as exc:  # noqa: BLE001
                    log.warning("beat demo %s failed: %s", beat.demo, exc)

            if beat.add_repo:
                completed = await self._live_add_flow(beat.add_repo, content, record)
            else:
                completed = await self._speak(content, record_user=record, tools={"code"} if beat.code else None,
                                              after=open_demo if beat.demo else None)
            if completed:
                self.beat_index = beat.index + 1
        finally:
            self.beat_running = False
            await self.send_show_state()

    # ── live add (owner only) ───────────────────────────────────
    async def _owner_action(self, kind: str, msg: dict) -> None:
        if not self.trusted:
            await self.send_json("error", code="forbidden", message="only the gallery owner's machine can change exhibits")
            return
        if kind == "exhibit.add":
            repo = str(msg.get("repo") or "").strip()
            if repo:
                await self.start_turn(lambda: self._live_add_flow(repo))
        elif kind == "exhibit.reset":
            await self.app.live.reset()
        elif kind == "exhibit.remove" and msg.get("id"):
            await self.app.live.remove(str(msg["id"]))

    async def _live_add_flow(self, repo_text: str, react: str | None = None, record: str | None = None) -> bool:
        """A repository becomes an exhibit while she talks: react → (card streams in on screen) → introduce it."""
        try:
            job = await self.app.live.start(repo_text)
        except LiveAddError as exc:
            log.warning("live add refused: %s", exc)
            await self.send_json("error", code="live_add", message=str(exc))
            if react is None:
                await self.send_json("status", state="idle")
                return False
            return await self._speak(react + f"\n（※新しい作品は追加できなかった: {exc}。慌てず一言で作者さんに返す）",
                                     record_user=record)
        await self.focus_now(job.id)  # the camera flies to the empty frame where it will appear
        if job.existing:
            title = (job.card or {}).get("title") or job.repo
            return await self._speak(prompts.LIVE_EXISTING.format(title=title), record_user=record or f"（{job.repo} を追加しようとした）")
        if not job.resumed:  # a resumed job already had its reaction: go straight to waiting / introducing
            if not await self._speak(react or prompts.LIVE_REACT.format(repo=job.repo),
                                     record_user=record or f"（作者さんが {job.repo} を展示に加えた）"):
                return False
        if job.running:
            await self.send_json("status", state="thinking")
        ready = await job.wait(self.app.live.timeout + 5)
        if self.cancel_event.is_set():
            return False
        if job.error == "cancelled":  # reset during a rehearsal: say nothing, do not advance the run sheet
            await self.send_json("status", state="idle")
            return False
        exhibit = self.app.gallery.get(job.id) if ready else None
        if exhibit is None:
            await self.focus_now(None)
            return await self._speak(prompts.LIVE_FAILED.format(reason=job.error or "時間切れ"),
                                     record_user="（新しい作品の追加に失敗した）")
        self.current = exhibit.id
        introduced = await self._speak(prompts.LIVE_INTRO.format(title=exhibit.title),
                                       record_user=f"（新しい作品「{exhibit.title}」の展示ができあがった）")
        job.introduced = job.introduced or introduced
        return introduced

    # ── the turn itself ─────────────────────────────────────────
    def _history_window(self) -> list[dict]:
        n = int(self.app.settings.speech.get("history_turns", 8) or 8) * 2
        return self.history[-n:]

    def _remember(self, user: str | None, assistant: str) -> None:
        if user:
            self.history.append({"role": "user", "content": user})
        if assistant:
            self.history.append({"role": "assistant", "content": assistant})
        self.history = self.history[-40:]

    async def _speak(self, user_content: str, *, record_user: str | None = None, tools: set[str] | None = None,
                     after: Callable[[Speaker], Awaitable[None]] | None = None) -> bool:
        """Run one LLM turn and voice it. Returns True when it completed without cancellation.

        tools: "nav" (focus / demos) and/or "code" (search / read the exhibit's source)."""
        app = self.app
        cancelled = self.cancel_event
        speaker = Speaker(self, cancelled)
        self.speaker = speaker
        splitter = SentenceSplitter(int(app.settings.speech.get("first_chunk_min_chars", 0) or 0))
        speakable = SpeakableFilter()
        raw_reply: list[str] = []
        await self.send_json("status", state="thinking")
        if not app.llm.available:
            await self.send_json("error", code="llm", message="LLM is not configured")
            await self.send_json("status", state="idle")
            return False
        specs = tool_specs(self, tools) if tools else None
        code = any(sp["function"]["name"] in CODE_TOOLS for sp in specs or [])
        messages: list[dict] = [{"role": "system", "content": prompts.build_system_prompt(app, self, code=code)}]
        messages += self._history_window()
        messages.append({"role": "user", "content": user_content})
        t0 = time.perf_counter()
        first_token = None
        filler_said = False
        try:
            for round_no in range(MAX_TOOL_ROUNDS + 1):
                final = round_no == MAX_TOOL_ROUNDS  # tools stay declared but she must answer now
                round_text: list[str] = []
                calls: list[dict] = []
                async for ev in app.llm.stream(messages, tools=specs, tool_choice="none" if final and specs else None):
                    if cancelled.is_set():
                        return False
                    if ev["type"] == "delta":
                        if first_token is None:
                            first_token = time.perf_counter() - t0
                        text = ev["text"]
                        round_text.append(text)
                        raw_reply.append(text)
                        await self.send_json("message.delta", text=text)
                        for sentence in splitter.feed(speakable.feed(text)):
                            speaker.say(sentence)
                    elif ev["type"] == "tool_calls":
                        calls = ev["calls"]
                for sentence in splitter.feed(speakable.flush()):
                    speaker.say(sentence)
                for sentence in splitter.flush():
                    speaker.say(sentence)
                if not calls or final:
                    break
                messages.append(assistant_tool_message("".join(round_text), calls))
                for call in calls:
                    log.info("tool %s %s", call["name"], call["arguments"][:120])
                    try:
                        result = await run_tool(self, call["name"], call["arguments"])
                    except Exception:  # noqa: BLE001 — a broken tool must not end her turn mid-sentence
                        log.exception("tool %s failed", call["name"])
                        result = "ツールの実行に失敗した。分かる範囲で短く答え、分からないことは正直に言う。"
                    messages.append({"role": "tool", "tool_call_id": call["id"] or f"call_{call['name']}",
                                     "content": result})
                if not filler_said and speaker.said == 0 and any(c["name"] in CODE_TOOLS for c in calls):
                    # she "looks at the code" out loud while the next round thinks
                    filler_said = True
                    filler = random.choice(prompts.CODE_FILLERS)
                    raw_reply.append(filler + " ")
                    await self.send_json("message.delta", text=filler + " ")
                    speaker.say(filler)
            if after is not None and not cancelled.is_set():
                await after(speaker)
            await speaker.finish()
            if cancelled.is_set():
                return False
            reply = "".join(raw_reply).strip()
            await self.send_json("message.end", text=for_subtitle(reply))
            await self.send_json("audio.end")
            self._remember(record_user, reply)
            log.info("turn done: first token %.2fs, total %.2fs, %d chars",
                     first_token or -1, time.perf_counter() - t0, len(reply))
            return True
        finally:
            if self.speaker is speaker:
                if not speaker.sender.done():
                    speaker.abort()
                self.speaker = None
            if not cancelled.is_set():
                await self.send_json("status", state="idle")
