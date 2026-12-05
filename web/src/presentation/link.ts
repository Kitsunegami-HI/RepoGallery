// Presenter console <-> stage window (PROTOCOL.md "Presentation control").
// Same browser: BroadcastChannel — instant, and it keeps working while the server is away.
// Another device (the console on a phone, through a tunnel or on Colab): the server relays the same
// messages over /ws/show (owner only). Every message is sent both ways with an id, and a message that
// arrives twice (same browser + relay) is handled once.
import type { ShowChannelMessage } from '../types'

export const SHOW_CHANNEL = 'repogallery-show'

/** off: not used (mock) · connecting · open · closed: retrying (server away, or it refused us) */
export type RelayState = 'off' | 'connecting' | 'open' | 'closed'

type Wire = ShowChannelMessage & { mid?: string }

export interface ShowLinkOptions {
  /** Same-browser channel (default on). `?link=relay` on a page turns it off, to try the relay alone. */
  broadcast?: boolean
  /** Server relay (default on; off for mock pages). */
  relay?: boolean
  onMessage: (msg: ShowChannelMessage) => void
  /** The relay (re)connected: say hello / claim again so the other side catches up. */
  onRelayOpen?: () => void
  onRelayChange?: (state: RelayState) => void
  /** A connection closed before it opened: the server is away — or refused us (the login ended).
   *  Browsers hide the reason (always code 1006), so the page asks /api/me itself. */
  onConnectFailed?: () => void
}

export class ShowLink {
  private bc: BroadcastChannel | null = null
  private ws: WebSocket | null = null
  private readonly seen = new Set<string>()
  private readonly order: string[] = []
  private retry = 0
  private timer = 0
  private closed = false
  private _relay: RelayState = 'off'
  private readonly o: ShowLinkOptions

  constructor(opts: ShowLinkOptions) {
    this.o = opts
    if (opts.broadcast !== false) {
      try {
        this.bc = new BroadcastChannel(SHOW_CHANNEL)
        this.bc.onmessage = ev => this.receive(ev.data)
      }
      catch {
        this.bc = null // unsupported: relay only
      }
    }
    if (opts.relay !== false && typeof WebSocket !== 'undefined') this.connect()
  }

  get relay(): RelayState { return this._relay }

  /** Sent over every path that is up; never queued (a command must not fire late after a reconnect). */
  send(msg: ShowChannelMessage): void {
    const wire: Wire = { ...msg, mid: newId() }
    this.remember(wire.mid!)
    try { this.bc?.postMessage(wire) }
    catch { /* channel closed */ }
    const ws = this.ws
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(wire)) }
      catch { /* closing */ }
    }
  }

  close(): void {
    this.closed = true
    window.clearTimeout(this.timer)
    this.bc?.close()
    this.bc = null
    this.ws?.close()
    this.ws = null
    this.setRelay('off')
  }

  private receive(data: unknown): void {
    if (!data || typeof data !== 'object') return
    const msg = data as Wire
    if (typeof msg.mid === 'string') {
      if (this.seen.has(msg.mid)) return
      this.remember(msg.mid)
    }
    this.o.onMessage(msg)
  }

  private remember(id: string): void {
    this.seen.add(id)
    this.order.push(id)
    if (this.order.length > 512) this.seen.delete(this.order.shift()!)
  }

  private connect(): void {
    if (this.closed) return
    this.setRelay('connecting')
    let ws: WebSocket
    try {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/show`)
    }
    catch {
      this.schedule()
      return
    }
    this.ws = ws
    let opened = false
    ws.onopen = () => {
      opened = true
      this.retry = 0
      this.setRelay('open')
      this.o.onRelayOpen?.()
    }
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return
      let msg: unknown
      try { msg = JSON.parse(ev.data) }
      catch { return }
      this.receive(msg)
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.setRelay('closed')
      if (!opened) this.o.onConnectFailed?.()
      this.schedule()
    }
    ws.onerror = () => { /* onclose follows */ }
  }

  private schedule(): void {
    if (this.closed) return
    this.timer = window.setTimeout(() => this.connect(), Math.min(10_000, 500 * 2 ** this.retry++))
  }

  private setRelay(s: RelayState): void {
    if (s === this._relay) return
    this._relay = s
    this.o.onRelayChange?.(s)
  }
}

function newId(): string {
  try { return crypto.randomUUID() }
  catch { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}` }
}
