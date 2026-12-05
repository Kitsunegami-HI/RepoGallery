// WebSocket session with the backend (docs/PROTOCOL.md).
// Timeline markers (sentence / ui.command / audio.end) are deferred through AudioEngine.mark
// so subtitles, expressions and camera moves line up with the voice.
import type { AudioEngine } from '../contracts'
import type { ClientMessage, ExhibitCard, GuideStatus, LiveProgress, Mode, ServerMessage, ShowState, UiCommand } from '../types'

export interface SessionHandlers {
  onConnection?: (connected: boolean) => void
  /** A connection attempt was refused before it opened (server down, or no longer signed in). */
  onConnectFailed?: () => void
  onReady?: (guideName: string) => void
  onStatus?: (state: GuideStatus) => void
  onTranscriptUser?: (text: string) => void
  onDelta?: (text: string) => void
  onMessageEnd?: (text: string) => void
  /** Fired on the audio timeline. */
  onSentence?: (text: string, emotion: string | null, seq: number) => void
  /** Fired on the audio timeline. */
  onUiCommand?: (cmd: UiCommand) => void
  /** Fired on the audio timeline (playback of the turn finished). */
  onAudioEnd?: () => void
  onShowState?: (state: ShowState) => void
  onError?: (code: string, message: string) => void
  /** Live add (immediate, not on the audio timeline): a repository is becoming an exhibit. */
  onExhibitPending?: (id: string, repo: string, title: string) => void
  onExhibitProgress?: (id: string, progress: LiveProgress) => void
  onExhibitAdded?: (card: ExhibitCard) => void
  onExhibitFailed?: (id: string, message: string) => void
  onExhibitRemoved?: (id: string) => void
}

/** Minimal fake server used by ?mock=1. */
export interface MockServer {
  handle(msg: ClientMessage | ArrayBuffer, emit: (msg: ServerMessage) => void): void
}

export interface SessionOptions {
  mode: Mode
  lang?: string
  handlers: SessionHandlers
  mock?: MockServer
  url?: string
}

const TURN_SCOPED = new Set(['sentence', 'ui.command', 'audio.end', 'message.delta', 'message.end'])

export class Session {
  private ws: WebSocket | null = null
  private engine: AudioEngine | null = null
  private retry = 0
  private retryTimer = 0
  private closed = false
  private _connected = false
  private readonly opts: SessionOptions
  // Stale-turn gate: every server message carries `turn`. After interrupt() everything from
  // turns < minTurn is dropped — sentences, commands, and the binary audio that follows them.
  private lastTurn = 0
  private minTurn = 0
  private audioTurn = 0

  constructor(opts: SessionOptions) {
    this.opts = opts
  }

  get connected(): boolean { return this._connected }

  attachEngine(engine: AudioEngine | null): void { this.engine = engine }

  connect(): void {
    this.closed = false
    if (this.opts.mock) {
      this.setConnected(true)
      this.sendHello()
      return
    }
    const url = this.opts.url ?? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    }
    catch (e) {
      console.warn('[session] connect failed', e)
      this.scheduleReconnect()
      return
    }
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    let opened = false
    ws.onopen = () => {
      opened = true
      this.retry = 0
      this.setConnected(true)
      this.sendHello()
    }
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let msg: ServerMessage & { turn?: number }
        try { msg = JSON.parse(ev.data) as ServerMessage & { turn?: number } }
        catch { return }
        if (typeof msg.turn === 'number') {
          this.lastTurn = Math.max(this.lastTurn, msg.turn)
          if (msg.turn < this.minTurn && TURN_SCOPED.has(msg.type)) return
          if (msg.type === 'sentence') this.audioTurn = msg.turn
        }
        this.dispatch(msg)
      }
      else if (ev.data instanceof ArrayBuffer) {
        if (this.audioTurn < this.minTurn) return // audio of an interrupted turn still in flight
        this.engine?.appendChunk(ev.data)
      }
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.setConnected(false)
      this.opts.handlers.onStatus?.('idle')
      // refused before it opened: the server may be down — or the login expired (protect: site)
      if (!opened) this.opts.handlers.onConnectFailed?.()
      if (!this.closed) this.scheduleReconnect()
    }
    ws.onerror = () => { /* onclose follows */ }
  }

  close(): void {
    this.closed = true
    clearTimeout(this.retryTimer)
    this.ws?.close()
    this.ws = null
    this.setConnected(false)
  }

  send(msg: ClientMessage): boolean {
    if (this.opts.mock) {
      this.opts.mock.handle(msg, m => this.dispatch(m))
      return true
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(msg))
    return true
  }

  greet(): void { this.send({ type: 'greet' }) }
  visit(exhibitId: string): void { this.send({ type: 'visit', exhibit_id: exhibitId }) }
  text(text: string): void { if (text.trim()) this.send({ type: 'text', text: text.trim() }) }
  cue(action: 'go' | 'next' | 'prev' | 'goto', index?: number): void {
    this.send(index === undefined ? { type: 'cue', action } : { type: 'cue', action, index })
  }

  demoClosed(exhibitId: string): void { this.send({ type: 'demo.closed', exhibit_id: exhibitId }) }
  /** Owner only (the server accepts it from this machine): add a repository live. */
  addExhibit(repo: string): boolean { return !!repo.trim() && this.send({ type: 'exhibit.add', repo: repo.trim() }) }
  /** Owner only: remove every live-added exhibit (rehearsal reset). */
  resetAdded(): boolean { return this.send({ type: 'exhibit.reset' }) }

  /** Barge-in: silence the guide locally right away and tell the server. */
  interrupt(): void {
    this.minTurn = this.lastTurn + 1
    this.engine?.cut()
    this.send({ type: 'interrupt' })
  }

  /** One utterance: a single binary frame followed by audio.end. */
  sendAudio(wav: ArrayBuffer): boolean {
    if (this.opts.mock) {
      this.opts.mock.handle(wav, m => this.dispatch(m))
      this.send({ type: 'audio.end' })
      return true
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    this.ws.send(wav)
    this.ws.send(JSON.stringify({ type: 'audio.end' } satisfies ClientMessage))
    return true
  }

  /** Mock mode feeds audio-less timelines through here as well. */
  private onTimeline(fn: () => void): void {
    if (this.engine) this.engine.mark(fn)
    else fn()
  }

  private dispatch(msg: ServerMessage): void {
    const h = this.opts.handlers
    switch (msg.type) {
      case 'ready': h.onReady?.(msg.guide_name); break
      case 'status': h.onStatus?.(msg.state); break
      case 'transcript.user': h.onTranscriptUser?.(msg.text); break
      case 'message.delta': h.onDelta?.(msg.text); break
      case 'message.end': h.onMessageEnd?.(msg.text); break
      case 'sentence': {
        const { text, emotion, seq } = msg
        this.onTimeline(() => h.onSentence?.(text, emotion, seq))
        break
      }
      case 'ui.command': {
        const { type: _t, ...cmd } = msg
        this.onTimeline(() => h.onUiCommand?.(cmd as UiCommand))
        break
      }
      case 'audio.end': this.onTimeline(() => h.onAudioEnd?.()); break
      case 'show.state': {
        const { type: _t, ...state } = msg
        h.onShowState?.(state as ShowState)
        break
      }
      case 'error': h.onError?.(msg.code, msg.message); break
      case 'exhibit.pending': h.onExhibitPending?.(msg.id, msg.repo, msg.title); break
      case 'exhibit.progress': {
        const { type: _t, id, ...progress } = msg as typeof msg & { turn?: number }
        delete (progress as { turn?: number }).turn
        h.onExhibitProgress?.(id, progress as LiveProgress)
        break
      }
      case 'exhibit.added': h.onExhibitAdded?.(msg.exhibit); break
      case 'exhibit.failed': h.onExhibitFailed?.(msg.id, msg.message); break
      case 'exhibit.removed': h.onExhibitRemoved?.(msg.id); break
    }
  }

  private sendHello(): void {
    this.send({ type: 'hello', mode: this.opts.mode, lang: this.opts.lang })
  }

  private setConnected(v: boolean): void {
    if (this._connected === v) return
    this._connected = v
    this.opts.handlers.onConnection?.(v)
  }

  private scheduleReconnect(): void {
    clearTimeout(this.retryTimer)
    const delay = Math.min(8000, 500 * 2 ** this.retry) * (0.8 + Math.random() * 0.4)
    this.retry++
    this.retryTimer = window.setTimeout(() => this.connect(), delay)
  }
}
