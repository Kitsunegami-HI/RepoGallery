"""System prompt assembly.

Order matters for latency: the stable prefix (persona, voice rules, mode rules,
exhibit list, run sheet) stays byte-identical across turns so providers with
prefix caching (DeepSeek, Gemini) reuse it; the per-turn parts come last.
Prompt files are re-read every turn, so they can be edited live during rehearsal.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from .profile import PROFILE_ID

if TYPE_CHECKING:
    from .app import AppState
    from .session import GuideSession

GREET = "（来場者が美術館の入口に来た。短く挨拶して、気になる作品を選んでもらうよう誘って。）"
# after a login: she knows who came in (the display name is the account's, chosen by the owner)
GREET_OWNER = "（作者さん本人がログインして美術館に入ってきた。「おかえりなさい」と短く迎えて、どの作品から見るか軽く聞いて。）"
GREET_USER = "（{name}さんがログインして美術館に入ってきた。名前を呼んで短く歓迎して、気になる作品を選んでもらうよう誘って。）"
ENTRANCE = "（来場者が入口のホールに戻ってきた。ひとこと声をかけて、次の作品を選んでもらって。）"
VISIT = "（来場者が「{title}」の前に来た。この作品を紹介して。いちばんの見どころを中心に、20〜30秒で。）"
VISIT_PROFILE = "（来場者が入口の「スタッフ紹介」パネルの前に来た。館長である作者さんを、プロフィールに書かれた事実だけで20〜30秒で紹介して。最後に、自分はこの美術館の案内係だと一言添えて。）"
BEAT_GUIDE_LEAD = "（場面「{title}」。あなたから話し始める番。狙い: {goal}）"
BEAT_PRESENTER = "作者「{text}」\n（場面「{title}」。狙い: {goal}）"

# live add: a repository becomes an exhibit while everyone watches
LIVE_REACT = "（作者さんがいま、新しいリポジトリ「{repo}」を展示に加えた。今からあなたがREADMEを読んで展示を作るところ。驚きや意気込みを一言で。中身はまだ知らないので内容には触れない。）"
LIVE_INTRO = "（たったいま目の前で、新しい作品「{title}」の展示ができあがった。できたてであることに軽く触れつつ、いちばんの見どころを中心に15〜25秒で紹介して。）"
LIVE_EXISTING = "（作者さんが「{title}」を加えようとしたけれど、この作品はもう展示されていた。そのことに軽く触れて、短く紹介して。）"
LIVE_FAILED = "（新しい作品の展示づくりがうまくいかなかった（原因: {reason}）。慌てずに短く謝って、作者さんに話を戻して。）"

# spoken while the first code lookup runs (masks the extra LLM round)
CODE_FILLERS = [
    "[thinking] ちょっと、コードを覗いてみますね。",
    "[curious] えっと……ソースを見てみます。",
    "[thinking] 待ってて、いま読んでます……。",
]


def _current_exhibit_text(app: "AppState", session: "GuideSession", code: bool) -> str:
    if session.current == PROFILE_ID:
        return "入口の「スタッフ紹介」パネルの前（館長＝作者さんの紹介。中身は上の「館長のプロフィール」）"
    exhibit = app.gallery.get(session.current)
    if exhibit is not None:
        text = exhibit.detail_text()
        source = app.code.get(exhibit) if code else None
        if source is not None:
            text += "\nソースコード（search_code / read_code で読める）:\n" + source.overview_text()
        return text
    job = app.live.job
    if session.current and job is not None and job.id == session.current and not job.done.is_set():
        return f"追加中の新しい作品（{job.repo}）。いまREADMEを読んで展示カードを作っているところで、中身はまだ分からない。"
    return "なし（入口のホールにいる）"


def build_system_prompt(app: "AppState", session: "GuideSession", *, code: bool = False) -> str:
    """`code`: this turn may use the code tools — include the current exhibit's source map."""
    s = app.settings
    parts = [
        s.read_text(s.guide.get("persona_file")),
        s.read_text(s.guide.get("voice_rules_file")),
        s.read_text(s.mode(session.mode).get("prompt_file")),
        "# 展示一覧\n" + app.gallery.overview_text(),
    ]
    if app.profile.available:
        parts.append("# 館長（作者さん）のプロフィール\n" + app.profile.detail_text())
    show = session.show if session.mode == "presentation" else None
    if show is not None:
        parts.append("# 発表の進行表\n" + show.run_sheet_text())
    parts.append("# いま案内している展示\n" + _current_exhibit_text(app, session, code))
    if show is not None:
        parts.append("# 現在の進行\n" + show.current_text(session.beat_index, session.elapsed()))
    return "\n\n".join(p.strip() for p in parts if p and p.strip())
