// Guide voice playback: streamed mp3 chunks -> one MSE SourceBuffer on a persistent <audio>,
// routed through Web Audio (speakers + analysis tap). Timeline marks sync UI events with the voice.
// Ported from companion stage-ui core-session.ts (MSE player).
import type { AudioEngine } from '../contracts'

type QueueItem = { kind: 'chunk', data: ArrayBuffer, retried?: boolean } | { kind: 'mark', fn: () => void }
interface PendingMark { t: number, fn: () => void }

const MSE_MIME = 'audio/mpeg'
const MARK_EPS = 0.03 // s: fire a mark this early
const KEEP_PLAYED = 10 // s of played audio kept in the buffer
const STALL_MS = 350 // no progress for this long = stalled
const ADVANCE_MS = 300 // currentTime moved within this window = advancing

/** Must be called inside a user gesture handler (click / key). */
export async function createAudioEngine(): Promise<AudioEngine> {
  const ctx = new AudioContext({ latencyHint: 'interactive' })
  const resumed = ctx.resume().catch(() => {})
  const mse = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(MSE_MIME)
  const engine = mse ? new MseEngine(ctx) : new DecodeEngine(ctx)
  if (!mse)
    console.warn('[audio] MSE audio/mpeg unsupported; using decodeAudioData fallback')
  await Promise.race([resumed, new Promise(r => setTimeout(r, 500))])
  return engine
}

function safeCall(fn: () => void): void {
  try {
    fn()
  }
  catch (err) {
    console.error('[audio] mark callback failed', err)
  }
}

abstract class EngineBase {
  readonly ctx: AudioContext
  readonly tap: GainNode
  onSpeakingChange: ((speaking: boolean) => void) | null = null
  private _speaking = false

  constructor(ctx: AudioContext) {
    this.ctx = ctx
    this.tap = ctx.createGain() // analysis only, never connected to destination
  }

  get speaking(): boolean {
    return this._speaking
  }

  protected setSpeaking(v: boolean): void {
    if (v === this._speaking)
      return
    this._speaking = v
    this.onSpeakingChange?.(v)
  }

  protected wakeContext(): void {
    if (this.ctx.state === 'suspended')
      void this.ctx.resume().catch(() => {})
  }
}

// ── MSE path ─────────────────────────────────────────────────────

class MseEngine extends EngineBase implements AudioEngine {
  private el: HTMLAudioElement
  private ms: MediaSource
  private sb: SourceBuffer | null = null
  private queue: QueueItem[] = []
  private marks: PendingMark[] = []
  private seekAfterUpdate = false
  private playPending = false
  private blocked = false // autoplay refused: marks must not wait for audio
  private lastTime = 0
  private lastAdvanceAt = 0
  private lastAppendAt = 0

  constructor(ctx: AudioContext) {
    super(ctx)
    this.el = new Audio()
    this.el.preload = 'auto'
    const src = ctx.createMediaElementSource(this.el)
    src.connect(ctx.destination)
    src.connect(this.tap)

    this.ms = new MediaSource()
    this.ms.addEventListener('sourceopen', () => this.onSourceOpen(), { once: true })
    this.el.src = URL.createObjectURL(this.ms)
    this.el.addEventListener('playing', () => {
      this.blocked = false
    })
    // Unlock the element while we are still inside the user gesture.
    this.tryPlay()
  }

  private onSourceOpen(): void {
    try {
      const sb = this.ms.addSourceBuffer(MSE_MIME)
      // Each turn's mp3 restarts its timestamps; 'sequence' appends contiguously anyway.
      sb.mode = 'sequence'
      sb.addEventListener('updateend', () => this.onUpdateEnd())
      this.sb = sb
    }
    catch (err) {
      console.error('[audio] addSourceBuffer failed', err)
    }
    this.pump()
  }

  private onUpdateEnd(): void {
    if (this.seekAfterUpdate) {
      this.seekAfterUpdate = false
      this.seekToEnd()
    }
    this.pump()
    if (this.sb && !this.sb.updating && this.queue.length === 0)
      this.evictPlayed(KEEP_PLAYED)
  }

  private bufferedEnd(): number {
    const sb = this.sb
    if (!sb)
      return 0
    try {
      const b = sb.buffered
      return b.length ? b.end(b.length - 1) : 0
    }
    catch {
      return 0
    }
  }

  /** Serial append; marks at the head capture the buffered end once all earlier chunks are in. */
  private pump(): void {
    const sb = this.sb
    if (sb?.updating)
      return
    while (this.queue.length) {
      const item = this.queue[0]
      if (item.kind === 'mark') {
        this.queue.shift()
        this.marks.push({ t: this.bufferedEnd(), fn: item.fn })
        continue
      }
      if (!sb || this.ms.readyState !== 'open')
        return
      this.queue.shift()
      try {
        sb.appendBuffer(item.data)
        return // continue on 'updateend'
      }
      catch (err) {
        if ((err as DOMException)?.name === 'QuotaExceededError' && !item.retried) {
          this.queue.unshift({ ...item, retried: true })
          if (!this.evictPlayed(1))
            this.queue.shift() // nothing to evict: drop it
          else
            return // retry after the removal's 'updateend'
        }
        // otherwise drop this fragment; playback continues
      }
    }
  }

  /** Remove audio played more than `keep` s ago. Returns true if a removal started. */
  private evictPlayed(keep: number): boolean {
    const sb = this.sb
    if (!sb || sb.updating)
      return false
    try {
      if (!sb.buffered.length)
        return false
      const start = sb.buffered.start(0)
      const until = this.el.currentTime - keep
      if (until > start + 1) {
        sb.remove(start, until)
        return true
      }
    }
    catch {}
    return false
  }

  private seekToEnd(): void {
    const end = this.bufferedEnd()
    if (end > this.el.currentTime) {
      try {
        this.el.currentTime = end
      }
      catch {}
    }
    this.lastTime = this.el.currentTime
  }

  private tryPlay(): void {
    if (this.playPending || !this.el.paused)
      return
    this.playPending = true
    this.el.play()
      .then(() => {
        this.blocked = false
      })
      .catch((err: DOMException) => {
        if (err?.name === 'NotAllowedError') {
          this.blocked = true
          console.warn('[audio] playback blocked by autoplay policy; call createAudioEngine() in a click handler')
        }
      })
      .finally(() => {
        this.playPending = false
      })
  }

  private hasQueuedChunks(): boolean {
    return this.queue.some(i => i.kind === 'chunk')
  }

  appendChunk(chunk: ArrayBuffer): void {
    if (!chunk.byteLength)
      return
    this.queue.push({ kind: 'chunk', data: chunk })
    this.lastAppendAt = performance.now()
    this.pump()
    this.wakeContext()
    this.tryPlay()
  }

  mark(fn: () => void): void {
    this.queue.push({ kind: 'mark', fn })
    this.pump()
  }

  cut(): void {
    this.queue.length = 0
    this.marks.length = 0
    const sb = this.sb
    if (sb?.updating) {
      try {
        sb.abort() // aborts an in-flight append (throws during remove())
      }
      catch {}
    }
    if (sb?.updating)
      this.seekAfterUpdate = true
    else
      this.seekToEnd()
    this.lastAdvanceAt = 0
    this.setSpeaking(false)
  }

  tick(): void {
    const now = performance.now()
    const ct = this.el.currentTime
    if (ct !== this.lastTime) {
      if (ct > this.lastTime)
        this.lastAdvanceAt = now
      this.lastTime = ct
    }
    const end = this.bufferedEnd()
    const ahead = end - ct
    const advancing = !this.el.paused && ahead > 0.02 && now - this.lastAdvanceAt < ADVANCE_MS

    if (this.marks.length) {
      // Playback stuck at (or near) the end of data: whatever was marked has been played.
      const idleSince = Math.max(this.lastAdvanceAt, this.lastAppendAt)
      const stalled = this.blocked
        || (!advancing && ahead < 0.35 && now - idleSince > STALL_MS && !this.hasQueuedChunks() && !this.sb?.updating)
      while (this.marks.length && (stalled || ct >= this.marks[0].t - MARK_EPS))
        safeCall(this.marks.shift()!.fn)
    }

    this.setSpeaking(advancing)
    if (this.el.paused && ahead > 0.05 && !this.blocked)
      this.tryPlay()
  }
}

// ── decodeAudioData fallback (no MSE audio/mpeg) ─────────────────

class DecodeEngine extends EngineBase implements AudioEngine {
  private out: GainNode
  private group: ArrayBuffer[] = []
  private chain: Promise<void> = Promise.resolve()
  private nextStart = 0
  private marks: PendingMark[] = []
  private sources = new Set<AudioBufferSourceNode>()
  private gen = 0
  private lastAppendAt = 0

  constructor(ctx: AudioContext) {
    super(ctx)
    this.out = ctx.createGain()
    this.out.connect(ctx.destination)
    this.out.connect(this.tap)
  }

  /** Decode the chunks collected since the last mark and schedule them back to back. */
  private flush(): void {
    if (!this.group.length)
      return
    const parts = this.group
    this.group = []
    const total = parts.reduce((n, p) => n + p.byteLength, 0)
    const data = new Uint8Array(total)
    let off = 0
    for (const p of parts) {
      data.set(new Uint8Array(p), off)
      off += p.byteLength
    }
    const gen = this.gen
    this.chain = this.chain.then(async () => {
      const buf = await this.ctx.decodeAudioData(data.buffer).catch(() => null)
      if (gen !== this.gen || !buf)
        return
      const src = this.ctx.createBufferSource()
      src.buffer = buf
      src.connect(this.out)
      const start = Math.max(this.ctx.currentTime + 0.02, this.nextStart)
      src.start(start)
      this.nextStart = start + buf.duration
      this.sources.add(src)
      src.onended = () => this.sources.delete(src)
    })
  }

  appendChunk(chunk: ArrayBuffer): void {
    if (!chunk.byteLength)
      return
    this.group.push(chunk.slice(0))
    this.lastAppendAt = performance.now()
    this.wakeContext()
  }

  mark(fn: () => void): void {
    this.flush()
    const gen = this.gen
    this.chain = this.chain.then(() => {
      if (gen === this.gen)
        this.marks.push({ t: this.nextStart, fn })
    })
  }

  cut(): void {
    this.gen++
    this.group = []
    this.marks.length = 0
    for (const s of this.sources) {
      try {
        s.stop()
      }
      catch {}
    }
    this.sources.clear()
    this.nextStart = this.ctx.currentTime
    this.chain = Promise.resolve()
    this.setSpeaking(false)
  }

  tick(): void {
    // Trailing audio with no following mark: flush after a short quiet gap.
    if (this.group.length && performance.now() - this.lastAppendAt > 250)
      this.flush()
    const now = this.ctx.currentTime
    while (this.marks.length && now >= this.marks[0].t - MARK_EPS)
      safeCall(this.marks.shift()!.fn)
    this.setSpeaking(this.sources.size > 0 && now < this.nextStart - 0.02)
  }
}
