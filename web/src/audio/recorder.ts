// Microphone capture -> 16 kHz mono 16-bit WAV. Push to talk (start/stop), or tap to talk:
// autoStop() reports when the speaker has finished (endpoint.ts), judged from the first block.
import type { Recorder } from '../contracts'

import { Endpointer } from './endpoint'
import { concatFloat32, encodeWAV, resample } from './wav'

const TARGET_RATE = 16000
const MIN_SECONDS = 0.3
const SILENCE_RMS = 0.01 // loudest ~40 ms block below this = nothing said
const BLOCK = 2048

const CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
}

// Batches 128-frame render quanta into BLOCK-sized messages; 'flush' posts the remainder.
const WORKLET_SRC = `
class RgCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buf = new Float32Array(${BLOCK})
    this.n = 0
    this.on = true
    this.port.onmessage = (e) => {
      if (e.data === 'flush') {
        this.port.postMessage({ pcm: this.buf.slice(0, this.n), final: true })
        this.n = 0
        this.on = false
      }
    }
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch && this.on) {
      let i = 0
      while (i < ch.length) {
        const k = Math.min(ch.length - i, this.buf.length - this.n)
        this.buf.set(ch.subarray(i, i + k), this.n)
        this.n += k
        i += k
        if (this.n === this.buf.length) {
          this.port.postMessage({ pcm: this.buf.slice(0), final: false })
          this.n = 0
        }
      }
    }
    return this.on
  }
}
registerProcessor('rg-capture', RgCapture)
`

interface Session {
  stream: MediaStream
  source: MediaStreamAudioSourceNode
  node: AudioWorkletNode | ScriptProcessorNode
  sink: GainNode
  chunks: Float32Array[]
  finalWaiter: (() => void) | null
}

class MicRecorder implements Recorder {
  private ctx: AudioContext | null = null
  private workletReady: Promise<boolean> | null = null
  private session: Session | null = null
  private starting: Promise<void> | null = null
  private cancelled = false
  private _recording = false
  private lvl = 0
  private maxBlockRms = 0
  private endpoint = new Endpointer()
  private onAuto: ((reason: 'end' | 'no-speech') => void) | null = null
  private ended: 'end' | 'no-speech' | null = null

  get recording(): boolean {
    return this._recording
  }

  level(): number {
    return this._recording ? this.lvl : 0
  }

  async prepare(): Promise<void> {
    const s = await navigator.mediaDevices.getUserMedia(CONSTRAINTS)
    s.getTracks().forEach(t => t.stop())
    this.ensureContext()
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' })
      const ctx = this.ctx
      this.workletReady = ctx.audioWorklet
        ? (async () => {
            const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'text/javascript' }))
            try {
              await ctx.audioWorklet.addModule(url)
              return true
            }
            catch (err) {
              console.warn('[recorder] AudioWorklet unavailable, using ScriptProcessor', err)
              return false
            }
            finally {
              URL.revokeObjectURL(url)
            }
          })()
        : Promise.resolve(false)
    }
    return this.ctx
  }

  start(): Promise<void> {
    if (this._recording || this.starting)
      return this.starting ?? Promise.resolve()
    this._recording = true
    this.cancelled = false
    this.lvl = 0
    this.maxBlockRms = 0
    this.endpoint = new Endpointer()
    this.onAuto = null
    this.ended = null
    this.starting = this.doStart().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async doStart(): Promise<void> {
    const ctx = this.ensureContext()
    const resumed = ctx.resume().catch(() => {}) // still inside the key/click gesture
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia(CONSTRAINTS)
    }
    catch (err) {
      this._recording = false
      throw err
    }
    const useWorklet = await this.workletReady!
    await resumed
    if (this.cancelled) {
      stream.getTracks().forEach(t => t.stop())
      return
    }

    const source = ctx.createMediaStreamSource(stream)
    const sink = ctx.createGain()
    sink.gain.value = 0 // keeps the capture node pulled without audible output
    sink.connect(ctx.destination)
    const session: Session = { stream, source, node: null!, sink, chunks: [], finalWaiter: null }

    if (useWorklet) {
      const node = new AudioWorkletNode(ctx, 'rg-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 })
      node.port.onmessage = (e: MessageEvent<{ pcm: Float32Array, final: boolean }>) => {
        this.onPcm(session, e.data.pcm)
        if (e.data.final)
          session.finalWaiter?.()
      }
      session.node = node
    }
    else {
      const sp = ctx.createScriptProcessor(BLOCK, 1, 1)
      sp.onaudioprocess = e => this.onPcm(session, e.inputBuffer.getChannelData(0).slice())
      session.node = sp
    }
    source.connect(session.node)
    session.node.connect(sink)
    this.session = session
  }

  private onPcm(session: Session, pcm: Float32Array): void {
    if (!pcm.length)
      return
    session.chunks.push(pcm)
    let sum = 0
    for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i]
    const rms = Math.sqrt(sum / pcm.length)
    if (rms > this.maxBlockRms)
      this.maxBlockRms = rms
    const target = Math.min(1, rms * 6)
    this.lvl = target > this.lvl ? target : this.lvl * 0.7 + target * 0.3
    const ev = this.endpoint.push(rms, (pcm.length / (this.ctx?.sampleRate ?? 48000)) * 1000)
    if (ev !== 'none') {
      this.ended = ev
      const cb = this.onAuto
      this.onAuto = null
      if (cb) queueMicrotask(() => cb(ev))
    }
  }

  autoStop(cb: (reason: 'end' | 'no-speech') => void): void {
    if (!this._recording) return
    const ended = this.ended
    if (ended) queueMicrotask(() => cb(ended)) // already decided (e.g. while the button was still held)
    else this.onAuto = cb
  }

  async stop(): Promise<ArrayBuffer | null> {
    if (this.starting) {
      try {
        await this.starting
      }
      catch {
        return null
      }
    }
    const session = this.session
    if (!session || !this._recording) {
      this.teardown()
      return null
    }
    // Collect the worklet's partial last block.
    if (session.node instanceof AudioWorkletNode) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 200)
        session.finalWaiter = () => {
          clearTimeout(timer)
          resolve()
        }
        ;(session.node as AudioWorkletNode).port.postMessage('flush')
      })
    }
    const rate = this.ctx!.sampleRate
    const silent = this.maxBlockRms < SILENCE_RMS
    const pcm = concatFloat32(session.chunks)
    this.teardown()

    if (pcm.length < MIN_SECONDS * rate || silent)
      return null
    const out = await resample(pcm, rate, TARGET_RATE)
    return encodeWAV(out, TARGET_RATE)
  }

  cancel(): void {
    this.cancelled = true
    this.teardown()
  }

  private teardown(): void {
    const s = this.session
    this.session = null
    this._recording = false
    this.lvl = 0
    this.onAuto = null
    if (!s)
      return
    try {
      s.source.disconnect()
      s.node.disconnect()
      s.sink.disconnect()
    }
    catch {}
    if (s.node instanceof AudioWorkletNode) {
      s.node.port.onmessage = null
      s.node.port.postMessage('flush') // ends process() -> node can be collected
    }
    else {
      s.node.onaudioprocess = null
    }
    s.stream.getTracks().forEach(t => t.stop()) // turns the browser mic indicator off
    void this.ctx?.suspend().catch(() => {})
  }
}

export function createRecorder(): Recorder {
  return new MicRecorder()
}
