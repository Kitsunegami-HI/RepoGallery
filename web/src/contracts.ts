// Module contracts shared by the avatar/audio layer and the scene/UI layer.
// Change only together with every implementation and caller.
import type * as THREE from 'three'

export type EmotionName = 'happy' | 'angry' | 'sad' | 'relaxed' | 'surprised' | 'neutral'

// ── avatar/avatar.ts ─────────────────────────────────────────────
// export async function loadAvatar(opts: AvatarLoadOptions): Promise<AvatarHandle>

export interface AvatarLoadOptions {
  vrmUrl: string
  idleAnimationUrl?: string | null
  /** Whitelisted VRM expression presets. Any other expression in the model is never touched. */
  allowedExpressions: EmotionName[]
  onProgress?: (ratio: number) => void // 0..1 while downloading
}

export interface AvatarHandle {
  /** Add to the scene. Move/rotate only this object, never the VRM's internal nodes. */
  readonly root: THREE.Object3D
  /** Model height in metres (for camera framing). */
  readonly height: number
  /** World position of the head (valid after update()). */
  getHeadPosition(target: THREE.Vector3): THREE.Vector3
  /** Call once per frame, after the camera has moved for this frame. */
  update(dt: number, camera: THREE.Camera): void
  /** Cross-fade to an emotion preset; null or 'neutral' returns to neutral. Names outside the whitelist are ignored. */
  setEmotion(name: EmotionName | null, intensity?: number): void
  /** Eye/head look target: 'camera' (default) or a fixed world point. */
  setLookTarget(target: 'camera' | THREE.Vector3): void
  /** Turn the body around Y to face a world point; smooth unless immediate. */
  faceTowards(point: THREE.Vector3, immediate?: boolean): void
  /** Call right after teleporting `root` so spring bones (hair, skirt) do not explode. */
  resetPhysics(): void
  /** Drive the mouth from the guide's voice. wlipsync (phonemes) with a volume fallback. Call once. */
  attachLipSync(ctx: AudioContext, tap: AudioNode): Promise<void>
  dispose(): void
}

// ── audio/engine.ts ──────────────────────────────────────────────
// export async function createAudioEngine(): Promise<AudioEngine>
//   MUST be called inside a user gesture handler (click), it creates/resumes the AudioContext
//   and starts the persistent <audio> element.

export interface AudioEngine {
  readonly ctx: AudioContext
  /** Carries the guide's voice for analysis (lip sync). Not connected to the speakers. */
  readonly tap: AudioNode
  readonly speaking: boolean
  onSpeakingChange: ((speaking: boolean) => void) | null
  /** Append one mp3 chunk (a WS binary frame). Chunks of consecutive sentences form one stream. */
  appendChunk(chunk: ArrayBuffer): void
  /**
   * Timeline marker: `fn` fires when playback reaches the end of everything appended or queued
   * so far. Fires immediately (synchronously or next tick) when nothing is pending.
   */
  mark(fn: () => void): void
  /** Barge-in: drop queued/unplayed audio and pending marks now. */
  cut(): void
  /** Call every frame (fires due marks, updates speaking state). */
  tick(): void
}

// ── audio/recorder.ts ────────────────────────────────────────────
// export function createRecorder(): Recorder

export interface Recorder {
  readonly recording: boolean
  /** Request mic permission ahead of time (optional). */
  prepare(): Promise<void>
  start(): Promise<void>
  /** Stop; returns a 16 kHz mono 16-bit PCM WAV, or null when too short / silent. */
  stop(): Promise<ArrayBuffer | null>
  cancel(): void
  /** Current input level 0..1 for a meter. */
  level(): number
  /** Tap to talk: call back once the speaker has finished ('end'), or said nothing ('no-speech').
   *  Judged from the start of this recording; stop() still has to be called to get the audio. */
  autoStop?(cb: (reason: 'end' | 'no-speech') => void): void
}
