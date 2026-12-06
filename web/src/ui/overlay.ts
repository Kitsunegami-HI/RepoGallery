// HTML overlay: splash, status, subtitles, info card, navigator, chat + push-to-talk,
// demo monitor, code panel, listening indicator and toasts.
import type { CodeSearch, CodeShow, ExhibitCard, GalleryPayload, Mode, ProfileInfo, UiCommand, UserInfo } from '../types'
import { CodePanel } from './code'
import { formatStars, h, stripTags } from './dom'
import { Invitation } from './invitation'

export type StatusView = 'idle' | 'thinking' | 'speaking' | 'disconnected'

export interface OverlayCallbacks {
  onEnter(): Promise<void> | void
  onNavigate(id: string | null): void
  onAsk(text: string): void
  onDemoRequest(card: ExhibitCard): void
  onDemoClosed(exhibitId: string): void
  onPttStart(): void
  onPttEnd(): void
  onLogout(): void
  /** Send a comment (danmaku) to everyone; false when it cannot go now. Omitted = no comment tab. */
  onComment?(text: string): boolean
}

type DemoOpen = Extract<UiCommand, { action: 'demo.open' }>

export interface OverlayOptions {
  /** Exhibition entry: an invitation addressed to this visitor (null = no name) instead of the plain splash. */
  invitation?: { guest: string | null } | null
}

const STATUS_LABEL: Record<StatusView, string> = {
  idle: '待機中',
  thinking: '考え中…',
  speaking: 'お話し中',
  disconnected: '接続待ち',
}

export class Overlay {
  readonly root: HTMLElement
  private readonly g: GalleryPayload
  private readonly mode: Mode
  private readonly cb: OverlayCallbacks
  private guideName: string

  // splash
  private splash!: HTMLElement
  private progressBar!: HTMLElement
  private progressLabel!: HTMLElement
  private enterBtn!: HTMLButtonElement
  private invitation: Invitation | null = null

  // hud
  private statusEl!: HTMLElement
  private userEl!: HTMLElement
  private visitorsEl!: HTMLElement
  private statusLabel!: HTMLElement
  private subWrap!: HTMLElement
  private subName!: HTMLElement
  private subText!: HTMLElement
  private subTimer = 0
  private listening!: HTMLElement
  private listeningText!: HTMLElement
  private listeningLevel!: HTMLElement
  private toastEl!: HTMLElement
  private toastTimer = 0

  // info + nav
  private info!: HTMLElement
  private infoId: string | null = null
  /** Exhibits being added live: progress label shown on their info card. */
  private liveLabels = new Map<string, string>()
  private nav!: HTMLElement
  private navChips = new Map<string | null, HTMLElement>()

  // code the guide is reading
  private code!: CodePanel

  // chat
  private chat: HTMLElement | null = null
  private log: HTMLElement | null = null
  private input: HTMLInputElement | null = null
  private mic: HTMLButtonElement | null = null
  private pendingGuide: { el: HTMLElement, raw: string } | null = null

  // demo
  private demo!: HTMLElement
  private demoScreen!: HTMLElement
  private demoTitle!: HTMLElement
  private demoId: string | null = null

  constructor(parent: HTMLElement, gallery: GalleryPayload, mode: Mode, cb: OverlayCallbacks, opts: OverlayOptions = {}) {
    this.g = gallery
    this.mode = mode
    this.cb = cb
    this.guideName = gallery.guide.name
    this.root = h('div', { class: `ui-root mode-${mode}` })
    parent.appendChild(this.root)
    document.body.classList.add(`mode-${mode}`)
    this.buildHud()
    this.buildInfo()
    this.code = new CodePanel(mode === 'exhibition', open => this.root.classList.toggle('code-open', open))
    this.root.appendChild(this.code.el)
    if (mode === 'exhibition') {
      this.buildNav()
      this.buildChat()
    }
    this.buildDemo()
    if (opts.invitation) this.buildInvitation(opts.invitation.guest)
    else this.buildSplash()
  }

  // ── splash ─────────────────────────────────────────────────────
  private buildSplash(): void {
    const show = this.g.modes.presentation.show
    this.progressBar = h('div', { class: 'progress-fill' })
    this.progressLabel = h('div', { class: 'progress-label', text: '案内人を準備しています…' })
    this.enterBtn = h('button', { class: 'enter-btn', disabled: true }, this.mode === 'presentation' ? '開始' : '入場する') as HTMLButtonElement
    this.enterBtn.addEventListener('click', async () => {
      if (this.enterBtn.disabled) return
      this.enterBtn.disabled = true
      this.enterBtn.classList.add('busy')
      try { await this.cb.onEnter() }
      finally { this.hideSplash() }
    })
    this.splash = h('div', { class: 'splash' },
      h('div', { class: 'splash-card' },
        h('div', { class: 'splash-eyebrow', text: this.mode === 'presentation' ? 'PRESENTATION' : 'EXHIBITION' }),
        h('h1', { class: 'splash-title', text: this.g.site.title }),
        this.g.site.subtitle ? h('p', { class: 'splash-sub', text: this.g.site.subtitle }) : null,
        this.mode === 'presentation' && show ? h('p', { class: 'splash-show', text: `${show.title}（${show.duration_min}分）` }) : null,
        h('div', { class: 'splash-guide' }, h('span', { class: 'ornament', text: '✦' }), `ご案内：${this.g.guide.name}`, h('span', { class: 'ornament', text: '✦' })),
        h('div', { class: 'progress' }, this.progressBar),
        this.progressLabel,
        this.enterBtn,
        h('p', { class: 'splash-hint', text: this.mode === 'presentation' ? '→ / Space で進む・← で戻る・Esc で止める' : '作品をクリック、または話しかけてみてください' }),
      ),
    )
    this.root.appendChild(this.splash)
  }

  private buildInvitation(guest: string | null): void {
    const inv = new Invitation(this.g, guest, async () => {
      try { await this.cb.onEnter() }
      finally { this.hideSplash() }
    })
    this.invitation = inv
    this.splash = inv.el
    this.root.appendChild(inv.el)
    inv.mount()
  }

  setProgress(ratio: number): void {
    if (this.invitation) return this.invitation.setProgress(ratio)
    this.progressBar.style.transform = `scaleX(${Math.max(0.02, Math.min(1, ratio))})`
  }

  splashReady(note?: string): void {
    if (this.invitation) return this.invitation.ready(note)
    this.setProgress(1)
    this.progressLabel.textContent = note ?? `${this.g.guide.name} の準備ができました`
    this.enterBtn.disabled = false
    this.enterBtn.focus()
  }

  hideSplash(): void {
    this.root.classList.add('entered')
    if (this.invitation) return this.invitation.hide()
    this.splash.classList.add('hidden')
    window.setTimeout(() => this.splash.remove(), 1200)
  }

  // ── hud ───────────────────────────────────────────────────────
  private buildHud(): void {
    this.statusLabel = h('span', { class: 'status-label', text: STATUS_LABEL.disconnected })
    this.statusEl = h('div', { class: 'status s-disconnected' }, h('span', { class: 'status-dot' }), this.statusLabel)
    const brand = h('div', { class: 'brand' }, h('span', { class: 'brand-mark', text: '✦' }), h('span', { text: this.g.site.title }))
    this.userEl = h('div', { class: 'user-chip' })
    this.visitorsEl = h('div', { class: 'visitors-chip', title: 'いま館内にいる来館者' })
    this.root.appendChild(h('div', { class: 'topbar' }, brand, h('div', { class: 'topbar-right' }, this.visitorsEl, this.userEl, this.statusEl)))

    this.subName = h('div', { class: 'sub-name', text: this.guideName })
    this.subText = h('div', { class: 'sub-text' })
    this.subWrap = h('div', { class: 'subtitle' },
      this.subName,
      this.subText,
      h('div', { class: 'sub-thinking' }, h('i'), h('i'), h('i')),
    )
    this.root.appendChild(this.subWrap)

    this.listeningLevel = h('span', { class: 'listen-level' })
    this.listeningText = h('span', { class: 'listen-text', text: '聞いています…' })
    this.listening = h('div', { class: 'listening' }, h('span', { class: 'rec-dot' }), this.listeningText, this.listeningLevel)
    this.root.appendChild(this.listening)

    this.toastEl = h('div', { class: 'toast' })
    this.root.appendChild(this.toastEl)
  }

  /** Signed-in account chip (exhibition mode): name + logout, or a login link for visitors. */
  setUser(user: UserInfo | null, protect: 'site' | 'owner'): void {
    const next = encodeURIComponent(location.pathname + location.search)
    this.userEl.replaceChildren(user
      ? h('span', { class: 'user-name', text: `${user.display || user.name}${user.role === 'owner' ? '（発表者）' : ''}` })
      : h('a', { class: 'user-login', href: `/login.html?next=${next}` }, protect === 'owner' ? '発表者ログイン' : 'ログイン'))
    // the admin looking around the exhibition: one click back to the stage
    if (user?.role === 'owner') this.userEl.appendChild(h('a', { class: 'user-login', href: '/?mode=presentation' }, '発表モードへ'))
    if (user) this.userEl.appendChild(h('button', { class: 'user-logout', onclick: () => this.cb.onLogout() }, 'ログアウト'))
    this.userEl.classList.add('visible')
  }

  /** Visitors in the hall now (yourself included once you have entered); 0 hides the chip. */
  setVisitors(n: number): void {
    this.invitation?.setVisitors(n)
    this.visitorsEl.replaceChildren(h('span', { class: 'visitors-dot' }), h('span', { text: `在館 ${n} 名` }))
    this.visitorsEl.classList.toggle('visible', n > 0)
  }

  setGuideName(name: string): void {
    this.guideName = name
    this.subName.textContent = name
  }

  setStatus(s: StatusView): void {
    this.statusEl.className = `status s-${s}`
    this.statusLabel.textContent = STATUS_LABEL[s]
    this.subWrap.classList.toggle('thinking', s === 'thinking')
  }

  showSubtitle(text: string, who: 'guide' | 'user' = 'guide'): void {
    clearTimeout(this.subTimer)
    const clean = stripTags(text)
    if (!clean) return
    this.subName.textContent = who === 'guide' ? this.guideName : 'あなた'
    this.subWrap.classList.toggle('user', who === 'user')
    this.subText.textContent = clean
    this.subWrap.classList.remove('pop')
    void this.subWrap.offsetWidth // restart the entrance animation
    this.subWrap.classList.add('visible', 'pop')
    if (who === 'user') this.subTimer = window.setTimeout(() => this.subWrap.classList.remove('visible'), 2600)
  }

  fadeSubtitle(delayMs = 1500): void {
    clearTimeout(this.subTimer)
    this.subTimer = window.setTimeout(() => this.subWrap.classList.remove('visible'), delayMs)
  }

  clearSubtitle(): void {
    clearTimeout(this.subTimer)
    this.subWrap.classList.remove('visible')
  }

  get subtitle(): string {
    return this.subWrap.classList.contains('visible') ? this.subText.textContent ?? '' : ''
  }

  /** `auto`: tap to talk — listening until the visitor stops speaking (a second tap sends at once). */
  setRecording(on: boolean, auto = false): void {
    this.listening.classList.toggle('on', on)
    this.listening.classList.toggle('auto', on && auto)
    this.mic?.classList.toggle('on', on)
    this.mic?.classList.toggle('auto', on && auto)
    if (on) {
      this.listeningText.textContent = auto
        ? (this.mode === 'exhibition' ? '聞いています…話し終わると自動で送ります' : '聞いています…')
        : '聞いています…'
    }
  }

  setLevel(v: number): void {
    const lv = Math.min(1, Math.max(0, v * 3)).toFixed(3)
    this.listening.style.setProperty('--lvl', lv)
    this.mic?.style.setProperty('--lvl', lv)
  }

  toast(msg: string, ms = 3200): void {
    clearTimeout(this.toastTimer)
    this.toastEl.textContent = msg
    this.toastEl.classList.add('visible')
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.remove('visible'), ms)
  }

  // ── info card ─────────────────────────────────────────────────
  private buildInfo(): void {
    this.info = h('aside', { class: 'info' })
    this.root.appendChild(this.info)
  }

  showInfo(card: ExhibitCard | null): void {
    this.infoId = card?.id ?? null
    if (!card) {
      this.info.classList.remove('visible')
      return
    }
    this.info.replaceChildren(this.renderInfo(card))
    this.info.classList.remove('visible')
    void this.info.offsetWidth
    this.info.classList.add('visible')
  }

  /** The director's card (entrance staff panel). */
  showProfile(p: ProfileInfo): void {
    this.infoId = p.id
    const body = h('div', { class: 'info-inner info-profile' },
      h('div', { class: 'info-repo', text: 'STAFF — スタッフ紹介' }),
      h('div', { class: 'profile-head' },
        h('span', { class: 'profile-role', text: p.role }),
        h('h2', { class: 'info-title', text: p.name }),
      ),
      p.reading ? h('div', { class: 'profile-reading', text: p.reading }) : null,
      p.tagline ? h('p', { class: 'info-tagline', text: p.tagline }) : null,
      p.greeting ? h('p', { class: 'profile-greeting', text: p.greeting }) : null,
      p.skills.length ? h('div', { class: 'chips' }, ...p.skills.map(t => h('span', { class: 'chip', text: t }))) : null,
      ...p.staff.map(s => h('div', { class: 'profile-staff' }, h('b', { text: `${s.role}　${s.name}` }), h('span', { text: s.note }))),
      p.links.length
        ? h('div', { class: 'info-actions' }, ...p.links.map(l => h('a', { class: 'btn', href: l.url, target: '_blank', rel: 'noopener' }, `${l.label} ↗`)))
        : null,
    )
    this.info.replaceChildren(body)
    this.info.classList.remove('visible')
    void this.info.offsetWidth
    this.info.classList.add('visible')
  }

  /** Re-render the card in place if it is the one on screen (live add streaming in). */
  refreshInfo(card: ExhibitCard): void {
    if (this.infoId !== card.id || !this.info.classList.contains('visible')) return
    this.info.replaceChildren(this.renderInfo(card))
  }

  setLiveLabel(id: string, label: string | null): void {
    if (label) this.liveLabels.set(id, label)
    else this.liveLabels.delete(id)
  }

  private renderInfo(card: ExhibitCard): HTMLElement {
    const live = this.liveLabels.get(card.id)
    if (live && !card.ready) {
      return h('div', { class: 'info-inner info-live' },
        h('div', { class: 'info-repo', text: card.repo }),
        h('h2', { class: 'info-title', text: card.title }),
        h('div', { class: 'info-progress' }, h('span', { class: 'spinner' }), h('span', { text: live })),
        card.tagline ? h('p', { class: 'info-tagline', text: card.tagline }) : null,
        card.summary ? h('p', { class: 'info-summary typing', text: card.summary }) : null,
        langBar(card.stats.languages),
        card.tech.length ? h('div', { class: 'chips' }, ...card.tech.slice(0, 6).map(t => h('span', { class: 'chip', text: t }))) : null,
      )
    }
    const updated = card.stats.updated_at ? new Date(card.stats.updated_at) : null
    const demoBtn = card.demo && this.mode === 'exhibition'
      ? h('button', { class: 'btn btn-gold', onclick: () => this.cb.onDemoRequest(card) }, `▶ ${card.demo.label ?? 'デモを見る'}`)
      : null
    return h('div', { class: `info-inner${live ? ' info-fresh' : ''}` },
      h('div', { class: 'info-repo', text: card.repo }, card.added ? h('span', { class: 'info-new', text: 'NEW' }) : null),
      h('h2', { class: 'info-title', text: card.title }),
      h('p', { class: 'info-tagline', text: card.tagline }),
      card.ready ? null : h('p', { class: 'info-pending', text: 'この作品はまだ準備中です' }),
      card.highlights.length ? h('ul', { class: 'info-hl' }, ...card.highlights.slice(0, 3).map(t => h('li', { text: t }))) : null,
      langBar(card.stats.languages),
      h('div', { class: 'chips' }, ...card.tech.slice(0, 6).map(t => h('span', { class: 'chip', text: t }))),
      h('div', { class: 'info-stats' },
        h('span', { class: 'stars', text: `★ ${formatStars(card.stats.stars)}` }),
        card.stats.language ? h('span', { text: card.stats.language }) : null,
        updated && !Number.isNaN(updated.getTime()) ? h('span', { text: `更新 ${updated.getFullYear()}/${updated.getMonth() + 1}/${updated.getDate()}` }) : null,
      ),
      h('div', { class: 'info-actions' },
        h('a', { class: 'btn', href: card.url, target: '_blank', rel: 'noopener' }, 'GitHub で見る ↗'),
        demoBtn,
      ),
    )
  }

  // ── code panel ────────────────────────────────────────────────
  showCode(cmd: CodeShow): void { this.code.showFile(cmd) }
  showCodeSearch(cmd: CodeSearch): void { this.code.showSearch(cmd) }
  hideCode(): void { this.code.hide() }

  // ── navigator ─────────────────────────────────────────────────
  private buildNav(): void {
    this.nav = h('nav', { class: 'navi' })
    const chip = (id: string | null, label: string, sub?: string) => {
      const el = h('button', { class: 'navi-chip', onclick: () => this.cb.onNavigate(id) },
        h('span', { class: 'navi-label', text: label }),
        sub ? h('span', { class: 'navi-sub', text: sub }) : null,
      )
      this.navChips.set(id, el)
      this.nav.appendChild(el)
    }
    chip(null, '入口')
    if (this.g.profile) chip(this.g.profile.id, this.g.profile.role, 'STAFF')
    this.g.exhibits.forEach((e, i) => chip(e.id, e.title, `No.${i + 1}`))
    this.root.appendChild(this.nav)
  }

  /** Navigator chip for an exhibit added live (exhibition mode). */
  upsertNavChip(card: ExhibitCard): void {
    if (!this.nav) return
    const existing = this.navChips.get(card.id)
    const no = this.g.exhibits.findIndex(e => e.id === card.id) + 1
    const el = h('button', { class: 'navi-chip navi-new', onclick: () => this.cb.onNavigate(card.id) },
      h('span', { class: 'navi-label', text: card.title }),
      h('span', { class: 'navi-sub', text: `No.${no}　NEW` }),
    )
    if (existing) existing.replaceWith(el)
    else this.nav.appendChild(el)
    this.navChips.set(card.id, el)
  }

  removeNavChip(id: string): void {
    this.navChips.get(id)?.remove()
    this.navChips.delete(id)
  }

  setActiveNav(id: string | null): void {
    for (const [k, el] of this.navChips) el.classList.toggle('active', k === id)
  }

  // ── chat ──────────────────────────────────────────────────────
  private buildChat(): void {
    this.log = h('div', { class: 'chat-log' })
    const askHint = `${this.g.guide.name}に質問する…`
    this.input = h('input', { class: 'chat-input', type: 'text', placeholder: askHint, enterkeyhint: 'send' }) as HTMLInputElement
    // comments (弾幕): the same box sends a line that drifts across everyone's screen
    const dm = this.g.danmaku?.enabled && this.cb.onComment ? this.g.danmaku : null
    let commenting = false
    let readyAt = 0
    const sendBtn = h('button', { class: 'chat-send', title: '送信' }, '↑') as HTMLButtonElement
    const send = () => {
      const v = this.input!.value.trim()
      if (!v) return
      if (commenting && dm) {
        const wait = readyAt - Date.now()
        if (wait > 0) {
          this.toast(`次のコメントまで あと ${Math.ceil(wait / 1000)} 秒`)
          return
        }
        if (!this.cb.onComment!(v)) {
          this.toast('いまはコメントを送れません（接続を待っています）')
          return
        }
        this.input!.value = ''
        readyAt = Date.now() + dm.cooldown * 1000
        sendBtn.classList.add('cooling')
        window.setTimeout(() => sendBtn.classList.remove('cooling'), dm.cooldown * 1000)
        return
      }
      this.input!.value = ''
      this.cb.onAsk(v)
    }
    sendBtn.addEventListener('click', send)
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) send()
      e.stopPropagation()
    })
    this.input.addEventListener('keyup', e => e.stopPropagation())
    const pttEnabled = this.g.modes.exhibition.mic !== 'off'
    if (pttEnabled) {
      this.mic = h('button', { 'class': 'mic', 'title': 'タップ：話し終わると自動で送信／長押し：押している間だけ（Space キーも同じ）', 'aria-label': 'マイク（タップで話す・長押しで押している間だけ）' },
        h('span', { class: 'mic-ring' }),
        micIcon(),
      ) as HTMLButtonElement
      let held = false
      const start = (e: Event) => {
        e.preventDefault()
        if (held) return
        held = true
        this.cb.onPttStart()
      }
      const end = () => {
        if (!held) return
        held = false
        this.cb.onPttEnd()
      }
      this.mic.addEventListener('pointerdown', (e) => {
        this.mic!.setPointerCapture(e.pointerId)
        start(e)
      })
      this.mic.addEventListener('pointerup', end)
      this.mic.addEventListener('pointercancel', end)
      this.mic.addEventListener('contextmenu', e => e.preventDefault())
      // Space = hold to talk (outside text fields)
      let spaceHeld = false
      window.addEventListener('keydown', (e) => {
        if (e.code !== 'Space' || e.repeat || isTyping(e.target)) return
        e.preventDefault()
        if (!this.root.classList.contains('entered')) return
        spaceHeld = true
        this.cb.onPttStart()
      })
      window.addEventListener('keyup', (e) => {
        if (e.code !== 'Space' || !spaceHeld) return
        spaceHeld = false
        this.cb.onPttEnd()
      })
    }
    const toggle = h('button', { class: 'chat-toggle', title: '開く／閉じる' }, '▾')
    let title: HTMLElement = h('span', { class: 'chat-title', text: `${this.g.guide.name}とおしゃべり` })
    if (dm) {
      const askTab = h('button', { class: 'chat-tab active', type: 'button', text: `${this.g.guide.name}とおしゃべり` })
      const sayTab = h('button', { class: 'chat-tab', type: 'button', title: 'みんなの画面にコメントが流れます', text: 'コメント' })
      const setMode = (c: boolean) => {
        commenting = c
        askTab.classList.toggle('active', !c)
        sayTab.classList.toggle('active', c)
        this.chat!.classList.toggle('commenting', c)
        this.input!.placeholder = c ? `コメントを流す…（${dm.max_chars} 文字まで）` : askHint
        if (c) this.input!.maxLength = dm.max_chars
        else this.input!.removeAttribute('maxlength')
        this.input!.focus()
      }
      askTab.addEventListener('click', () => setMode(false))
      sayTab.addEventListener('click', () => setMode(true))
      title = h('div', { class: 'chat-tabs' }, askTab, sayTab)
    }
    const header = h('div', { class: 'chat-head' }, title, toggle)
    this.chat = h('section', { class: 'chat collapsed' }, header, this.log, h('div', { class: 'chat-row' }, this.input, sendBtn, this.mic))
    toggle.addEventListener('click', () => this.chat!.classList.toggle('collapsed'))
    this.root.appendChild(this.chat)
  }

  addUserLine(text: string): void {
    if (!this.log) return
    this.finishGuide()
    this.log.appendChild(h('div', { class: 'msg msg-user', text }))
    this.scrollLog()
  }

  guideDelta(raw: string): void {
    if (!this.log) return
    if (!this.pendingGuide) {
      const el = h('div', { class: 'msg msg-guide' })
      this.log.appendChild(el)
      this.pendingGuide = { el, raw: '' }
    }
    this.pendingGuide.raw += raw
    this.pendingGuide.el.textContent = stripTags(this.pendingGuide.raw)
    this.scrollLog()
  }

  guideEnd(text: string): void {
    if (!this.log) return
    const clean = stripTags(text)
    if (this.pendingGuide) {
      if (clean) this.pendingGuide.el.textContent = clean
      else if (!this.pendingGuide.el.textContent) this.pendingGuide.el.remove()
    }
    else if (clean) {
      this.log.appendChild(h('div', { class: 'msg msg-guide', text: clean }))
    }
    this.pendingGuide = null
    this.scrollLog()
  }

  private finishGuide(): void {
    if (this.pendingGuide && !this.pendingGuide.el.textContent) this.pendingGuide.el.remove()
    this.pendingGuide = null
  }

  private scrollLog(): void {
    if (this.log) this.log.scrollTop = this.log.scrollHeight
  }

  // ── demo monitor ──────────────────────────────────────────────
  private buildDemo(): void {
    this.demoTitle = h('div', { class: 'demo-title' })
    this.demoScreen = h('div', { class: 'demo-screen' })
    const close = h('button', { class: 'demo-close', onclick: () => this.closeDemo(true) }, '✕ 閉じる')
    this.demo = h('div', { class: 'demo' },
      h('div', { class: 'monitor' },
        h('div', { class: 'monitor-bar' }, h('span', { class: 'lamp' }), this.demoTitle, close),
        this.demoScreen,
      ),
      h('div', { class: 'monitor-stand' }),
    )
    this.demo.addEventListener('click', (e) => { if (e.target === this.demo) this.closeDemo(true) })
    this.root.appendChild(this.demo)
    if (this.mode === 'exhibition') {
      window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.demoId) this.closeDemo(true) })
    }
  }

  get openDemoId(): string | null { return this.demoId }

  openDemo(cmd: DemoOpen): void {
    const card = this.g.exhibits.find(e => e.id === cmd.exhibit_id)
    const title = cmd.title ?? card?.demo?.label ?? card?.title ?? 'デモ'
    if (cmd.kind === 'native' || !cmd.url) {
      this.toast(`🖥 「${title}」をデスクトップで起動しました`)
      return
    }
    if (!/^(https?:\/\/|\/(?!\/))/i.test(cmd.url)) { // never javascript: / data: into the iframe
      console.warn('[demo] refused', cmd.url)
      return
    }
    this.closeDemo(false)
    this.demoId = cmd.exhibit_id
    this.demoTitle.textContent = title
    const media = cmd.kind === 'video'
      ? h('video', { src: cmd.url, controls: true, autoplay: true, playsinline: true })
      : h('iframe', { src: cmd.url, allow: 'autoplay; fullscreen; clipboard-read; clipboard-write', referrerpolicy: 'no-referrer' })
    this.demoScreen.replaceChildren(media)
    this.demo.classList.add('visible')
  }

  /** Close the overlay; `notify` tells the server (visitor closed it). */
  closeDemo(notify: boolean): void {
    const id = this.demoId
    if (!id) return
    this.demoId = null
    this.demo.classList.remove('visible')
    const media = this.demoScreen.querySelector('video')
    media?.pause()
    window.setTimeout(() => { if (!this.demoId) this.demoScreen.replaceChildren() }, 400)
    if (notify) this.cb.onDemoClosed(id)
  }
}

const LANG_COLORS: Record<string, string> = {
  Java: '#b07219', Python: '#3572A5', TypeScript: '#3178c6', JavaScript: '#f1e05a', Kotlin: '#A97BFF',
  'C#': '#178600', 'C++': '#f34b7d', C: '#555555', Go: '#00ADD8', Rust: '#dea584', HTML: '#e34c26',
  CSS: '#563d7c', Shell: '#89e051', GLSL: '#5686a5', Lua: '#000080', Ruby: '#701516', PHP: '#4F5D95',
  Swift: '#F05138', Dart: '#00B4AB', Vue: '#41b883', PowerShell: '#012456', Batchfile: '#C1F12E',
  ShaderLab: '#222c37', HLSL: '#aace60', Groovy: '#4298b8', Scala: '#c22d40', Svelte: '#ff3e00',
}

function langColor(name: string): string {
  if (LANG_COLORS[name]) return LANG_COLORS[name]
  let x = 0
  for (const ch of name) x = (x * 31 + ch.charCodeAt(0)) >>> 0
  return `hsl(${x % 360} 45% 55%)`
}

/** GitHub-style language bar with a short legend. */
function langBar(langs: Record<string, number> | undefined): HTMLElement | null {
  const entries = Object.entries(langs ?? {}).filter(([, v]) => v > 0)
  if (!entries.length) return null
  const total = entries.reduce((a, [, v]) => a + v, 0) || 1
  return h('div', { class: 'langs' },
    h('div', { class: 'lang-bar' }, ...entries.map(([k, v]) => {
      const seg = h('span', { title: `${k} ${v}%` })
      seg.style.flexGrow = String(v / total)
      seg.style.background = langColor(k)
      return seg
    })),
    h('div', { class: 'lang-legend' }, ...entries.slice(0, 3).map(([k, v]) => {
      const dot = h('i')
      dot.style.background = langColor(k)
      return h('span', {}, dot, `${k} ${Math.round(v)}%`)
    })),
  )
}

function isTyping(t: EventTarget | null): boolean {
  return t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || (t instanceof HTMLElement && t.isContentEditable)
}

function micIcon(): SVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('class', 'mic-icon')
  svg.innerHTML = '<rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/>'
  return svg
}
