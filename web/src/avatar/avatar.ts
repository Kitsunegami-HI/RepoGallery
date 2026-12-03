// The guide avatar: VRM + idle motion + emotions + blink + gaze + lip sync.
import type { VRM } from '@pixiv/three-vrm'
import type { AvatarHandle, AvatarLoadOptions, EmotionName } from '../contracts'
import type { IdleMotion } from './animation'

import { VRMUtils } from '@pixiv/three-vrm'
import * as THREE from 'three'

import { clipFromVRMAnimation, createClipIdle, createProceduralIdle, reAnchorRootPositionTrack } from './animation'
import { Blinker, EmoteController, randomSaccadeInterval, VISEMES } from './expressions'
import { LipSync } from './lip-sync'
import { loadVrm, loadVRMAnimation } from './loader'

const KNOWN_EMOTIONS: readonly EmotionName[] = ['happy', 'angry', 'sad', 'relaxed', 'surprised', 'neutral']
const EMOTION_FADE = 0.3
const ENABLE_WIND = true

// Gaze / head-turn tuning (radians).
const HEAD_YAW_MAX = 0.75
const HEAD_PITCH_UP = 0.35
const HEAD_PITCH_DOWN = 0.3
const HEAD_SHARE = 0.7 // part of the gaze angle taken by neck+head; eyes do the rest
const FACE_TURN_SPEED = 3.2 // rad/s max body turn

export async function loadAvatar(opts: AvatarLoadOptions): Promise<AvatarHandle> {
  const animPromise = opts.idleAnimationUrl
    ? loadVRMAnimation(opts.idleAnimationUrl).catch((err) => {
        console.warn('[avatar] idle animation failed, using procedural idle', err)
        return null
      })
    : Promise.resolve(null)
  const { vrm, height } = await loadVrm(opts.vrmUrl, opts.onProgress)
  const animation = await animPromise
  opts.onProgress?.(1)
  return new Avatar(vrm, height, opts, animation)
}

class Avatar implements AvatarHandle {
  readonly root = new THREE.Group()
  readonly height: number

  private vrm: VRM
  private idle: IdleMotion
  private emote: EmoteController
  private blinker = new Blinker()
  private lip = new LipSync()
  private visemes: string[]
  private hasBlink: boolean

  // gaze
  private lookMode: 'camera' | THREE.Vector3 = 'camera'
  private lookTarget = new THREE.Object3D()
  private baseLook = new THREE.Vector3()
  private saccade = new THREE.Vector3()
  private saccadeTimer = 0
  private lookInit = false
  private headYaw = 0
  private headPitch = 0
  private headBones: { node: THREE.Object3D, rest: THREE.Quaternion, share: number }[] = []

  // body facing
  private targetYaw: number | null = null

  // wind
  private windJoints: { dir: THREE.Vector3, orig: THREE.Vector3 }[] = []
  private time = 0

  // scratch
  private v1 = new THREE.Vector3()
  private v2 = new THREE.Vector3()
  private q1 = new THREE.Quaternion()
  private q2 = new THREE.Quaternion()
  private q3 = new THREE.Quaternion()
  private e1 = new THREE.Euler(0, 0, 0, 'YXZ')

  constructor(vrm: VRM, height: number, opts: AvatarLoadOptions, animation: Awaited<ReturnType<typeof loadVRMAnimation>>) {
    this.vrm = vrm
    this.height = height
    this.root.name = 'GuideAvatar'
    this.root.add(vrm.scene)

    const em = vrm.expressionManager
    const has = (name: string) => !!em?.getExpression(name)
    const allowed = KNOWN_EMOTIONS.filter(n => opts.allowedExpressions.includes(n) && has(n))
    this.emote = new EmoteController(allowed)
    this.visemes = VISEMES.filter(has)
    this.hasBlink = has('blink')

    // Idle motion
    let idle: IdleMotion | null = null
    if (animation) {
      try {
        const clip = clipFromVRMAnimation(vrm, animation)
        reAnchorRootPositionTrack(clip, vrm)
        idle = createClipIdle(vrm, clip)
      }
      catch (err) {
        console.warn('[avatar] idle clip failed, using procedural idle', err)
      }
    }
    this.idle = idle ?? createProceduralIdle(vrm)

    // Additive head look on top of the idle pose.
    for (const [name, share] of [['neck', 0.4], ['head', 0.6]] as const) {
      const node = vrm.humanoid?.getNormalizedBoneNode(name)
      if (node)
        this.headBones.push({ node, rest: node.quaternion.clone(), share })
    }

    if (vrm.lookAt) {
      vrm.lookAt.autoUpdate = true
      vrm.lookAt.target = this.lookTarget
    }

    if (ENABLE_WIND && vrm.springBoneManager) {
      for (const joint of vrm.springBoneManager.joints) {
        const dir = joint.settings?.gravityDir
        if (dir)
          this.windJoints.push({ dir, orig: dir.clone() })
      }
    }

    this.emote.set('neutral', 1, 0.01)
  }

  getHeadPosition(target: THREE.Vector3): THREE.Vector3 {
    const head = this.vrm.humanoid?.getRawBoneNode('head')
    if (head)
      return head.getWorldPosition(target)
    return this.root.localToWorld(target.set(0, this.height * 0.92, 0))
  }

  update(dt: number, camera: THREE.Camera): void {
    dt = Math.min(Math.max(dt, 0), 0.1)
    this.time += dt

    // 1. Body: reset additive bones, then the animation writes the pose.
    for (const b of this.headBones) b.node.quaternion.copy(b.rest)
    this.idle.update(dt)
    this.updateFacing(dt)
    this.updateGaze(dt, camera)

    // 2. Expressions (explicit whitelist only).
    this.emote.update(dt)
    this.blinker.update(dt)
    this.lip.update(dt)
    const em = this.vrm.expressionManager
    if (em) {
      for (const n of this.emote.names)
        em.setValue(n, this.emote.values.get(n) ?? 0)
      if (this.hasBlink) {
        // 'happy' already closes the eyes on many models.
        const happy = this.emote.values.get('happy') ?? 0
        const suppress = 1 - smoothstep(0.25, 0.55, happy)
        em.setValue('blink', this.blinker.value * suppress)
      }
      for (const v of this.visemes)
        em.setValue(v, this.lip.weights[v as keyof typeof this.lip.weights])
    }

    // 3. Gentle wind on spring bones.
    if (this.windJoints.length) {
      const w = (Math.sin(this.time * 1.3) + Math.sin(this.time * 2.9)) * 0.035 + 0.015
      for (const j of this.windJoints)
        j.dir.set(j.orig.x + w, j.orig.y, j.orig.z + w * 0.4).normalize()
    }

    // 4. Humanoid -> lookAt -> expressions -> constraints -> spring bones (sees the animated pose).
    this.vrm.update(dt)
  }

  setEmotion(name: EmotionName | null, intensity = 1): void {
    if (name !== null && !KNOWN_EMOTIONS.includes(name))
      return
    this.emote.set(name, intensity, EMOTION_FADE)
  }

  setLookTarget(target: 'camera' | THREE.Vector3): void {
    this.lookMode = target === 'camera' ? 'camera' : target.clone()
  }

  faceTowards(point: THREE.Vector3, immediate = false): void {
    const from = this.root.getWorldPosition(this.v1)
    const to = this.v2.copy(point)
    const parent = this.root.parent
    if (parent) {
      parent.worldToLocal(from)
      parent.worldToLocal(to)
    }
    const dx = to.x - from.x
    const dz = to.z - from.z
    if (dx * dx + dz * dz < 1e-6)
      return
    const yaw = Math.atan2(dx, dz)
    if (immediate) {
      this.root.rotation.y = yaw
      this.targetYaw = null
    }
    else {
      this.targetYaw = yaw
    }
  }

  resetPhysics(): void {
    this.root.updateMatrixWorld(true)
    this.vrm.springBoneManager?.reset()
  }

  attachLipSync(ctx: AudioContext, tap: AudioNode): Promise<void> {
    return this.lip.attach(ctx, tap)
  }

  dispose(): void {
    this.lip.detach()
    this.idle.dispose()
    if (this.vrm.lookAt)
      this.vrm.lookAt.target = null
    this.root.removeFromParent()
    VRMUtils.deepDispose(this.vrm.scene)
  }

  // ── internals ──────────────────────────────────────────────

  private updateFacing(dt: number): void {
    if (this.targetYaw === null)
      return
    const cur = this.root.rotation.y
    const diff = wrapAngle(this.targetYaw - cur)
    if (Math.abs(diff) < 0.003) {
      this.root.rotation.y = this.targetYaw
      this.targetYaw = null
      return
    }
    let step = diff * (1 - Math.exp(-6 * dt))
    const max = FACE_TURN_SPEED * dt
    step = Math.max(-max, Math.min(max, step))
    this.root.rotation.y = wrapAngle(cur + step)
  }

  private updateGaze(dt: number, camera: THREE.Camera): void {
    const desired = this.lookMode === 'camera' ? camera.getWorldPosition(this.v1) : this.v1.copy(this.lookMode)
    if (!this.lookInit) {
      this.baseLook.copy(desired)
      this.lookInit = true
    }
    else {
      this.baseLook.lerp(desired, 1 - Math.exp(-8 * dt))
    }

    const head = this.getHeadPosition(this.v2)
    const dist = head.distanceTo(this.baseLook)

    // Idle saccades: eyes jump to a small random offset around the target.
    this.saccadeTimer -= dt
    if (this.saccadeTimer <= 0) {
      this.saccade.set(rand(-1, 1) * 0.035 * dist, rand(-1, 1) * 0.025 * dist, 0)
      this.saccadeTimer = randomSaccadeInterval()
    }
    this.lookTarget.position.copy(this.baseLook).add(this.saccade)
    this.lookTarget.updateMatrixWorld()

    // Head/neck follow the (unsaccaded) target in the model's own frame (+Z forward).
    const rootQ = this.root.getWorldQuaternion(this.q1)
    const dir = this.v1.copy(this.baseLook).sub(head).applyQuaternion(this.q2.copy(rootQ).invert())
    let yaw = Math.atan2(dir.x, dir.z)
    let pitch = Math.atan2(dir.y, Math.hypot(dir.x, dir.z))
    if (Math.abs(yaw) > 1.9 || dist < 0.05) {
      yaw = 0
      pitch = 0
    }
    yaw = clamp(yaw * HEAD_SHARE, -HEAD_YAW_MAX, HEAD_YAW_MAX)
    pitch = clamp(pitch * HEAD_SHARE, -HEAD_PITCH_DOWN, HEAD_PITCH_UP)
    const k = 1 - Math.exp(-5 * dt)
    this.headYaw += (yaw - this.headYaw) * k
    this.headPitch += (pitch - this.headPitch) * k

    for (const b of this.headBones) {
      const parent = b.node.parent
      if (!parent)
        continue
      // Rotation q expressed in root space -> bone local: L' = C q C^-1 L, C = P^-1 R.
      this.e1.set(-this.headPitch * b.share, this.headYaw * b.share, 0, 'YXZ')
      const q = this.q2.setFromEuler(this.e1)
      const c = parent.getWorldQuaternion(this.q3).invert().multiply(rootQ)
      q.premultiply(c).multiply(c.invert())
      b.node.quaternion.premultiply(q)
    }
  }
}

function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a))
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function rand(lo: number, hi: number): number {
  return lo + Math.random() * (hi - lo)
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}
