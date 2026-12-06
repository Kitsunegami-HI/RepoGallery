// End-of-speech detection for "tap to talk": the visitor taps the mic, speaks, and the recording
// ends by itself once they have been quiet for a moment after speaking.
//
// Works on the loudness (RMS) of each captured block, smoothed over ~150 ms. The noise floor is the
// lowest smoothed level of the last 3 s (the gaps between words show it even while someone talks);
// it starts from a low guess, drops at once and rises only slowly, so a voice right at the tap is
// never mistaken for the room. Speech starts when most of the last few blocks are clearly above the
// floor; it ends after `hangoverMs` near the floor or far below the recent speaking level. The
// browser's echo cancellation and noise suppression do the heavy lifting; this only decides when to
// stop listening.

export type EndpointEvent = 'none' | 'end' | 'no-speech'

export interface EndpointOptions {
  /** Quiet time after speech that ends the turn (ms). */
  hangoverMs?: number
  /** Give up when nothing was said for this long (ms). */
  noSpeechMs?: number
  /** Longest turn (ms). */
  maxMs?: number
}

const ABS_ON = 0.012 // never "speech" below this (matches the recorder's silence check)
const ABS_OFF = 0.006
const MIN_SPEECH_MS = 250
const FLOOR_GUESS = 0.006
const FLOOR_WINDOW_MS = 3000
const FLOOR_RISE_PER_S = 0.01

export class Endpointer {
  private t = 0
  private noise = FLOOR_GUESS
  private lvl = -1
  private readonly window: number[] = []
  private peak = 0
  private started = false
  private speechMs = 0
  private quietMs = 0
  private readonly recent: boolean[] = []
  private done = false
  private readonly hangoverMs: number
  private readonly noSpeechMs: number
  private readonly maxMs: number

  constructor(opts: EndpointOptions = {}) {
    this.hangoverMs = opts.hangoverMs ?? 1200
    this.noSpeechMs = opts.noSpeechMs ?? 8000
    this.maxMs = opts.maxMs ?? 25000
  }

  /** Someone has started speaking. */
  get speaking(): boolean { return this.started }

  /** One captured block: its RMS and its length in ms. Reports 'end' / 'no-speech' once. */
  push(rms: number, ms: number): EndpointEvent {
    if (this.done) return 'none'
    this.t += ms
    this.lvl = this.lvl < 0 ? rms : this.lvl * 0.6 + rms * 0.4
    const lvl = this.lvl
    this.window.push(lvl)
    if (this.window.length > Math.ceil(FLOOR_WINDOW_MS / ms)) this.window.shift()
    const low = Math.min(...this.window)
    this.noise = low < this.noise ? low : Math.min(low, this.noise + FLOOR_RISE_PER_S * ms / 1000)
    const on = Math.max(ABS_ON, this.noise * 3)
    const loud = lvl > on
    this.recent.push(loud)
    if (this.recent.length > 5) this.recent.shift()

    if (!this.started) {
      if (this.recent.filter(Boolean).length >= 3) this.started = true
      else return this.finish(this.t >= this.noSpeechMs ? 'no-speech' : 'none')
    }
    this.peak = Math.max(lvl, this.peak * Math.exp(-ms / 3000)) // recent speaking level
    // the floor never counts as more than a quarter of the speaking level: long talk is not "the room"
    const floor = Math.min(this.noise, this.peak * 0.25)
    const quiet = lvl < Math.max(ABS_OFF, floor * 2.2, this.peak * 0.12)
    if (quiet) {
      this.quietMs += ms
    }
    else {
      this.quietMs = 0
      if (rms > on) this.speechMs += ms // speech time on the raw level: a knock's smoothed tail does not count
    }
    if (this.quietMs >= this.hangoverMs) {
      if (this.speechMs >= MIN_SPEECH_MS) return this.finish('end')
      // a knock or a cough, not speech: back to waiting (the no-speech clock keeps running)
      this.started = false
      this.speechMs = 0
      this.quietMs = 0
      this.peak = 0
      this.recent.length = 0
      return this.finish(this.t >= this.noSpeechMs ? 'no-speech' : 'none')
    }
    return this.finish(this.t >= this.maxMs ? 'end' : 'none')
  }

  private finish(ev: EndpointEvent): EndpointEvent {
    if (ev !== 'none') this.done = true
    return ev
  }
}
