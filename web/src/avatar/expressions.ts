// Facial expression controllers (ported from airi expression.ts / animation.ts useBlink).
// Portions Copyright (c) 2024-PRESENT Neko Ayaka (airi, MIT) — see THIRD_PARTY_NOTICES.md
// They only compute weights; avatar.ts writes them with an explicit whitelist.
import type { EmotionName } from '../contracts'

export const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh'] as const
export type Viseme = typeof VISEMES[number]
export const BLINKS = ['blink', 'blinkLeft', 'blinkRight'] as const

// Full-weight targets; applied weight = value * intensity. Kept below 1 to avoid over-acting.
// No mouth visemes here: lip sync owns the mouth.
const EMOTION_WEIGHT: Record<EmotionName, number> = {
  happy: 0.7,
  angry: 0.6,
  sad: 0.65,
  relaxed: 0.7,
  surprised: 0.75,
  neutral: 1.0,
}

const easeInOutCubic = (t: number) => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2

/** Cross-fades between emotion presets. `names` = whitelisted presets that exist on the model. */
export class EmoteController {
  readonly names: readonly EmotionName[]
  readonly values = new Map<EmotionName, number>()
  private from = new Map<EmotionName, number>()
  private to = new Map<EmotionName, number>()
  private progress = 1
  private duration = 0.3
  current: EmotionName | null = null

  constructor(names: readonly EmotionName[]) {
    this.names = names
    for (const n of names) {
      this.values.set(n, 0)
      this.to.set(n, 0)
    }
  }

  set(name: EmotionName | null, intensity = 1, duration = 0.3): void {
    const target = name ?? 'neutral'
    if (target !== 'neutral' && !this.names.includes(target))
      return // not whitelisted / not on the model
    const k = Math.min(1, Math.max(0, intensity))
    this.current = target === 'neutral' ? null : target
    for (const n of this.names) {
      this.from.set(n, this.values.get(n) ?? 0)
      this.to.set(n, n === target ? EMOTION_WEIGHT[n] * (target === 'neutral' ? 1 : k) : 0)
    }
    this.progress = 0
    this.duration = Math.max(0.01, duration)
  }

  update(dt: number): void {
    if (this.progress >= 1)
      return
    this.progress = Math.min(1, this.progress + dt / this.duration)
    const e = easeInOutCubic(this.progress)
    for (const n of this.names) {
      const a = this.from.get(n) ?? 0
      const b = this.to.get(n) ?? 0
      this.values.set(n, a + (b - a) * e)
    }
  }
}

/** Timer-based natural blink: random 2-6 s, fast close, slower open, occasional double blink. */
export class Blinker {
  value = 0
  private wait = 1 + Math.random() * 3
  private phase = -1 // <0 idle, otherwise seconds into the blink
  private doubleQueued = false
  private static CLOSE = 0.06
  private static HOLD = 0.03
  private static OPEN = 0.12

  update(dt: number): void {
    if (this.phase < 0) {
      this.wait -= dt
      this.value = 0
      if (this.wait <= 0) {
        this.phase = 0
        this.doubleQueued = Math.random() < 0.18
      }
      return
    }
    this.phase += dt
    const { CLOSE, HOLD, OPEN } = Blinker
    const p = this.phase
    if (p < CLOSE)
      this.value = p / CLOSE
    else if (p < CLOSE + HOLD)
      this.value = 1
    else if (p < CLOSE + HOLD + OPEN)
      this.value = 1 - easeInOutCubic((p - CLOSE - HOLD) / OPEN)
    else {
      this.value = 0
      this.phase = -1
      if (this.doubleQueued) {
        this.doubleQueued = false
        this.wait = 0.08 + Math.random() * 0.08
      }
      else {
        this.wait = 2 + Math.random() * 4
      }
    }
  }
}

// airi utils/eye-motions.ts: cumulative distribution of saccade intervals.
const SACCADE_STEP = 400
const SACCADE_P: [number, number][] = [
  [0.075, 800],
  [0.110, 0],
  [0.125, 0],
  [0.140, 0],
  [0.125, 0],
  [0.050, 0],
  [0.040, 0],
  [0.030, 0],
  [0.020, 0],
  [1.000, 0],
]
for (let i = 1; i < SACCADE_P.length; i++) {
  SACCADE_P[i][0] += SACCADE_P[i - 1][0]
  SACCADE_P[i][1] = SACCADE_P[i - 1][1] + SACCADE_STEP
}

/** Interval until the next idle eye saccade, in seconds. */
export function randomSaccadeInterval(): number {
  const r = Math.random()
  for (const [p, ms] of SACCADE_P) {
    if (r <= p)
      return (ms + Math.random() * SACCADE_STEP) / 1000
  }
  return (SACCADE_P[SACCADE_P.length - 1][1] + Math.random() * SACCADE_STEP) / 1000
}
