// Presenter console (presenter.html): teleprompter + controls for the stage window,
// connected over BroadcastChannel('repogallery-show').
import './presenter.css'
import { fetchGallery, logout, requireLogin } from './api'
import { advanceAction, keyToCommand, SHOW_CHANNEL } from './presentation/controller'
import type { BeatInfo, GalleryPayload, ShowChannelMessage, ShowState, ShowSummary } from './types'
import { h } from './ui/dom'

type StateMsg = Extract<ShowChannelMessage, { kind: 'state' }>

const params = new URLSearchParams(location.search)
const mock = params.has('mock') && params.get('mock') !== '0'
const root = document.getElementById('presenter')!

void main()

async function main(): Promise<void> {
  // the console drives the stage: owner account only (when login is on)
  if (!mock && (await requireLogin(m => m.user?.role !== 'owner')).leaving) return
  let gallery: GalleryPayload | null = null
  try { gallery = await fetchGallery(mock) }
  catch (e) { console.warn('[presenter] gallery unavailable', e) }
  const summary: ShowSummary | null = gallery?.modes.presentation.show ?? null
  const micEnabled = (gallery?.modes.presentation.mic ?? 'ptt') !== 'off'
  const guideName = gallery?.guide.name ?? '琴葉'
  const exhibitTitle = (id: string | null) => (id === 'profile'
    ? `${gallery?.profile?.role ?? '館長'}のパネル`
    : id ? gallery?.exhibits.find(e => e.id === id)?.title ?? id : '入口')

  let channel: BroadcastChannel | null = null
  try { channel = new BroadcastChannel(SHOW_CHANNEL) }
  catch { /* unsupported */ }
  const send = (msg: ShowChannelMessage) => channel?.postMessage(msg)

  let last: StateMsg | null = null
  let lastSeen = 0

  // ── timer ──
  const KEY = 'repogallery.presenter.start'
  let startAt: number | null = readStart()
  function readStart(): number | null {
    try { const v = sessionStorage.getItem(KEY); return v ? Number(v) : null }
    catch { return null }
  }
  function writeStart(v: number | null): void {
    try { if (v === null) sessionStorage.removeItem(KEY); else sessionStorage.setItem(KEY, String(v)) }
    catch { /* storage blocked */ }
  }
  const startTimer = () => { if (startAt === null) { startAt = Date.now(); writeStart(startAt) } }
  const resetTimer = () => { startAt = null; writeStart(null); renderTimer() }

  // ── DOM ──
  const el = {
    title: h('div', { class: 'p-show', text: summary?.title ?? '発表' }),
    link: h('div', { class: 'p-link' }),
    clock: h('div', { class: 'p-clock', text: '00:00' }),
    clockOf: h('span', { class: 'p-clock-of', text: summary ? ` / ${pad(summary.duration_min)}:00` : '' }),
    clockBar: h('div', { class: 'p-clock-fill' }),
    beatNo: h('div', { class: 'p-beat-no' }),
    beatTitle: h('h1', { class: 'p-beat-title' }),
    lead: h('span', { class: 'p-lead' }),
    focus: h('span', { class: 'p-tag' }),
    demo: h('span', { class: 'p-tag p-tag-demo' }),
    add: h('span', { class: 'p-tag p-tag-add' }),
    code: h('span', { class: 'p-tag p-tag-code', text: '</> コードを読める' }),
    live: h('div', { class: 'p-live' }),
    you: h('div', { class: 'p-you' }),
    goal: h('div', { class: 'p-goal' }),
    next: h('div', { class: 'p-next' }),
    status: h('span', { class: 'p-chip' }),
    rec: h('span', { class: 'p-chip p-rec' }),
    subtitle: h('div', { class: 'p-subtitle' }),
    list: h('ol', { class: 'p-list' }),
    advance: h('button', { class: 'p-btn p-btn-main' }, '進む'),
    prev: h('button', { class: 'p-btn' }, '◀ 戻る'),
    stop: h('button', { class: 'p-btn p-btn-stop' }, '■ 止める'),
  }
  el.advance.addEventListener('click', () => command('advance'))
  el.prev.addEventListener('click', () => command('prev'))
  el.stop.addEventListener('click', () => command('interrupt'))

  // Fallbacks when the mic or ASR fails on stage: type the line, or let the guide run the beat alone.
  const sayInput = h('input', { class: 'p-say-input', type: 'text', placeholder: 'マイク不調時：台詞を打って Enter で送る' }) as HTMLInputElement
  const sayLine = () => {
    const text = sayInput.value.trim()
    if (!text) return
    startTimer()
    send({ kind: 'cmd', cmd: 'say', text })
    sayInput.value = ''
  }
  sayInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); sayLine() } })
  const goAlone = h('button', { class: 'p-btn p-btn-ghost', title: 'あなたの台詞なしで、この Beat を琴葉に話させる',
    onclick: () => { startTimer(); send({ kind: 'cmd', cmd: 'go' }) } }, '琴葉だけで進める')
  const fallback = h('div', { class: 'p-fallback' }, sayInput, h('button', { class: 'p-btn', onclick: sayLine }, '送信'), goAlone)

  // Live add outside the run sheet (e.g. a repo someone names on the spot) + rehearsal reset.
  const repoInput = h('input', { class: 'p-say-input p-repo-input', type: 'text', placeholder: '展示を追加：owner/name か GitHub の URL', spellcheck: 'false' }) as HTMLInputElement
  const addRepo = () => {
    const repo = repoInput.value.trim()
    if (!repo) return
    send({ kind: 'cmd', cmd: 'add', text: repo })
    repoInput.value = ''
  }
  repoInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addRepo() } })
  const resetAdded = h('button', { class: 'p-btn p-btn-ghost', title: '本番前に：その場で追加した展示をすべて消す（gallery.yaml の展示は消えません）',
    onclick: () => { if (window.confirm('その場で追加した展示をすべて消しますか？')) send({ kind: 'cmd', cmd: 'reset-added' }) } }, '↺ 追加をリセット')
  const liveRow = gallery?.live_add?.enabled
    ? h('div', { class: 'p-fallback p-liverow' }, repoInput, h('button', { class: 'p-btn', onclick: addRepo }, '＋ 追加'), resetAdded)
    : null
  const timerReset = h('button', { class: 'p-mini', title: 'タイマーをリセット', onclick: resetTimer }, '↺')
  const timerStart = h('button', { class: 'p-mini', title: 'タイマー開始', onclick: () => { startTimer(); renderTimer() } }, '▶')
  const logoutBtn = gallery?.auth?.enabled ? h('button', { class: 'p-mini p-logout', title: 'ログアウト', onclick: () => void logout() }, 'ログアウト') : null

  root.append(
    h('header', { class: 'p-head' },
      h('div', {}, el.title, el.link, logoutBtn),
      h('div', { class: 'p-timer' }, h('div', {}, el.clock, el.clockOf, timerStart, timerReset), h('div', { class: 'p-clock-bar' }, el.clockBar)),
    ),
    h('main', { class: 'p-main' },
      h('section', { class: 'p-now' },
        h('div', { class: 'p-now-top' }, el.beatNo, el.lead, el.focus, el.demo, el.add, el.code),
        el.beatTitle,
        h('div', { class: 'p-label', text: 'あなた:' }), el.you,
        h('div', { class: 'p-label', text: `${guideName}の狙い:` }), el.goal,
        h('div', { class: 'p-label', text: '次:' }), el.next,
      ),
      h('aside', { class: 'p-side' },
        h('div', { class: 'p-state' }, el.status, el.rec),
        el.live,
        h('div', { class: 'p-label', text: '最新の字幕' }), el.subtitle,
        h('div', { class: 'p-label', text: '構成' }), el.list,
      ),
    ),
    h('footer', { class: 'p-controls' }, el.prev, el.advance, el.stop,
      h('div', { class: 'p-keys', text: '→ / PageDown / Space: 進む　← / PageUp: 戻る　Esc / . / b: 止める' })),
    fallback,
    ...(liveRow ? [liveRow] : []),
  )

  function command(cmd: 'advance' | 'prev' | 'interrupt' | 'goto', index?: number): void {
    if (cmd === 'advance') startTimer()
    send(index === undefined ? { kind: 'cmd', cmd } : { kind: 'cmd', cmd, index })
  }

  window.addEventListener('keydown', (e) => {
    if (e.repeat) return
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
    const cmd = keyToCommand(e)
    if (!cmd) return
    e.preventDefault()
    command(cmd)
  })

  // ── render ──
  function beats(): BeatInfo[] {
    return summary?.beats ?? []
  }

  let listKey = ''
  function render(): void {
    const s = last
    const show: ShowState | null = s?.show ?? null
    const alive = !!s && Date.now() - lastSeen < 4000
    el.link.textContent = !s ? 'ステージ画面を待っています…（同じブラウザでメイン画面を ?mode=presentation で開いてください）'
      : !s.connected ? 'ステージ：サーバー未接続' : alive ? 'ステージ接続中' : 'ステージ応答なし'
    el.link.className = `p-link ${s && s.connected ? 'ok' : 'warn'}`

    const beat = show?.beat ?? null
    const total = show?.total ?? beats().length
    const index = show?.index ?? 0
    el.beatNo.textContent = show ? (index >= total ? '終了' : `Beat ${index + 1} / ${total}`) : '—'
    el.beatTitle.textContent = beat?.title ?? (show && index >= total ? 'おつかれさまでした' : '—')
    el.lead.textContent = beat ? (beat.lead === 'presenter' ? 'あなたから' : `${guideName}から`) : ''
    el.lead.className = `p-lead ${beat?.lead ?? ''}`
    el.focus.textContent = beat ? `📍 ${exhibitTitle(beat.focus)}` : ''
    el.demo.textContent = beat?.demo ? `▶ デモ: ${exhibitTitle(beat.demo)}` : ''
    el.demo.style.display = beat?.demo ? '' : 'none'
    el.add.textContent = beat?.add_repo ? `＋ その場で追加: ${beat.add_repo}` : ''
    el.add.style.display = beat?.add_repo ? '' : 'none'
    el.code.style.display = beat?.code ? '' : 'none'
    const lv = s?.live ?? null
    el.live.textContent = lv ? `${lv.state === 'failed' ? '✕' : lv.state === 'done' ? '✓' : '＋'} ${lv.repo}：${lv.label}` : ''
    el.live.className = `p-live ${lv ? `on ${lv.state}` : ''}`
    el.you.textContent = beat ? (beat.presenter || (beat.lead === 'guide' ? `（${guideName}が話します。聞いてリアクション）` : '（自由に）')) : ''
    el.goal.textContent = beat?.goal ?? ''
    const nx = show?.next ?? null
    el.next.textContent = nx ? `${nx.title}${nx.presenter ? ` — ${nx.presenter}` : ''}` : '（最後）'

    const st = s?.status ?? 'idle'
    el.status.textContent = { idle: `${guideName}: 待機中`, thinking: `${guideName}: 考え中…`, speaking: `${guideName}: お話し中` }[st]
    el.status.className = `p-chip st-${st}`
    el.rec.textContent = s?.recording ? '● 録音中' : 'マイク待機'
    el.rec.classList.toggle('on', !!s?.recording)
    el.subtitle.textContent = s?.subtitle || '—'

    const act = advanceAction(show, !!s?.recording, s?.mic ?? micEnabled)
    el.advance.textContent = {
      'stop-and-send': `送信して${guideName}へ ▶`,
      'record': '🎤 話し始める',
      'go': `${guideName}に振る ▶`,
      'none': show?.running ? '進行中…' : '進む ▶',
    }[act]
    el.advance.className = `p-btn p-btn-main act-${act}`

    // rebuild the list only when it changes, so a click is never lost to a re-render
    const key = `${index}|${show?.running ? 1 : 0}|${beats().length}`
    if (key !== listKey) {
      listKey = key
      renderList(index, show)
    }
    if (show?.running || index > 0) startTimer()
  }

  function renderList(index: number, show: ShowState | null): void {
    el.list.replaceChildren(...beats().map((b) => {
      const cls = b.index < index ? 'done' : b.index === index ? (show?.running ? 'current running' : 'current') : ''
      return h('li', { class: cls, title: 'クリックでこの Beat に移動', onclick: () => command('goto', b.index) },
        h('span', { class: 'p-li-title', text: b.title }),
        b.add_repo ? h('span', { class: 'p-li-mark', title: `その場で追加: ${b.add_repo}`, text: '＋' }) : null,
        b.code ? h('span', { class: 'p-li-mark', title: 'コードを読める', text: '</>' }) : null,
        h('span', { class: 'p-li-lead', text: b.lead === 'presenter' ? 'あなた' : guideName }),
      )
    }))
  }

  function renderTimer(): void {
    const sec = startAt === null ? 0 : Math.floor((Date.now() - startAt) / 1000)
    el.clock.textContent = `${pad(Math.floor(sec / 60))}:${pad(sec % 60)}`
    const limit = (summary?.duration_min ?? 5) * 60
    const r = sec / limit
    el.clockBar.style.transform = `scaleX(${Math.min(1, r)})`
    el.clock.className = `p-clock ${r >= 1 ? 'over' : r >= 0.8 ? 'warn' : ''}`
    el.clockBar.className = `p-clock-fill ${r >= 1 ? 'over' : r >= 0.8 ? 'warn' : ''}`
  }

  if (channel) {
    channel.onmessage = (ev) => {
      const msg = ev.data as ShowChannelMessage
      if (msg?.kind !== 'state') return
      last = msg
      lastSeen = Date.now()
      render()
    }
  }
  send({ kind: 'hello' })
  let ticks = 0
  window.setInterval(() => {
    renderTimer()
    // heartbeat: the stage answers every hello with its state
    if (++ticks % 4 === 0) send({ kind: 'hello' })
    if (ticks % 4 === 2) render()
  }, 500)
  render()
  renderTimer()
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}
