// Other visitors as translucent figures: each stands near the station it is looking at and glides
// to the next one. Spots are taken around the station's camera (beside you first, then further off),
// so a figure at your own station stands at the edge of the view instead of in front of the work.
import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { VisitorInfo } from '../types'
import type { Station } from './layout'
import { SERIF } from './textures'

const COLORS = ['#9c8cff', '#6fb0ff', '#5fd2bf', '#c294ff', '#ff8fc4', '#8aa0ff'] // light cool tones: they glow in the dark hall
const HOST_COLOR = '#f0c25e'
const ENTRANCE = '\u0000entrance'
const HALL_R = 9.1
const MAX_DRAWN = 40
/** Spots around a station's camera, as (sideways, forward) metres: first at the edges of your view
 *  (standing near the same work), then behind you (seen from elsewhere in the hall). */
const SPOTS: [number, number][] = [
  [-2.3, 4.0], [2.5, 4.4], [-3.1, 2.9], [3.2, 3.2], [-1.3, -0.7], [1.5, -0.9],
  [-2.7, -1.4], [2.9, -1.2], [-0.4, -1.9], [0.8, -2.4], [-2.0, -2.6], [2.2, -2.8],
]

const VERT = /* glsl */`
varying vec3 vN;
varying vec3 vView;
varying float vY;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vView = cameraPosition - wp.xyz;
  vY = position.y;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`

const FRAG = /* glsl */`
uniform vec3 uColor;
uniform float uOpacity;
uniform float uTime;
uniform float uGlow;
varying vec3 vN;
varying vec3 vView;
varying float vY;
void main() {
  float ndv = abs(dot(normalize(vN), normalize(vView)));
  float rim = pow(1.0 - ndv, 2.0);
  float fade = smoothstep(0.06, 0.95, vY);                       // dissolves towards the floor
  float band = 0.86 + 0.14 * sin(vY * 34.0 - uTime * 2.6);       // slow shimmer rising up the body
  float a = (0.5 + 0.5 * rim + 0.15 * uGlow) * fade * band * uOpacity;
  vec3 col = uColor * (0.62 + 0.55 * rim) + vec3(0.1 * uGlow);
  gl_FragColor = vec4(col, clamp(a, 0.0, 0.92));
  #include <colorspace_fragment>
}`

let figureGeo: THREE.BufferGeometry | null = null
/** A simple standing figure: robe-like body, head, arms (≈1.75 m), merged into one mesh. */
function figure(): THREE.BufferGeometry {
  if (figureGeo) return figureGeo
  const profile: [number, number][] = [
    [0.15, 0.08], [0.19, 0.4], [0.185, 0.75], [0.15, 1.0], [0.165, 1.16],
    [0.205, 1.3], [0.215, 1.37], [0.18, 1.43], [0.08, 1.47], [0.055, 1.5], [0.055, 1.55],
  ]
  const body = new THREE.LatheGeometry(profile.map(([x, y]) => new THREE.Vector2(x, y)), 32).scale(1, 1, 0.7)
  const head = new THREE.SphereGeometry(0.11, 24, 16).scale(1, 1.12, 1).translate(0, 1.67, 0)
  const arm = (side: number) => new THREE.CapsuleGeometry(0.042, 0.5, 6, 12).rotateZ(side * 0.13).translate(side * 0.245, 1.08, 0)
  figureGeo = mergeGeometries([body, head, arm(1), arm(-1)])!
  for (const g of [body, head]) g.dispose()
  return figureGeo
}

let haloGeo: THREE.RingGeometry | null = null

function colorOf(v: VisitorInfo): string {
  if (v.host) return HOST_COLOR
  let h = 2166136261
  for (let i = 0; i < v.id.length; i++) h = Math.imul(h ^ v.id.charCodeAt(i), 16777619)
  return COLORS[(h >>> 0) % COLORS.length]
}

function labelSprite(text: string, color: string): THREE.Sprite {
  const c = document.createElement('canvas')
  c.width = 512
  c.height = 112
  const ctx = c.getContext('2d')!
  let size = 50
  ctx.font = `600 ${size}px ${SERIF}`
  while (ctx.measureText(text).width > 470 && size > 26) {
    size -= 2
    ctx.font = `600 ${size}px ${SERIF}`
  }
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 11
  ctx.strokeStyle = 'rgba(255, 250, 244, 0.9)'
  ctx.strokeText(text, 256, 58)
  ctx.fillStyle = color
  ctx.fillText(text, 256, 58)
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0 }))
  sprite.scale.set(1.1, 0.24, 1)
  sprite.position.y = 2.05
  return sprite
}

interface Ghost {
  info: VisitorInfo
  root: THREE.Group
  body: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>
  label: THREE.Sprite | null
  halo: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>
  key: string
  slot: number
  resolved: boolean
  pos: THREE.Vector3
  from: THREE.Vector3
  to: THREE.Vector3
  t: number
  dur: number
  polar: boolean
  yaw: number
  restYaw: number
  life: number
  leaving: boolean
  glow: number
  phase: number
}

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2)
const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))

export interface GhostOptions {
  /** A figure materialises here (e.g. a sparkle burst). */
  onAppear?: (at: THREE.Vector3) => void
}

export class Ghosts {
  readonly group = new THREE.Group()
  private ghosts = new Map<string, Ghost>()
  private taken = new Map<string, Set<number>>()
  private cullTimer = 0
  private tmp = new THREE.Vector3()

  constructor(private readonly stationOf: (id: string | null) => Station | undefined, private readonly opts: GhostOptions = {}) {
    this.group.name = 'visitors'
  }

  /** Visitors in the hall (figures on their way out are not counted). */
  get count(): number {
    let n = 0
    for (const g of this.ghosts.values()) if (!g.leaving) n++
    return n
  }

  /** The full list (connect / reconnect): new ones appear, missing ones fade away. */
  reset(peers: VisitorInfo[]): void {
    const ids = new Set(peers.map(p => p.id))
    for (const [id, g] of this.ghosts) if (!ids.has(id) && !g.leaving) this.leave(id)
    for (const p of peers) {
      const g = this.ghosts.get(p.id)
      if (!g || g.leaving) this.join(p, false)
      else {
        this.move(p.id, p.at)
        this.busy(p.id, p.busy)
      }
    }
  }

  join(p: VisitorInfo, announce = true): void {
    const old = this.ghosts.get(p.id)
    if (old) this.dispose(old)
    const color = new THREE.Color(colorOf(p))
    const mat = new THREE.ShaderMaterial({
      uniforms: { uColor: { value: color }, uOpacity: { value: 0 }, uTime: { value: 0 }, uGlow: { value: 0 } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      toneMapped: false, // keep the colours as chosen on the bright hall
    })
    const body = new THREE.Mesh(figure(), mat)
    haloGeo ??= new THREE.RingGeometry(0.3, 0.37, 48).rotateX(-Math.PI / 2)
    const halo = new THREE.Mesh(haloGeo, new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false, opacity: 0 }))
    halo.position.y = 0.025
    const root = new THREE.Group()
    root.rotation.order = 'YXZ'
    root.add(body, halo)
    const label = p.name ? labelSprite(p.name, colorOf(p)) : null
    if (label) root.add(label)
    body.renderOrder = 2
    halo.renderOrder = 1
    const g: Ghost = {
      info: { ...p },
      root, body, label, halo,
      key: '', slot: -1, resolved: false,
      pos: new THREE.Vector3(), from: new THREE.Vector3(), to: new THREE.Vector3(),
      t: 1, dur: 1, polar: false, yaw: 0, restYaw: 0,
      life: 0, leaving: false, glow: p.busy ? 1 : 0, phase: Math.random() * Math.PI * 2,
    }
    this.ghosts.set(p.id, g)
    this.group.add(root)
    this.place(g, p.at, true)
    if (announce) this.opts.onAppear?.(g.pos)
  }

  move(id: string, at: string | null): void {
    const g = this.ghosts.get(id)
    if (!g || g.leaving) return
    if (g.info.at === at && g.resolved) return
    g.info.at = at
    this.place(g, at, false)
  }

  busy(id: string, on: boolean): void {
    const g = this.ghosts.get(id)
    if (g) g.info.busy = on
  }

  /** A short glow when this visitor sends a comment (it fades back like the talking glow). */
  flash(id: string): void {
    const g = this.ghosts.get(id)
    if (g && !g.leaving) g.glow = Math.max(g.glow, 1.6)
  }

  leave(id: string): void {
    const g = this.ghosts.get(id)
    if (!g || g.leaving) return
    g.leaving = true
    this.release(g)
  }

  /** A station appeared (live add): figures waiting at the entrance for it walk over. */
  relocate(id: string): void {
    for (const g of this.ghosts.values()) if (!g.leaving && !g.resolved && g.info.at === id) this.place(g, id, false)
  }

  update(dt: number, time: number, camera: THREE.Camera): void {
    const cam = camera.position
    for (const [id, g] of this.ghosts) {
      // walk
      if (g.t < 1) {
        g.t = Math.min(1, g.t + dt / g.dur)
        const e = easeInOut(g.t)
        const prevX = g.pos.x
        const prevZ = g.pos.z
        if (g.polar) {
          const a0 = Math.atan2(g.from.x, -g.from.z)
          const a1 = Math.atan2(g.to.x, -g.to.z)
          const a = a0 + wrap(a1 - a0) * e
          const r = THREE.MathUtils.lerp(Math.hypot(g.from.x, g.from.z), Math.hypot(g.to.x, g.to.z), e)
          g.pos.set(Math.sin(a) * r, 0, -Math.cos(a) * r)
        }
        else {
          g.pos.lerpVectors(g.from, g.to, e)
        }
        const dx = g.pos.x - prevX
        const dz = g.pos.z - prevZ
        if (dx * dx + dz * dz > 1e-8) g.yaw += wrap(Math.atan2(dx, dz) - g.yaw) * (1 - Math.exp(-dt * 6))
      }
      else {
        g.yaw += wrap(g.restYaw - g.yaw) * (1 - Math.exp(-dt * 3))
      }
      const walking = g.t < 1 ? Math.sin(Math.PI * g.t) : 0

      // appear / vanish
      g.life = g.leaving ? g.life - dt / 1.1 : Math.min(1, g.life + dt / 1.4)
      if (g.leaving && g.life <= 0) {
        this.dispose(g)
        this.ghosts.delete(id)
        continue
      }
      g.glow += ((g.info.busy ? 1 : 0) - g.glow) * (1 - Math.exp(-dt * 3))

      const rise = g.leaving ? (1 - g.life) * 0.7 : (g.life - 1) * 0.3
      g.root.position.set(g.pos.x, 0.05 + Math.sin(time * 1.3 + g.phase) * 0.035 + rise, g.pos.z)
      g.root.rotation.y = g.yaw
      g.root.rotation.x = walking * 0.12

      // never block your own view: fade figures close to the camera
      const d = Math.hypot(cam.x - g.pos.x, cam.z - g.pos.z)
      const vis = Math.max(0, g.life) * smooth(0.9, 2.6, d)
      const u = g.body.material.uniforms
      u.uOpacity.value = vis
      u.uTime.value = time + g.phase
      u.uGlow.value = g.glow
      const pulse = 0.5 + 0.5 * Math.sin(time * 3.2 + g.phase)
      g.halo.material.opacity = g.glow * vis * (0.3 + 0.35 * pulse)
      g.halo.scale.setScalar(1 + 0.18 * pulse * g.glow)
      g.halo.visible = g.halo.material.opacity > 0.01
      if (g.label) {
        g.label.material.opacity = vis * smooth(17, 8, d) * 0.95
        g.label.visible = g.label.material.opacity > 0.01
      }
      g.body.visible = vis > 0.005
    }
    this.cull(dt, cam)
  }

  // ── internals ──────────────────────────────────────────────────
  private place(g: Ghost, at: string | null, instant: boolean): void {
    this.release(g)
    let st = this.stationOf(at)
    g.resolved = !!st
    if (!st) st = this.stationOf(null)
    if (!st) return
    const key = g.resolved ? (at ?? ENTRANCE) : ENTRANCE
    const set = this.taken.get(key) ?? new Set<number>()
    this.taken.set(key, set)
    let slot = 0
    while (set.has(slot)) slot++
    set.add(slot)
    g.key = key
    g.slot = slot
    const { pos, yaw } = spotAt(st, slot)
    g.restYaw = yaw
    if (instant) {
      g.pos.copy(pos)
      g.yaw = yaw
      g.t = 1
      return
    }
    g.from.copy(g.pos)
    g.to.copy(pos)
    const dist = g.from.distanceTo(g.to)
    if (dist < 0.05) {
      g.t = 1
      return
    }
    g.t = 0
    g.dur = Math.min(5, Math.max(1.3, dist / 1.9))
    const r0 = Math.hypot(g.from.x, g.from.z)
    const r1 = Math.hypot(g.to.x, g.to.z)
    // round the rotunda instead of cutting through its centre (where the guide stands)
    g.polar = r0 > 2.2 && r1 > 2.2 && Math.abs(wrap(Math.atan2(g.to.x, -g.to.z) - Math.atan2(g.from.x, -g.from.z))) > 0.35
  }

  private release(g: Ghost): void {
    if (g.slot < 0) return
    this.taken.get(g.key)?.delete(g.slot)
    g.slot = -1
  }

  private dispose(g: Ghost): void {
    this.release(g)
    this.group.remove(g.root)
    g.body.material.dispose()
    g.halo.material.dispose()
    if (g.label) {
      g.label.material.map?.dispose()
      g.label.material.dispose()
    }
  }

  /** Many visitors: draw only the nearest MAX_DRAWN. */
  private cull(dt: number, cam: THREE.Vector3): void {
    if (this.ghosts.size <= MAX_DRAWN) {
      for (const g of this.ghosts.values()) g.root.visible = true
      return
    }
    this.cullTimer -= dt
    if (this.cullTimer > 0) return
    this.cullTimer = 0.5
    const list = [...this.ghosts.values()].sort((a, b) => this.tmp.copy(a.pos).distanceToSquared(cam) - this.tmp.copy(b.pos).distanceToSquared(cam))
    list.forEach((g, i) => { g.root.visible = i < MAX_DRAWN })
  }
}

/** The floor spot for the n-th figure at a station, and the way it faces (towards the work). */
function spotAt(st: Station, n: number): { pos: THREE.Vector3, yaw: number } {
  const cam = st.camera.position
  const tgt = st.camera.target
  const fwd = new THREE.Vector3(tgt.x - cam.x, 0, tgt.z - cam.z).normalize()
  const right = new THREE.Vector3(-fwd.z, 0, fwd.x)
  let side: number
  let ahead: number
  if (n < SPOTS.length) [side, ahead] = SPOTS[n]
  else {
    // the rest: a widening ring behind the camera (seen from elsewhere in the hall)
    const k = n - SPOTS.length
    const a = k * 2.39996 // golden angle
    const r = 2.4 + 0.5 * Math.floor(k / 7)
    side = Math.sin(a) * r
    ahead = -1.2 + Math.cos(a) * r * 0.6
  }
  const pos = new THREE.Vector3(cam.x, 0, cam.z).addScaledVector(right, side).addScaledVector(fwd, ahead)
  const len = Math.hypot(pos.x, pos.z)
  if (len > HALL_R) pos.multiplyScalar(HALL_R / len)
  // keep clear of the guide
  const g = st.guideSpot
  const dg = Math.hypot(pos.x - g.x, pos.z - g.z)
  if (dg < 0.8) pos.addScaledVector(right, Math.sign(side || 1) * (0.8 - dg + 0.1))
  return { pos, yaw: Math.atan2(tgt.x - pos.x, tgt.z - pos.z) }
}
