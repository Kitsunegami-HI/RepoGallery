// Stage window: hall scene + guide + UI + WebSocket session (?mode=exhibition|presentation, ?mock=1).
import './styles.css'
import { fetchGallery, logout, requireLogin } from './api'
import { loadAvatar } from './avatar/avatar'
import { createAudioEngine } from './audio/engine'
import { createRecorder } from './audio/recorder'
import type { AudioEngine, AvatarHandle, EmotionName, Recorder } from './contracts'
import { LiveExhibits } from './live'
import { createMockServer } from './net/mock'
import { mockVisitors, type PresenceHandlers, PresenceLink, type PresenceSource } from './net/presence'
import { Session } from './net/session'
import { PresentationController } from './presentation/controller'
import { Stage } from './scene/stage'
import type { GalleryPayload, GuideStatus, Me, Mode } from './types'
import { Danmaku } from './ui/danmaku'
import { h } from './ui/dom'
import { Overlay, type StatusView } from './ui/overlay'

const EMOTIONS: EmotionName[] = ['happy', 'angry', 'sad', 'relaxed', 'surprised', 'neutral']

const params = new URLSearchParams(location.search)
const requested = params.get('mode')
// ?mode= decides; without it the account does (boot): the admin presents, everyone else visits
let mode: Mode = requested === 'presentation' ? 'presentation' : 'exhibition'
const mock = params.has('mock') && params.get('mock') !== '0'

void boot()

async function boot(): Promise<void> {
  const app = document.getElementById('app')!
  // login (gallery.yaml auth): with protect: site the gallery needs an account; the stage needs the admin
  let me: Me | null = null
  let notice: string | null = null
  if (!mock) {
    const gate = await requireLogin(m => !m.user && (m.auth.protect === 'site' || requested === 'presentation'))
    if (gate.leaving) return
    me = gate.me
    if (me?.auth.enabled) {
      const admin = me.user?.role === 'owner'
      if (requested === null && admin) mode = 'presentation' // the presenter lands on the stage
      if (mode === 'presentation' && !admin) { // a visitor's account: the exhibition instead
        mode = 'exhibition'
        notice = '発表モードは発表者（admin）のアカウント専用です。展示モードで開きました。'
      }
      if (mode !== (requested === 'presentation' ? 'presentation' : 'exhibition')) {
        const url = new URL(location.href) // the address says what is shown (a reload stays here)
        if (mode === 'presentation') url.searchParams.set('mode', 'presentation')
        else url.searchParams.delete('mode')
        history.replaceState(null, '', url)
      }
    }
  }
  let gallery: GalleryPayload
  try {
    gallery = await fetchGallery(mock)
  }
  catch (e) {
    console.error(e)
    showFatal(app, 'ギャラリー情報を取得できませんでした', 'バックエンドが起動しているか確認してください。（UI だけ試すなら ?mock=1）')
    return
  }
  document.title = mode === 'presentation' ? `${gallery.site.title} — 発表` : gallery.site.title
  run(app, gallery, me, notice)
}

function run(app: HTMLElement, gallery: GalleryPayload, me: Me | null, notice: string | null = null): void {
  const allowed = gallery.guide.expressions.filter((x): x is EmotionName => (EMOTIONS as string[]).includes(x))
  const asEmotion = (name: string | null): EmotionName | null =>
    name && (allowed as string[]).includes(name) ? name as EmotionName : null
  const cardOf = (id: string | null) => gallery.exhibits.find(e => e.id === id) ?? null

  let engine: AudioEngine | null = null
  let avatar: AvatarHandle | null = null
  let entered = false
  let greeted = false
  let connected = false
  let dropped = false
  let serverStatus: GuideStatus = 'idle'
  let statusView: StatusView | null = null

  // other visitors (gallery.yaml presence): the exhibition shows itself in the hall; the stage only watches
  let presence: PresenceSource | null = null
  const commentsHere = !!gallery.presence?.enabled && !!gallery.danmaku?.enabled
    && (mode === 'exhibition' || (!!gallery.danmaku.on_stage && !!gallery.presence.on_stage))

  const micMode = mode === 'presentation' ? gallery.modes.presentation.mic : gallery.modes.exhibition.mic
  let recorder: Recorder | null = null
  if (micMode !== 'off') {
    try { recorder = createRecorder() }
    catch (e) { console.warn('[main] recorder unavailable', e) }
  }

  // ── scene + UI ──
  const stage = new Stage(app, gallery, {
    interactive: mode === 'exhibition',
    onExhibitClick: id => visit(id),
    onFocus: (id) => {
      if (entered && mode === 'exhibition') presence?.setStation(id)
      overlay.hideCode()
      if (id === 'profile' && gallery.profile) overlay.showProfile(gallery.profile)
      else overlay.showInfo(cardOf(id))
      overlay.setActiveNav(id)
    },
  })
  if (mode === 'presentation') stage.rig.driftScale = 0.5
  const visitorsHere = () => stage.ghosts.count + (entered && mode === 'exhibition' && presence ? 1 : 0)
  // dev-only debug handle (inspect from the console: __rg.stage, __rg.avatar)
  if (import.meta.env.DEV)
    (window as unknown as { __rg: unknown }).__rg = { stage, get avatar() { return avatar } }

  const overlay = new Overlay(app, gallery, mode, {
    onEnter: enter,
    onNavigate: (id) => {
      if (id === null) {
        if (busy()) interrupt()
        stage.focus(null)
      }
      else {
        visit(id)
      }
    },
    onAsk: (text) => {
      if (busy()) interrupt()
      overlay.addUserLine(text)
      session.text(text)
    },
    onDemoRequest: card => session.text(`${card.title}のデモを見せて`),
    onDemoClosed: id => session.demoClosed(id),
    onPttStart: () => void pttStart(),
    onPttEnd: () => void pttEnd(),
    onLogout: () => void logout(),
    onComment: commentsHere && mode === 'exhibition' ? text => sendComment(text) : undefined,
  }, {
    // the exhibition opens with an invitation addressed to the signed-in visitor
    invitation: mode === 'exhibition' && gallery.modes.exhibition.invitation !== false
      ? { guest: me?.user ? (me.user.display || me.user.name) : null }
      : null,
  })
  // comments drifting across (danmaku): visitors send and see them; the stage shows them when on_stage
  const danmaku = commentsHere ? new Danmaku(overlay.root) : null
  // who is signed in (exhibition topbar; the projected stage stays clean)
  if (mode === 'exhibition' && me?.auth.enabled) overlay.setUser(me.user, me.auth.protect)
  if (notice) overlay.toast(notice)

  // ── session ──
  const session = new Session({
    mode,
    lang: gallery.site.language,
    mock: mock ? createMockServer(gallery) : undefined,
    handlers: {
      onConnection: (v) => {
        connected = v
        controller?.setConnected(v)
        if (!v && entered) {
          overlay.toast('サーバーに再接続しています…')
          dropped = true
        }
        else if (v && dropped) {
          dropped = false
          // exhibit.* broadcasts sent while we were away are lost: catch up with the server's list
          fetchGallery(mock).then(fresh => live.resync(fresh)).catch(e => console.warn('[resync]', e))
        }
      },
      onReady: (name) => {
        overlay.setGuideName(name || gallery.guide.name)
        if (mode === 'exhibition' && gallery.modes.exhibition.greet_on_enter && !greeted) {
          greeted = true
          session.greet()
        }
      },
      onStatus: (s) => {
        serverStatus = s
        if (s === 'thinking') overlay.hideCode() // a new question: put the last snippet away
      },
      onTranscriptUser: (text) => {
        overlay.showSubtitle(text, 'user')
        overlay.addUserLine(text)
      },
      onDelta: text => overlay.guideDelta(text),
      onMessageEnd: text => overlay.guideEnd(text),
      onSentence: (text, emotion) => {
        overlay.showSubtitle(text)
        controller?.setSubtitle(overlay.subtitle)
        const em = asEmotion(emotion)
        if (em) avatar?.setEmotion(em)
      },
      onUiCommand: (cmd) => {
        switch (cmd.action) {
          case 'focus': stage.focus(cmd.exhibit_id); break
          case 'demo.open': overlay.openDemo(cmd); break
          case 'demo.close': overlay.closeDemo(false); break
          case 'emotion': avatar?.setEmotion(asEmotion(cmd.name)); break
          case 'code.show': overlay.showCode(cmd); break
          case 'code.search': overlay.showCodeSearch(cmd); break
        }
      },
      onAudioEnd: () => {
        overlay.fadeSubtitle(1500)
        avatar?.setEmotion('neutral')
        window.setTimeout(() => controller?.setSubtitle(overlay.subtitle), 1600)
      },
      onShowState: (state) => {
        // a new beat starts: put away the previous beat's demo
        if (state.running && overlay.openDemoId) overlay.closeDemo(true)
        controller?.setShow(state)
      },
      onConnectFailed: () => void recheckLogin(),
      onError: (code, message) => {
        console.warn('[server]', code, message)
        if (code === 'login') void recheckLogin()
        else if (mode === 'exhibition' || code === 'live_add') overlay.toast(`エラー: ${message}`)
      },
      onExhibitPending: (id, repo, title) => live.pending(id, repo, title),
      onExhibitProgress: (id, p) => live.progress(id, p),
      onExhibitAdded: card => live.added(card),
      onExhibitFailed: (id, message) => live.failed(id, message),
      onExhibitRemoved: id => live.removed(id),
    },
  })
  const live = new LiveExhibits(gallery, stage, overlay, s => controller?.setLive(s))

  const pres = gallery.presence
  if (pres?.enabled && (mode === 'exhibition' || pres.on_stage)) {
    const count = () => overlay.setVisitors(visitorsHere())
    const handlers: PresenceHandlers = {
      onReset: (peers) => { stage.ghosts.reset(peers); count() },
      onJoin: (p) => { stage.ghosts.join(p); count() },
      onMove: (id, at) => stage.ghosts.move(id, at),
      onBusy: (id, on) => stage.ghosts.busy(id, on),
      onLeave: (id) => { stage.ghosts.leave(id); count() },
      onSay: (c) => {
        if (!entered) return // still at the invitation: nothing drifts over it
        danmaku?.push({ text: c.text, host: c.host })
        stage.ghosts.flash(c.id)
      },
    }
    presence = mock
      ? mockVisitors(handlers, () => [null, ...stage.layout.slots.map(s => s.id).filter(id => !id.startsWith('__')), ...(gallery.profile ? ['profile'] : [])])
      : new PresenceLink(handlers)
  }

  const controller = mode === 'presentation'
    ? new PresentationController({
        session,
        recorder,
        micEnabled: micMode !== 'off',
        relay: !mock, // a console on another device (phone) reaches this window through the server
        broadcast: params.get('link') !== 'relay',
        onRecording: on => overlay.setRecording(on),
        onInterrupt: () => resetVoiceUi(),
        onNotice: msg => overlay.toast(msg),
        danmaku,
      })
    : null

  // ── helpers ──
  function sendComment(raw: string): boolean {
    const text = raw.replace(/\s+/g, ' ').trim().slice(0, gallery.danmaku?.max_chars ?? 40)
    if (!entered || !text || !presence?.say(text)) return false
    danmaku?.push({ text, mine: true })
    return true
  }

  function busy(): boolean {
    return !!engine?.speaking || serverStatus !== 'idle'
  }

  // The login can end while the page stays open (password changed, 12 h passed): the server then
  // refuses the reconnect. Ask /api/me (at most every 5 s) and go to the login page if needed.
  let lastLoginCheck = 0
  async function recheckLogin(): Promise<void> {
    if (mock || !me?.auth.enabled || Date.now() - lastLoginCheck < 5000) return
    lastLoginCheck = Date.now()
    await requireLogin(m => mode === 'presentation' ? m.user?.role !== 'owner' : m.auth.protect === 'site' && !m.user)
  }

  function resetVoiceUi(): void {
    overlay.clearSubtitle()
    controller?.setSubtitle('')
    avatar?.setEmotion('neutral')
  }

  function interrupt(): void {
    session.interrupt()
    resetVoiceUi()
  }

  function visit(id: string): void {
    if (!entered) return
    if (busy()) interrupt()
    stage.focus(id) // optimistic; the server's focus for the same id is a no-op
    session.visit(id)
  }

  // The mic button (and Space): hold = talk while held, release sends. A tap (released within
  // HOLD_MS, or before the mic even opened) = keep listening and send once she hears you finish;
  // a second tap sends at once.
  const HOLD_MS = 350
  let listen: 'off' | 'opening' | 'hold' | 'auto' = 'off'
  let pressing = false
  let pressAt = 0

  async function pttStart(): Promise<void> {
    if (!recorder || !entered) return
    if (listen === 'auto') { // second tap: that's all
      void finishListening('tap')
      return
    }
    if (listen !== 'off') return
    listen = 'opening'
    pressing = true
    pressAt = performance.now()
    if (busy()) interrupt()
    try {
      await recorder.start()
    }
    catch (e) {
      console.warn('[ptt]', e)
      listen = 'off'
      overlay.toast('マイクを使えませんでした（ブラウザの許可を確認してください）')
      return
    }
    if (listen !== 'opening') return
    if (pressing) {
      listen = 'hold'
      overlay.setRecording(true)
    }
    else {
      listenUntilDone() // tapped and let go while the mic was opening (e.g. the permission prompt)
    }
  }

  function pttEnd(): void {
    if (!pressing) return
    pressing = false
    if (listen === 'hold') {
      if (performance.now() - pressAt < HOLD_MS) listenUntilDone()
      else void finishListening('release')
    }
    // 'opening': decided when the mic is open
  }

  function listenUntilDone(): void {
    if (!recorder) return
    listen = 'auto'
    overlay.setRecording(true, true)
    if (recorder.autoStop) recorder.autoStop(reason => { if (listen === 'auto') void finishListening(reason) })
  }

  async function finishListening(reason: 'release' | 'tap' | 'end' | 'no-speech'): Promise<void> {
    listen = 'off'
    overlay.setRecording(false)
    if (!recorder?.recording) return
    const wav = await recorder.stop()
    if (wav) session.sendAudio(wav)
    else if (reason === 'no-speech') overlay.toast('聞き取れませんでした。もう一度マイクをタップして話してね', 2800)
    else overlay.toast('短すぎたみたい…もう少し長めに話してね', 2400)
  }

  async function enter(): Promise<void> {
    // Must run inside the click: creates/resumes the AudioContext.
    try {
      engine = await createAudioEngine()
      session.attachEngine(engine)
      if (avatar) void avatar.attachLipSync(engine.ctx, engine.tap).catch(e => console.warn('[lipsync]', e))
    }
    catch (e) {
      console.warn('[audio] engine failed', e)
      overlay.toast('音声を初期化できませんでした（字幕のみで続行します）')
    }
    if (mode === 'presentation') recorder?.prepare().catch(e => console.warn('[mic] prepare', e))
    entered = true
    session.connect()
    stage.enter() // → onFocus(null): this visitor appears at the entrance
    overlay.setVisitors(visitorsHere())
    controller?.enable()
  }

  // ── avatar ──
  loadAvatar({
    vrmUrl: gallery.guide.vrm_url,
    idleAnimationUrl: gallery.guide.idle_animation_url,
    allowedExpressions: allowed,
    onProgress: r => overlay.setProgress(r),
  }).then((a) => {
    avatar = a
    stage.setAvatar(a)
    if (engine) void a.attachLipSync(engine.ctx, engine.tap).catch(e => console.warn('[lipsync]', e))
    overlay.splashReady()
  }).catch((e) => {
    console.error('[avatar]', e)
    overlay.splashReady('案内人のモデルを読み込めませんでした（音声と字幕で続行できます）')
  })

  // ── frame loop ──
  let last = performance.now()
  stage.renderer.setAnimationLoop(() => {
    const now = performance.now()
    const dt = Math.min(0.1, (now - last) / 1000)
    last = now
    stage.update(dt) // camera rig, exhibits, fx, avatar.update(dt, camera)
    engine?.tick()

    const view: StatusView = !connected ? 'disconnected' : engine?.speaking ? 'speaking' : serverStatus !== 'idle' ? 'thinking' : 'idle'
    if (view !== statusView) {
      statusView = view
      overlay.setStatus(view)
      controller?.setStatus(view === 'disconnected' ? 'idle' : view)
    }
    if (recorder?.recording) overlay.setLevel(recorder.level())
    if (entered) presence?.setBusy(view === 'speaking' || view === 'thinking' || !!recorder?.recording)

    stage.render()
  })
}

function showFatal(app: HTMLElement, title: string, detail: string): void {
  app.appendChild(h('div', { class: 'fatal' },
    h('div', { class: 'fatal-card' },
      h('h1', { text: title }),
      h('p', { text: detail }),
      h('button', { class: 'enter-btn', onclick: () => location.reload() }, '再読み込み'),
    ),
  ))
}
