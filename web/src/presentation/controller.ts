// Presentation mode: key map (PROTOCOL.md), presenter recording and the bridge to the
// presenter console (same browser: BroadcastChannel; another device: the server relay — link.ts).
import type { Recorder } from '../contracts'
import type { Session } from '../net/session'
import type { GuideStatus, LiveStatus, ShowChannelMessage, ShowState } from '../types'
import { ShowLink } from './link'

export { SHOW_CHANNEL } from './link'

export interface ControllerDeps {
  session: Session
  recorder: Recorder | null
  /** Presenter mic allowed (modes.presentation.mic !== 'off'). */
  micEnabled: boolean
  /** Server relay for a console on another device (off on mock pages). */
  relay?: boolean
  /** Same-browser channel (`?link=relay` turns it off to try the relay alone). */
  broadcast?: boolean
  onRecording?: (on: boolean) => void
  onInterrupt?: () => void
  onNotice?: (msg: string) => void
  /** Comments drifting across the stage (danmaku.on_stage); the console and the D key turn them off. */
  danmaku?: { readonly on: boolean, setOn(on: boolean): void } | null
}

export type AdvanceAction = 'stop-and-send' | 'record' | 'go' | 'none'

/** What "advance" does in a given state (shared with the presenter console for its button label). */
export function advanceAction(show: ShowState | null, recording: boolean, micEnabled: boolean): AdvanceAction {
  if (recording) return 'stop-and-send'
  if (!show || !show.beat || show.index >= show.total || show.running) return 'none'
  if (show.beat.lead === 'presenter' && micEnabled) return 'record'
  return 'go'
}

/** Key → command, or null. Shared by the stage window and the console. */
export function keyToCommand(e: KeyboardEvent): 'advance' | 'prev' | 'interrupt' | null {
  switch (e.key) {
    case 'PageDown':
    case 'ArrowRight':
    case ' ':
      return 'advance'
    case 'PageUp':
    case 'ArrowLeft':
      return 'prev'
    case 'Escape':
    case '.':
    case 'b':
    case 'B':
      return 'interrupt'
  }
  return null
}

export class PresentationController {
  private show: ShowState | null = null
  private status: GuideStatus = 'idle'
  private connected = false
  private subtitle = ''
  private live: LiveStatus | null = null
  private _recording = false
  private busy = false
  private enabled = false
  /** Another stage window took over (e.g. start.cmd was run again): stay quiet. */
  private superseded = false
  private readonly instanceId = Math.random().toString(36).slice(2)
  /** When this window started obeying the console: the most recent stage wins a claim. */
  private claimAt = 0
  private readonly link: ShowLink
  private readonly d: ControllerDeps

  constructor(deps: ControllerDeps) {
    this.d = deps
    this.link = new ShowLink({
      broadcast: deps.broadcast,
      relay: deps.relay,
      onMessage: msg => this.onChannel(msg),
      // a console on another device joined, or the relay came back: re-assert this window, send the state
      onRelayOpen: () => {
        if (this.enabled) this.claim()
        this.broadcast()
      },
    })
    window.addEventListener('keydown', (e) => {
      if (!this.enabled || e.repeat) return
      const t = e.target
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return
      if ((e.key === 'd' || e.key === 'D') && this.d.danmaku) {
        e.preventDefault()
        this.run('danmaku', undefined, undefined, !this.d.danmaku.on)
        return
      }
      const cmd = keyToCommand(e)
      if (!cmd) return
      e.preventDefault()
      this.run(cmd)
    })
    this.broadcast()
  }

  get recording(): boolean { return this._recording }
  get state(): ShowState | null { return this.show }

  /** Start reacting to keys (after the stage was entered). */
  enable(): void {
    this.enabled = true
    this.superseded = false
    // only the most recently started stage window obeys the console (on any device)
    this.claimAt = Date.now()
    this.claim()
    this.broadcast()
  }

  private claim(): void {
    this.link.send({ kind: 'claim', id: this.instanceId, at: this.claimAt })
  }

  setShow(state: ShowState): void {
    this.show = state
    this.broadcast()
  }

  setStatus(s: GuideStatus): void {
    if (s === this.status) return
    this.status = s
    this.broadcast()
  }

  setConnected(v: boolean): void {
    this.connected = v
    this.broadcast()
  }

  setSubtitle(text: string): void {
    this.subtitle = text
    this.broadcast()
  }

  setLive(s: LiveStatus | null): void {
    this.live = s
    this.broadcast()
  }

  run(cmd: 'advance' | 'prev' | 'interrupt' | 'goto' | 'go' | 'say' | 'add' | 'reset-added' | 'danmaku', index?: number, text?: string, on?: boolean): void {
    switch (cmd) {
      case 'advance': void this.advance(); break
      case 'prev': this.d.session.cue('prev'); break
      case 'interrupt': this.interrupt(); break
      case 'goto': if (index !== undefined) this.d.session.cue('goto', index); break
      // fallbacks from the console when the mic misbehaves on stage
      case 'go': if (!this.show?.running) this.d.session.cue('go'); break
      case 'say': if (text?.trim() && !this.show?.running) this.d.session.text(text); break
      // live add from the console (outside a run-sheet beat), and the rehearsal reset
      case 'add': if (text?.trim()) this.d.session.addExhibit(text); break
      case 'reset-added': this.d.session.resetAdded(); break
      case 'danmaku':
        if (this.d.danmaku && typeof on === 'boolean') {
          this.d.danmaku.setOn(on)
          this.broadcast()
        }
        break
    }
  }

  async advance(): Promise<void> {
    if (this.busy) return
    const action = advanceAction(this.show, this._recording, this.d.micEnabled && !!this.d.recorder)
    const rec = this.d.recorder
    this.busy = true
    try {
      if (action === 'stop-and-send' && rec) {
        const wav = await rec.stop()
        this.setRecording(false)
        if (wav) this.d.session.sendAudio(wav)
        else this.d.onNotice?.('うまく聞き取れませんでした。もう一度どうぞ')
      }
      else if (action === 'record' && rec) {
        await rec.start()
        this.setRecording(true)
      }
      else if (action === 'go') {
        this.d.session.cue('go')
      }
    }
    catch (e) {
      console.warn('[presentation] advance failed', e)
      this.setRecording(false)
      this.d.onNotice?.('マイクが使えません。もう一度押すと琴葉が話します')
      // fall back to a guide-led run of this beat next time
      this.d.micEnabled = false
      this.broadcast()
    }
    finally {
      this.busy = false
    }
  }

  interrupt(): void {
    if (this._recording) {
      this.d.recorder?.cancel()
      this.setRecording(false)
    }
    this.d.session.interrupt()
    this.d.onInterrupt?.()
  }

  private setRecording(on: boolean): void {
    this._recording = on
    this.d.onRecording?.(on)
    this.broadcast()
  }

  private onChannel(msg: ShowChannelMessage): void {
    if (!msg || typeof msg !== 'object') return
    if (msg.kind === 'hello') {
      this.broadcast()
    }
    else if (msg.kind === 'claim' && msg.id !== this.instanceId && this.enabled) {
      // the newer window wins; an older one re-claiming (its relay reconnected) is told again
      const at = typeof msg.at === 'number' ? msg.at : Number.POSITIVE_INFINITY
      if (at > this.claimAt || (at === this.claimAt && msg.id > this.instanceId)) {
        this.enabled = false
        this.superseded = true
        this.d.onNotice?.('別のステージ画面に切り替わりました（この画面はもう操作を受け付けません）')
      }
      else {
        this.claim()
      }
    }
    else if (msg.kind === 'cmd' && this.enabled) {
      this.run(msg.cmd, msg.index, msg.text, msg.on)
    }
  }

  private broadcast(): void {
    if (this.superseded) return
    const msg: ShowChannelMessage = {
      kind: 'state',
      show: this.show,
      status: this.status,
      recording: this._recording,
      connected: this.connected && this.enabled,
      subtitle: this.subtitle,
      mic: this.d.micEnabled && !!this.d.recorder,
      live: this.live,
      danmaku: this.d.danmaku ? this.d.danmaku.on : null,
    }
    this.link.send(msg)
  }
}
