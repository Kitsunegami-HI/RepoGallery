// 弾幕: visitors' comments drifting across the screen, right to left, at one steady speed.
// Lanes keep lines from overlapping: every line moves at the same speed, so a lane is free again
// as soon as the last line's tail has come in from the right edge (plus a gap) — none catches up.
// More lines than lanes wait a moment in a short queue (the oldest are dropped when it overflows).
import { h } from './dom'

export interface DanmakuLine {
  text: string
  /** Sent from this page (outlined, so you can find your own). */
  mine?: boolean
  /** From the gallery owner. */
  host?: boolean
}

/** Time for a line to cross a screen (ms); narrow screens use at least this width, so phones are not slower. */
const CROSS_MS = 11_000
const MIN_SPEED_WIDTH = 760
const GAP = 48
const QUEUE = 24
const REDUCED_MS = 4200

export class Danmaku {
  readonly el: HTMLElement
  private readonly lanes: number[] = [] // performance.now() when each lane takes a new line
  private readonly queue: DanmakuLine[] = []
  private timer = 0
  private _on = true
  private readonly reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false

  constructor(parent: HTMLElement) {
    this.el = h('div', { 'class': 'danmaku', 'aria-hidden': 'true' })
    parent.prepend(this.el) // under the panels: comments never cover the controls
  }

  get on(): boolean { return this._on }

  /** Show or hide (hiding also clears what is on screen and waiting). */
  setOn(on: boolean): void {
    this._on = on
    this.el.classList.toggle('off', !on)
    if (!on) {
      this.queue.length = 0
      this.el.replaceChildren()
      this.lanes.length = 0
    }
  }

  push(line: DanmakuLine): void {
    if (!this._on || !line.text.trim()) return
    if (line.mine) this.queue.unshift(line) // your own line goes first
    else this.queue.push(line)
    if (this.queue.length > QUEUE) this.queue.splice(this.queue[0].mine ? 1 : 0, 1) // drop the oldest waiting line
    this.pump()
  }

  private pump(): void {
    window.clearTimeout(this.timer)
    while (this.queue.length) {
      const lane = this.freeLane()
      if (lane < 0) {
        this.timer = window.setTimeout(() => this.pump(), 250)
        return
      }
      this.launch(lane, this.queue.shift()!)
    }
  }

  private laneHeight(): number {
    const probe = parseFloat(getComputedStyle(this.el).fontSize) || 22
    return Math.round(probe * 1.6)
  }

  private freeLane(): number {
    const count = Math.max(1, Math.floor(this.el.clientHeight / this.laneHeight()))
    const now = performance.now()
    for (let i = 0; i < count; i++) {
      if ((this.lanes[i] ?? 0) <= now) return i
    }
    return -1
  }

  private launch(lane: number, line: DanmakuLine): void {
    const item = h('div', { class: `dm-item${line.mine ? ' dm-mine' : ''}${line.host ? ' dm-host' : ''}`, text: line.text })
    item.style.top = `${lane * this.laneHeight()}px`
    this.el.appendChild(item)
    const W = this.el.clientWidth
    const w = item.offsetWidth
    const now = performance.now()
    if (this.reduced) { // no drifting: fade in and out where it stands
      item.style.transform = `translateX(${Math.max(8, (W - w) / 2)}px)`
      this.lanes[lane] = now + REDUCED_MS
      item.animate([{ opacity: 0 }, { opacity: 1, offset: 0.12 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }], { duration: REDUCED_MS })
        .onfinish = () => item.remove()
      return
    }
    const speed = Math.max(W, MIN_SPEED_WIDTH) / CROSS_MS // px per ms, the same for every line
    this.lanes[lane] = now + (w + GAP) / speed
    item.animate([{ transform: `translateX(${W}px)` }, { transform: `translateX(${-w - 4}px)` }],
      { duration: (W + w + 4) / speed, easing: 'linear' })
      .onfinish = () => item.remove()
  }
}
