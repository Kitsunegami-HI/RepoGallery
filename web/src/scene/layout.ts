// Rotunda geometry: exhibit angles on the wall ring and the stations (guide spot + camera pose).
// Polar convention: angle 0 = straight ahead from the entrance (-Z), positive = to the right (+X).
import * as THREE from 'three'

export const HALL = {
  radius: 10,
  wallHeight: 7,
  frameW: 2.6,
  frameH: 1.4625, // 16:9 picture
  frameY: 2.45, // picture centre
  plateY: 1.12,
} as const

export interface CameraPose {
  position: THREE.Vector3
  target: THREE.Vector3
}

export interface Station {
  exhibitId: string | null
  /** Floor point where the guide stands. */
  guideSpot: THREE.Vector3
  camera: CameraPose
}

export interface ExhibitSlot {
  id: string
  angle: number
  /** Centre of the picture on the wall. */
  wallPoint: THREE.Vector3
  /** Unit vector from the wall towards the hall centre. */
  inward: THREE.Vector3
  /** Unit vector to the right as seen by a visitor facing the frame. */
  right: THREE.Vector3
}

export interface Layout {
  slots: ExhibitSlot[]
  stations: Map<string | null, Station>
  /** Angles between/around exhibits where pilasters stand (full circle). */
  pilasterAngles: number[]
  /** Camera pose used before entering (high establishing shot). */
  establishing: CameraPose
}

export function polar(angle: number, radius: number, y = 0): THREE.Vector3 {
  return new THREE.Vector3(Math.sin(angle) * radius, y, -Math.cos(angle) * radius)
}

/** Id of an empty frame kept for a live-added exhibit. */
export const RESERVED_PREFIX = '__slot:'
export const isReserved = (id: string | null) => !!id && id.startsWith(RESERVED_PREFIX)

/** Exhibits first, then `reserve` empty frames (ids `__slot:0`…) where live-added ones appear. */
export function computeLayout(exhibitIds: string[], reserve = 0): Layout {
  const ids = [...exhibitIds, ...Array.from({ length: reserve }, (_, i) => `${RESERVED_PREFIX}${i}`)]
  const n = ids.length
  const deg = Math.PI / 180
  const step = n > 1 ? Math.min(42 * deg, (250 * deg) / (n - 1)) : 0
  const start = -step * (n - 1) / 2
  const R = HALL.radius
  const wallR = R - 0.12

  const slots: ExhibitSlot[] = ids.map((id, i) => {
    const angle = start + step * i
    const wallPoint = polar(angle, wallR, HALL.frameY)
    const inward = polar(angle, -1)
    const right = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle))
    return { id, angle, wallPoint, inward, right }
  })

  const stations = new Map<string | null, Station>()
  for (const s of slots) {
    const base = s.wallPoint.clone().setY(0)
    // composition at 16:9: guide (left) | frame (centre-left) | info card (right third)
    const guideSpot = base.clone().addScaledVector(s.inward, 1.8).addScaledVector(s.right, -1.25)
    const position = base.clone().addScaledVector(s.inward, 6.1).addScaledVector(s.right, 0.5).setY(1.55)
    const target = base.clone().addScaledVector(s.inward, 0.12).addScaledVector(s.right, 0.85).setY(1.62)
    stations.set(s.id, { exhibitId: s.id, guideSpot, camera: { position, target } })
  }
  stations.set(null, {
    exhibitId: null,
    guideSpot: new THREE.Vector3(-0.95, 0, 5.5),
    camera: { position: new THREE.Vector3(-0.2, 1.62, 8.8), target: new THREE.Vector3(0.45, 1.32, 0) },
  })

  // Pilasters: halfway between exhibits, continued around the rest of the circle.
  const pilasterAngles: number[] = []
  const pStep = n > 1 ? step : 40 * deg
  const first = n > 0 ? start - pStep / 2 : 0
  const count = Math.floor((Math.PI * 2) / pStep)
  for (let i = 0; i < count; i++) {
    const a = first + i * pStep
    // keep the entrance side (behind the camera) open-ish but still decorated
    pilasterAngles.push(a)
  }

  return {
    slots,
    stations,
    pilasterAngles,
    establishing: { position: new THREE.Vector3(0, 5.6, 9.2), target: new THREE.Vector3(0, 2.2, -2) },
  }
}

/** Re-key a slot and its station (an empty frame becomes an exhibit, or back). */
export function renameSlot(layout: Layout, from: string, to: string): boolean {
  const slot = layout.slots.find(s => s.id === from)
  const st = layout.stations.get(from)
  if (!slot || !st || layout.stations.has(to)) return false
  slot.id = to
  st.exhibitId = to
  layout.stations.delete(from)
  layout.stations.set(to, st)
  return true
}
