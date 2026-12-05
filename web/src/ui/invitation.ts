// The invitation: the exhibition's entry screen. A sealed envelope addressed to the signed-in
// visitor; breaking the wax seal draws out a card whose artwork (墨流し marbling) is generated
// from the visitor's name, so every guest receives a one-of-one print. 「入館する」 enters the hall
// (that click also unlocks audio, like the plain splash it replaces).
import './invitation.css'
import type { GalleryPayload } from '../types'
import { h } from './dom'
import { paintMarbling, sealPath, seedOf } from './marbling'

const OPENED_KEY = 'rg-invitation-opened'
const SVG = 'http://www.w3.org/2000/svg'

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

/** "Kitsunegami Gallery" → "KG" (a monogram for the seal). */
function monogram(title: string): string {
  const letters = title.split(/[\s\-_]+/).map(w => w.match(/[A-Za-z0-9]/)?.[0] ?? '').join('').toUpperCase()
  return letters.slice(0, 2) || '✦'
}

export class Invitation {
  readonly el: HTMLElement
  private readonly card: HTMLElement
  private readonly frame: HTMLElement
  private readonly art: HTMLCanvasElement
  private readonly foil: HTMLElement
  private readonly caption: HTMLElement
  private readonly enterBtn: HTMLButtonElement
  private readonly bar: HTMLElement
  private readonly note: HTMLElement
  private readonly visitorEls: HTMLElement[] = []
  private readonly seal: HTMLButtonElement
  private readonly seed: number
  private phase: 'sealed' | 'opening' | 'open' | 'leaving' = 'sealed'
  private isReady = false
  private painted = ''
  private timers: number[] = []

  constructor(private readonly g: GalleryPayload, private readonly guest: string | null, private readonly onEnter: () => Promise<void> | void) {
    const site = g.site
    const today = new Date()
    this.seed = seedOf(`${guest ?? today.toDateString()}|${site.title}`)
    const date = new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }).format(today)
    const works = g.exhibits.filter(e => e.ready !== false).map(e => e.title)
    const shown = works.slice(0, 4).join('・') + (works.length > 4 ? ` ほか${works.length - 4}点` : '')
    const addressee = guest ? `${guest}` : 'ご来館の皆さま'

    // ── card ──
    this.art = h('canvas', { class: 'inv-art', 'aria-hidden': 'true' })
    this.foil = h('div', { class: 'inv-foil', 'aria-hidden': 'true' })
    this.frame = h('div', { class: 'inv-frame' }, this.art, this.foil)
    this.caption = h('div', { class: 'inv-caption' })
    this.enterBtn = h('button', { class: 'inv-enter', disabled: true, type: 'button' }, '入館する') as HTMLButtonElement
    this.enterBtn.addEventListener('click', () => void this.enter())
    this.bar = h('span', { class: 'inv-bar-fill' })
    this.note = h('span', { class: 'inv-note', text: `案内人 ${g.guide.name} を準備しています…` })
    const visitors = () => {
      const el = h('span', { class: 'inv-visitors' })
      this.visitorEls.push(el)
      return el
    }
    const fact = (k: string, v: string) => [h('dt', { text: k }), h('dd', { text: v })]

    this.card = h('article', { class: 'inv-card', 'aria-label': '招待状' },
      h('div', { class: 'inv-side' }, this.frame, this.caption),
      h('div', { class: 'inv-body' },
        h('div', { class: 'inv-top' }, h('span', { class: 'inv-eyebrow', text: 'INVITATION' }), h('span', { class: 'inv-ed', text: 'Ed. 1 / 1' })),
        h('h1', { class: 'inv-title foil-text', text: '招待状' }),
        h('div', { class: 'inv-site', text: site.subtitle ? `${site.title} — ${site.subtitle}` : site.title }),
        h('div', { class: 'inv-rule' }),
        h('div', { class: 'inv-guest' }, h('span', { class: 'inv-guest-name', text: addressee }), guest ? h('span', { class: 'inv-sama', text: '様' }) : null),
        h('p', { class: 'inv-letter' },
          `このたび、${site.title} を開館いたします。`, h('br'),
          `リポジトリという作品を一点ずつ額に収め、案内人・${g.guide.name}がご案内いたします。`, h('br'),
          'ご来館を心よりお待ち申し上げております。'),
        h('dl', { class: 'inv-facts' },
          ...fact('ご来館日', date),
          ...fact('会　場', '円形展示室（ロトンダ）'),
          ...(works.length ? fact('出　品', shown) : []),
          ...fact('案　内', `${g.guide.name}（AI ガイド）`),
          ...(site.owner ? fact('館　長', site.owner) : []),
        ),
        h('div', { class: 'inv-foot' },
          this.enterBtn,
          h('div', { class: 'inv-status' }, h('span', { class: 'inv-bar' }, this.bar), this.note, visitors()),
        ),
      ),
    )

    // ── envelope (back, pocket, flap) + wax seal ──
    const crease = (d: string) => {
      const s = svg('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'env-crease' })
      s.appendChild(svg('path', { d, 'vector-effect': 'non-scaling-stroke' }))
      return s
    }
    const back = h('div', { class: 'env-part env-back' })
    const pocket = h('div', { class: 'env-part env-pocket' },
      crease('M0,0 L50,50 L100,0'),
      h('div', { class: 'env-label' },
        h('div', { class: 'env-eyebrow', text: 'INVITATION' }),
        h('div', { class: 'env-to foil-text', text: guest ? `${guest} 様` : site.title }),
      ),
    )
    const flap = h('div', { class: 'env-part env-flap' }, crease('M0,0 L50,56 L100,0'))
    this.seal = h('button', { class: 'env-seal', type: 'button', 'aria-label': '封蝋を割って招待状を開く' }) as HTMLButtonElement
    this.seal.appendChild(this.buildSeal(monogram(site.title)))
    const hint = h('div', { class: 'env-hint' }, h('span', { text: '封蝋をクリックして開封' }), visitors())

    this.el = h('div', { class: 'invite', role: 'dialog', 'aria-modal': 'true', 'aria-label': `${site.title} への招待状` },
      back, this.card, pocket, flap, this.seal, hint)
    this.el.addEventListener('click', (e) => {
      if (this.phase === 'sealed' && !(e.target as HTMLElement).closest('.inv-card')) this.open()
    })
    this.el.addEventListener('pointermove', e => this.tilt(e))
    this.el.addEventListener('pointerleave', () => this.tilt(null))

    const quick = sessionStorage.getItem(OPENED_KEY) === '1' || matchMedia('(prefers-reduced-motion: reduce)').matches
    if (quick) {
      this.phase = 'open'
      this.el.classList.add('quick', 'cracked', 'unfolded', 'lifted', 'landed', 'open')
    }
  }

  /** Call once the element is in the document (sizes the envelope, paints the artwork). */
  mount(): void {
    const ro = new ResizeObserver(() => {
      this.fit()
      window.clearTimeout(this.paintTimer)
      this.paintTimer = window.setTimeout(() => this.paint(), this.painted ? 220 : 0)
    })
    ro.observe(this.el)
    ro.observe(this.frame)
    ro.observe(this.card) // fonts arriving change its height: the card must stay inside the envelope
    this.fit()
    void document.fonts?.ready.then(() => this.fit()) // the card grows once the fonts arrive
    requestAnimationFrame(() => {
      this.el.classList.add('animate')
      if (this.phase === 'sealed') this.seal.focus({ preventScroll: true })
    })
  }

  private paintTimer = 0

  setProgress(ratio: number): void {
    this.bar.style.transform = `scaleX(${Math.max(0.02, Math.min(1, ratio))})`
  }

  ready(note?: string): void {
    this.setProgress(1)
    this.isReady = true
    this.note.textContent = note ?? `${this.g.guide.name} の準備ができました`
    this.el.classList.add('is-ready')
    this.enterBtn.disabled = false
    if (this.phase === 'open') this.enterBtn.focus({ preventScroll: true })
  }

  /** How many visitors are in the hall right now (0 hides the line). */
  setVisitors(n: number): void {
    for (const el of this.visitorEls) {
      el.textContent = n > 0 ? `ただいま ${n} 名が来館中` : ''
      el.classList.toggle('on', n > 0)
    }
    this.fit() // the line changes the card's height: keep it inside the envelope
  }

  hide(): void {
    this.phase = 'leaving'
    this.timers.forEach(t => window.clearTimeout(t))
    this.el.classList.add('leaving')
    window.setTimeout(() => this.el.remove(), 1300)
  }

  // ── opening sequence ──────────────────────────────────────────
  open(): void {
    if (this.phase !== 'sealed') return
    this.phase = 'opening'
    this.fit() // hidden by the flap: any correction is invisible
    try { sessionStorage.setItem(OPENED_KEY, '1') }
    catch { /* private mode */ }
    const step = (ms: number, cls: string, fn?: () => void) =>
      this.timers.push(window.setTimeout(() => { this.el.classList.add(cls); fn?.() }, ms))
    step(0, 'cracked')
    step(380, 'unfolded')
    step(1150, 'lifted')
    step(2250, 'landed')
    step(3350, 'open', () => {
      this.phase = 'open'
      if (this.isReady) this.enterBtn.focus({ preventScroll: true })
    })
  }

  private async enter(): Promise<void> {
    if (this.enterBtn.disabled) return
    this.enterBtn.disabled = true
    this.enterBtn.classList.add('busy')
    await this.onEnter() // inside the click: creates the AudioContext
  }

  /** Envelope size and where the card sits inside it, from the card's real layout. */
  private fit(): void {
    const iw = this.el.clientWidth
    const ih = this.el.clientHeight
    if (!iw || !ih) return
    const ew = Math.max(240, Math.min(600, iw * 0.9, ((ih * 0.6 - 24) / 1.38) * 1.5))
    const eh = ew / 1.5
    const cy = ih * 0.6
    this.el.style.setProperty('--ew', `${ew}px`)
    this.el.style.setProperty('--eh', `${eh}px`)
    this.el.style.setProperty('--ecy', `${cy}px`)
    if (this.el.classList.contains('landed')) return
    const c = this.card
    const fit = Math.min((ew * 0.9) / c.offsetWidth, (eh * 0.86) / c.offsetHeight)
    const dx = iw / 2 - (c.offsetLeft + c.offsetWidth / 2)
    const dy = cy - (c.offsetTop - this.el.scrollTop + c.offsetHeight / 2)
    c.style.setProperty('--dx', `${dx}px`)
    c.style.setProperty('--dy', `${dy}px`)
    c.style.setProperty('--fit', fit.toFixed(4))
    c.style.setProperty('--lift', `${eh * 0.5 + (c.offsetHeight * fit) / 2 + 18}px`)
  }

  private paint(): void {
    const r = this.frame.getBoundingClientRect()
    const scale = Math.min(2, window.devicePixelRatio || 1)
    // the card may be scaled down inside the envelope: paint at its full layout size
    const w = Math.round(this.frame.offsetWidth * scale)
    const hgt = Math.round(this.frame.offsetHeight * scale)
    if (!r.width || w < 8 || hgt < 8) return
    const key = `${w}x${hgt}`
    if (key === this.painted) return
    this.painted = key
    this.art.width = w
    this.art.height = hgt
    const { palette, goldMask } = paintMarbling(this.art, this.seed)
    const url = `url(${goldMask.toDataURL('image/png')})`
    this.foil.style.maskImage = url
    this.foil.style.webkitMaskImage = url
    this.caption.replaceChildren(
      h('span', { class: 'inv-work', text: `《墨流し・${palette.name}》` }),
      h('span', { text: this.guest ? `${this.guest} 様のためにコードで生成した一点もの` : '本日のためにコードで生成した一点もの' }),
    )
  }

  private tilt(e: PointerEvent | null): void {
    if (this.phase !== 'open' || !e || e.pointerType === 'touch') {
      this.card.style.setProperty('--rx', '0deg')
      this.card.style.setProperty('--ry', '0deg')
      return
    }
    const x = e.clientX / window.innerWidth - 0.5
    const y = e.clientY / window.innerHeight - 0.5
    this.card.style.setProperty('--rx', `${(-y * 5).toFixed(2)}deg`)
    this.card.style.setProperty('--ry', `${(x * 7).toFixed(2)}deg`)
    this.card.style.setProperty('--sheen', `${(x * 60 + 50).toFixed(1)}%`)
  }

  private buildSeal(mark: string): SVGSVGElement {
    const s = svg('svg', { viewBox: '-50 -50 100 100', class: 'seal-svg' })
    const defs = svg('defs')
    const grad = svg('radialGradient', { id: 'wax', cx: '38%', cy: '32%', r: '75%' })
    for (const [o, c] of [['0%', '#c2414f'], ['45%', '#8e1b2b'], ['100%', '#4c0a15']]) grad.appendChild(svg('stop', { offset: o, 'stop-color': c }))
    defs.appendChild(grad)
    // a jagged crack from top to bottom: the seal breaks along it
    const crack: [number, number][] = []
    let x = 0
    for (let i = 0; i <= 8; i++) {
      x = i === 0 || i === 8 ? x * 0.4 : x + (((this.seed >> i) & 7) - 3.5) * 2.6
      crack.push([Math.max(-14, Math.min(14, x)), -52 + i * 13])
    }
    const line = crack.map(([cx, cy]) => `${cx.toFixed(1)},${cy}`).join(' L')
    const halves: [string, string][] = [['half-l', `M-60,-52 L${line} L-60,52 Z`], ['half-r', `M60,-52 L${line} L60,52 Z`]]
    halves.forEach(([cls, d]) => {
      const clip = svg('clipPath', { id: `seal-${cls}` })
      clip.appendChild(svg('path', { d }))
      defs.appendChild(clip)
      const g = svg('g', { class: `seal-half ${cls}`, 'clip-path': `url(#seal-${cls})` })
      g.appendChild(svg('path', { d: sealPath(this.seed, 44), fill: 'url(#wax)' }))
      g.appendChild(svg('circle', { r: 30, fill: 'none', stroke: 'rgba(40,0,8,0.55)', 'stroke-width': 2.2 }))
      g.appendChild(svg('circle', { r: 30, fill: 'none', stroke: 'rgba(255,190,190,0.18)', 'stroke-width': 1, transform: 'translate(0.8,0.9)' }))
      const shade = svg('text', { class: 'seal-mark shade', 'text-anchor': 'middle', 'dominant-baseline': 'central', x: 0.9, y: 1.4 })
      shade.textContent = mark
      const text = svg('text', { class: 'seal-mark', 'text-anchor': 'middle', 'dominant-baseline': 'central' })
      text.textContent = mark
      g.append(shade, text)
      s.appendChild(g)
    })
    s.prepend(defs)
    return s
  }
}
