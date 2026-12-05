// The entrance "staff" panel: a freestanding board against the wall behind the entrance (out of
// the opening shot, so it never hides a frame). The director — the author — on top, the guide below.
// Clicking it (or the run sheet's `focus: profile`) turns the camera around to it.
import * as THREE from 'three'
import type { ProfileInfo } from '../types'
import type { Station } from './layout'
import { blobTexture, profileTexture } from './textures'

export const PROFILE_ID = 'profile'

const BASE = new THREE.Vector3(0, 0, 9.25) // floor point in front of the back wall (the hall radius is 10)
const INWARD = new THREE.Vector3(0, 0, -1) // the board faces the hall
const RIGHT = new THREE.Vector3(-1, 0, 0) // a viewer's right while facing the board
const W = 1.3
const H = 1.95
const BOTTOM = 0.45

/** Camera and guide for the panel; same composition as the exhibits: guide | board | info card. */
export function profileStation(): Station {
  return {
    exhibitId: PROFILE_ID,
    guideSpot: BASE.clone().addScaledVector(INWARD, 1.5).addScaledVector(RIGHT, -0.78),
    camera: {
      position: BASE.clone().addScaledVector(INWARD, 4.9).addScaledVector(RIGHT, 0.55).setY(1.5),
      target: BASE.clone().addScaledVector(INWARD, 0.1).addScaledVector(RIGHT, 0.8).setY(1.42),
    },
  }
}

export interface ProfilePanel {
  group: THREE.Group
  pick(raycaster: THREE.Raycaster): string | null
  update(dt: number, time: number, focus: string | null, hover: string | null): void
}

export function createProfilePanel(scene: THREE.Scene, profile: ProfileInfo, gold: THREE.Material): ProfilePanel {
  const group = new THREE.Group()
  group.name = 'profile-panel'
  group.position.copy(BASE)
  group.lookAt(BASE.clone().add(INWARD))
  scene.add(group)

  const walnut = new THREE.MeshStandardMaterial({ color: '#5e3b27', roughness: 0.45, metalness: 0.05 })
  const board = new THREE.Mesh(new THREE.BoxGeometry(W + 0.12, H + 0.12, 0.06), walnut)
  board.position.set(0, BOTTOM + H / 2, 0)
  const faceMat = new THREE.MeshBasicMaterial({ map: profileTexture(profile), toneMapped: false })
  const face = new THREE.Mesh(new THREE.PlaneGeometry(W, H), faceMat)
  face.position.set(0, BOTTOM + H / 2, 0.035)
  const cap = new THREE.Mesh(new THREE.BoxGeometry(W + 0.24, 0.07, 0.12), gold)
  cap.position.set(0, BOTTOM + H + 0.08, 0)
  group.add(board, face, cap)
  for (const x of [-W / 2 + 0.12, W / 2 - 0.12]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, BOTTOM + 0.1, 12), gold)
    leg.position.set(x, (BOTTOM + 0.1) / 2, -0.02)
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.03, 0.42), gold)
    foot.position.set(x, 0.015, 0)
    group.add(leg, foot)
  }
  if (profile.photo) {
    const img = new Image()
    img.onload = () => {
      const old = faceMat.map
      faceMat.map = profileTexture(profile, img)
      faceMat.needsUpdate = true
      old?.dispose()
    }
    img.src = profile.photo
  }

  const spot = new THREE.SpotLight(new THREE.Color('#fff0d8'), 20, 0, 0.5, 0.7, 2)
  spot.position.set(0, 5.2, 2.4)
  spot.target.position.set(0, BOTTOM + H * 0.6, 0)
  group.add(spot, spot.target)
  const poolMat = new THREE.MeshBasicMaterial({
    map: blobTexture('rgba(255,236,200,1)', 'rgba(255,236,200,0)'),
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.2,
  })
  const pool = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 2.4), poolMat)
  pool.rotation.x = -Math.PI / 2
  pool.position.set(0, 0.013, 1.2)
  group.add(pool)

  const pickables = [board, face, cap]
  for (const o of pickables) o.userData.exhibitId = PROFILE_ID
  const hits: THREE.Intersection[] = []
  let level = 0.4
  let hoverLv = 0

  return {
    group,
    pick(raycaster) {
      hits.length = 0
      raycaster.intersectObjects(pickables, false, hits)
      return hits.length ? PROFILE_ID : null
    },
    update(dt, _time, focus, hover) {
      const k = 1 - Math.exp(-dt * 3.2)
      level += ((focus === PROFILE_ID ? 1 : focus === null ? 0.45 : 0.15) - level) * k
      hoverLv += ((hover === PROFILE_ID ? 1 : 0) - hoverLv) * (1 - Math.exp(-dt * 10))
      faceMat.color.setScalar(Math.min(1.1, 0.7 + 0.3 * level + 0.1 * hoverLv))
      spot.intensity = 6 + 60 * level ** 1.3 + 12 * hoverLv
      poolMat.opacity = 0.08 + 0.5 * level + 0.15 * hoverLv
      group.scale.setScalar(1 + 0.012 * hoverLv)
    },
  }
}
