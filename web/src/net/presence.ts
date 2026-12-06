// Visitors in the hall (/ws/presence, PROTOCOL.md). This page reports where it stands once it has
// entered; until then (and always on the presentation stage) it only watches and counts.
import type { Comment, PresenceMessage, VisitorInfo } from '../types'

export interface PresenceHandlers {
  /** Everyone currently in the hall (on connect / reconnect; [] when the connection drops). */
  onReset(peers: VisitorInfo[]): void
  onJoin(peer: VisitorInfo): void
  onMove(id: string, at: string | null): void
  onBusy(id: string, on: boolean): void
  onLeave(id: string): void
  /** Another visitor's comment (danmaku). */
  onSay?(c: Comment): void
}

export interface PresenceSource {
  /** Appear in the hall at a station (null = the entrance). */
  setStation(at: string | null): void
  setBusy(on: boolean): void
  /** Send a comment to everyone else; false when it cannot go now (not in the hall / offline). */
  say(text: string): boolean
  close(): void
}

/** Talking stops between sentences for a moment: only report "not busy" once it has lasted. */
const IDLE_AFTER_MS = 1500

export class PresenceLink implements PresenceSource {
  private ws: WebSocket | null = null
  private at: string | null | undefined = undefined // undefined: not shown (watching only)
  private busy = false
  private sentBusy = false
  private idleTimer = 0
  private retry = 0
  private timer = 0
  private closed = false

  constructor(private readonly h: PresenceHandlers) {
    this.connect()
  }

  setStation(at: string | null): void {
    if (at === this.at) return
    this.at = at
    this.send({ type: 'at', at })
    if (this.busy && !this.sentBusy) this.flushBusy()
  }

  setBusy(on: boolean): void {
    if (on === this.busy) return
    this.busy = on
    window.clearTimeout(this.idleTimer)
    if (on) this.flushBusy()
    else this.idleTimer = window.setTimeout(() => this.flushBusy(), IDLE_AFTER_MS)
  }

  say(text: string): boolean {
    return this.at !== undefined && this.send({ type: 'say', text })
  }

  close(): void {
    this.closed = true
    window.clearTimeout(this.timer)
    window.clearTimeout(this.idleTimer)
    this.ws?.close()
    this.ws = null
  }

  private flushBusy(): void {
    if (this.at === undefined || this.busy === this.sentBusy) return
    if (this.send({ type: 'busy', on: this.busy })) this.sentBusy = this.busy
  }

  private send(msg: object): boolean {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(msg))
      return true
    }
    catch {
      return false
    }
  }

  private connect(): void {
    if (this.closed) return
    let ws: WebSocket
    try {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/presence`)
    }
    catch {
      this.schedule()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      this.retry = 0
      this.sentBusy = false
      if (this.at !== undefined) {
        this.send({ type: 'at', at: this.at })
        this.flushBusy()
      }
    }
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return
      let msg: PresenceMessage
      try { msg = JSON.parse(ev.data) as PresenceMessage }
      catch { return }
      switch (msg.type) {
        case 'hello': this.h.onReset(Array.isArray(msg.peers) ? msg.peers : []); break
        case 'join': this.h.onJoin(msg); break
        case 'move': this.h.onMove(msg.id, msg.at); break
        case 'busy': this.h.onBusy(msg.id, msg.on); break
        case 'leave': this.h.onLeave(msg.id); break
        case 'say': if (typeof msg.text === 'string') this.h.onSay?.(msg); break
      }
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.h.onReset([]) // stale figures would stand there forever
      this.schedule()
    }
    ws.onerror = () => { /* onclose follows */ }
  }

  private schedule(): void {
    if (this.closed) return
    // optional decoration: retry patiently (refused when full / logged out / turned off)
    this.timer = window.setTimeout(() => this.connect(), Math.min(30_000, 1000 * 2 ** this.retry++))
  }
}

/** ?mock=1: a few made-up visitors strolling between stations (UI work without the backend). */
export function mockVisitors(h: PresenceHandlers, stations: () => (string | null)[]): PresenceSource {
  const names = ['審査員', 'ゲスト', 'Mika', '山田', 'Alex']
  const peers: VisitorInfo[] = names.map((name, i) => ({ id: `mock${i}`, no: i + 1, name, host: i === 4, at: null, busy: false }))
  const pick = () => {
    const list = stations()
    return list[Math.floor(Math.random() * list.length)] ?? null
  }
  window.setTimeout(() => {
    peers.forEach((p) => { p.at = pick() })
    h.onReset(peers.slice(0, 3).map(p => ({ ...p })))
  }, 600)
  let joined = 3
  const lines = ['すごい！', 'この美術館おしゃれ', '888888', '琴葉さんの声きれい', 'コードまで読めるの強い', 'StarbloomOrchestra 気になる',
    'ライブ追加すごかった', 'こんばんは〜', '入口の招待状かわいい', 'どうやって作ったんだろう']
  const chatter = window.setInterval(() => {
    const p = peers[Math.floor(Math.random() * joined)]
    h.onSay?.({ id: p.id, name: p.name, host: p.host, text: lines[Math.floor(Math.random() * lines.length)] })
  }, 2300)
  const tick = window.setInterval(() => {
    const r = Math.random()
    if (joined < peers.length && r < 0.15) {
      h.onJoin({ ...peers[joined++] })
      return
    }
    const p = peers[Math.floor(Math.random() * joined)]
    if (r < 0.6) h.onMove(p.id, (p.at = pick()))
    else h.onBusy(p.id, (p.busy = !p.busy))
  }, 2600)
  return {
    setStation: () => undefined,
    setBusy: () => undefined,
    say: () => true,
    close: () => { window.clearInterval(tick); window.clearInterval(chatter) },
  }
}
