// Voice -> mouth visemes. wlipsync (MFCC phonemes) with airi's smoothing; AnalyserNode volume fallback.
// Portions Copyright (c) 2024-PRESENT Neko Ayaka (airi, MIT) — see THIRD_PARTY_NOTICES.md
import type { Profile, WLipSyncAudioNode } from 'wlipsync'
import type { Viseme } from './expressions'

type LipKey = 'A' | 'E' | 'I' | 'O' | 'U'
const RAW_KEYS = ['A', 'E', 'I', 'O', 'U', 'S'] as const
const LIP_KEYS: LipKey[] = ['A', 'E', 'I', 'O', 'U']
const TO_VISEME: Record<LipKey, Viseme> = { A: 'aa', E: 'ee', I: 'ih', O: 'oh', U: 'ou' }
const RAW_TO_LIP: Record<typeof RAW_KEYS[number], LipKey> = { A: 'A', E: 'E', I: 'I', O: 'O', U: 'U', S: 'I' }

const ATTACK = 50 // approach speed toward a new mouth shape
const RELEASE = 30 // speed when a shape fades out
const CAP = 0.7
const SILENCE_VOL = 0.04
const SILENCE_GAIN = 0.05
const IDLE_MS = 160
const OUTPUT_SCALE = 0.7

export class LipSync {
  /** Current viseme weights, read by the avatar every frame. */
  readonly weights: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }
  private smooth: Record<LipKey, number> = { A: 0, E: 0, I: 0, O: 0, U: 0 }
  private node: WLipSyncAudioNode | null = null
  private analyser: AnalyserNode | null = null
  private timeBuf: Float32Array<ArrayBuffer> | null = null
  private freqBuf: Uint8Array<ArrayBuffer> | null = null
  private tap: AudioNode | null = null
  private lastActiveAt = 0
  private env = 0

  async attach(ctx: AudioContext, tap: AudioNode): Promise<void> {
    this.detach()
    this.tap = tap
    try {
      const [{ createWLipSyncNode }, profileMod] = await Promise.all([
        import('wlipsync'),
        import('./lip-sync-profile.json'),
      ])
      const node = await createWLipSyncNode(ctx, profileMod.default as unknown as Profile)
      tap.connect(node) // analysis only; never to ctx.destination
      this.node = node
      return
    }
    catch (err) {
      console.warn('[avatar] wlipsync unavailable, using volume lip sync', err)
    }
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    analyser.smoothingTimeConstant = 0.2
    tap.connect(analyser)
    this.analyser = analyser
    this.timeBuf = new Float32Array(analyser.fftSize)
    this.freqBuf = new Uint8Array(analyser.frequencyBinCount)
  }

  detach(): void {
    const tap = this.tap
    for (const n of [this.node, this.analyser]) {
      if (n && tap) {
        try {
          tap.disconnect(n)
        }
        catch {}
      }
    }
    this.node = null
    this.analyser = null
    this.tap = null
  }

  update(dt: number): void {
    if (this.node)
      this.updateWLipSync(dt)
    else if (this.analyser)
      this.updateVolume(dt)
  }

  private updateWLipSync(dt: number): void {
    const node = this.node!
    const amp = Math.min((node.volume ?? 0) * 0.9, 1) ** 0.7

    const projected: Record<LipKey, number> = { A: 0, E: 0, I: 0, O: 0, U: 0 }
    for (const raw of RAW_KEYS) {
      const lip = RAW_TO_LIP[raw]
      projected[lip] = Math.max(projected[lip], (node.weights[raw] ?? 0) * amp)
    }

    // Blend only the top-2 vowels; mixing all five biases everything toward A.
    let winner: LipKey = 'I'
    let runner: LipKey = 'E'
    let winnerVal = -Infinity
    let runnerVal = -Infinity
    for (const key of LIP_KEYS) {
      const v = projected[key]
      if (v > winnerVal) {
        runnerVal = winnerVal
        runner = winner
        winnerVal = v
        winner = key
      }
      else if (v > runnerVal) {
        runnerVal = v
        runner = key
      }
    }

    const now = performance.now()
    let silent = amp < SILENCE_VOL || winnerVal < SILENCE_GAIN
    if (!silent)
      this.lastActiveAt = now
    if (now - this.lastActiveAt > IDLE_MS)
      silent = true

    const target: Record<LipKey, number> = { A: 0, E: 0, I: 0, O: 0, U: 0 }
    if (!silent) {
      target[winner] = Math.min(CAP, winnerVal)
      target[runner] = Math.min(CAP * 0.5, runnerVal * 0.6)
    }
    this.applySmoothed(target, dt)
  }

  private updateVolume(dt: number): void {
    const a = this.analyser!
    const tb = this.timeBuf!
    const fb = this.freqBuf!
    a.getFloatTimeDomainData(tb)
    let sum = 0
    for (let i = 0; i < tb.length; i++)
      sum += tb[i] * tb[i]
    const rms = Math.sqrt(sum / tb.length)
    const level = Math.min(1, Math.max(0, (rms - 0.012) / 0.14)) ** 0.7
    const rate = 1 - Math.exp(-(level > this.env ? 35 : 18) * dt)
    this.env += (level - this.env) * rate

    // Rough brightness: high band vs low band energy picks ih vs oh.
    a.getByteFrequencyData(fb)
    const binHz = a.context.sampleRate / a.fftSize
    let lo = 0
    let hi = 0
    for (let i = 1; i < fb.length; i++) {
      const hz = i * binHz
      if (hz >= 150 && hz < 800)
        lo += fb[i]
      else if (hz >= 1800 && hz < 4500)
        hi += fb[i]
    }
    const bright = hi + lo > 0 ? hi / (hi + lo) : 0.5
    const e = this.env < 0.03 ? 0 : this.env
    const target: Record<LipKey, number> = {
      A: e * 0.75,
      I: e * 0.35 * bright,
      O: e * 0.35 * (1 - bright),
      E: 0,
      U: 0,
    }
    this.applySmoothed(target, dt)
  }

  private applySmoothed(target: Record<LipKey, number>, dt: number): void {
    for (const key of LIP_KEYS) {
      const from = this.smooth[key]
      const to = target[key]
      const rate = 1 - Math.exp(-(to > from ? ATTACK : RELEASE) * dt)
      this.smooth[key] = from + (to - from) * rate
      this.weights[TO_VISEME[key]] = (this.smooth[key] <= 0.01 ? 0 : this.smooth[key]) * OUTPUT_SCALE
    }
  }
}
