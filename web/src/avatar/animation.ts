// Idle body motion: looping .vrma clip (airi animation.ts) or a procedural fallback.
// Portions Copyright (c) 2024-PRESENT Neko Ayaka (airi, MIT) — see THIRD_PARTY_NOTICES.md
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm'
import type { VRMAnimation } from '@pixiv/three-vrm-animation'
import type { AnimationClip, Object3D } from 'three'

import { createVRMAnimationClip } from '@pixiv/three-vrm-animation'
import { AnimationMixer, Euler, LoopRepeat, Quaternion, Vector3, VectorKeyframeTrack } from 'three'

export interface IdleMotion {
  update(dt: number): void
  dispose(): void
}

export function clipFromVRMAnimation(vrm: VRM, animation: VRMAnimation): AnimationClip {
  const clip = createVRMAnimationClip(animation, vrm)
  // Never let an animation drive expression weights (custom expressions must stay untouched).
  clip.tracks = clip.tracks.filter(t => !t.name.endsWith('.weight'))
  return clip
}

/** Shift every position track so the clip's first hips position matches the model's rest hips. */
export function reAnchorRootPositionTrack(clip: AnimationClip, vrm: VRM): void {
  const hips = vrm.humanoid?.getNormalizedBoneNode('hips')
  if (!hips)
    return
  hips.updateWorldMatrix(true, false)
  const rest = new Vector3()
  hips.getWorldPosition(rest)
  // Undo the root/scene transform so we compare in vrm.scene space.
  vrm.scene.worldToLocal(rest)

  const hipsTrack = clip.tracks.find(t => t instanceof VectorKeyframeTrack && t.name === `${hips.name}.position`)
  if (!(hipsTrack instanceof VectorKeyframeTrack))
    return
  const delta = new Vector3(hipsTrack.values[0], hipsTrack.values[1], hipsTrack.values[2]).sub(rest)
  for (const track of clip.tracks) {
    if (!(track instanceof VectorKeyframeTrack) || !track.name.endsWith('.position'))
      continue
    for (let i = 0; i < track.values.length; i += 3) {
      track.values[i] -= delta.x
      track.values[i + 1] -= delta.y
      track.values[i + 2] -= delta.z
    }
  }
}

export function createClipIdle(vrm: VRM, clip: AnimationClip): IdleMotion {
  const mixer = new AnimationMixer(vrm.scene)
  const action = mixer.clipAction(clip)
  action.setLoop(LoopRepeat, Infinity)
  action.play()
  return {
    update: dt => mixer.update(dt),
    dispose: () => {
      mixer.stopAllAction()
      mixer.uncacheRoot(vrm.scene)
    },
  }
}

/** Subtle breathing/sway with arms lowered out of the T-pose. Used when the .vrma fails. */
export function createProceduralIdle(vrm: VRM): IdleMotion {
  const h = vrm.humanoid
  const bones = new Map<VRMHumanBoneName, { node: Object3D, rest: Quaternion }>()
  const names: VRMHumanBoneName[] = [
    'hips', 'spine', 'chest', 'neck', 'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm',
  ]
  for (const n of names) {
    const node = h?.getNormalizedBoneNode(n)
    if (node)
      bones.set(n, { node, rest: node.quaternion.clone() })
  }
  const e = new Euler()
  const q = new Quaternion()
  let t = Math.random() * 10

  function set(name: VRMHumanBoneName, x: number, y: number, z: number) {
    const b = bones.get(name)
    if (!b)
      return
    q.setFromEuler(e.set(x, y, z))
    b.node.quaternion.copy(b.rest).multiply(q)
  }

  return {
    update(dt) {
      t += dt
      const breath = Math.sin(t * 2 * Math.PI / 4.2) // ~14 breaths/min
      const sway = Math.sin(t * 2 * Math.PI / 7.3)
      set('hips', 0, sway * 0.03, sway * 0.012)
      set('spine', breath * 0.012, 0, -sway * 0.01)
      set('chest', breath * 0.02, 0, 0)
      set('neck', -breath * 0.01, sway * 0.02, 0)
      // Normalized rig faces +Z: rotating about Z lowers the arms from the T-pose.
      set('leftUpperArm', 0, 0, -1.2 + breath * 0.015)
      set('rightUpperArm', 0, 0, 1.2 - breath * 0.015)
      set('leftLowerArm', 0, -0.25, 0)
      set('rightLowerArm', 0, 0.25, 0)
    },
    dispose() {
      for (const b of bones.values())
        b.node.quaternion.copy(b.rest)
    },
  }
}
