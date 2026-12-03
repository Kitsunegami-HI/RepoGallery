// Camera rig: eased flights between stations (polar interpolation around the rotunda)
// plus a gentle idle drift and a subtle pointer parallax.
import * as THREE from 'three'
import type { CameraPose } from './layout'

interface Flight {
  from: CameraPose
  to: CameraPose
  t: number
  duration: number
  polar: boolean
  midFired: boolean
  onMid?: () => void
  onDone?: () => void
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)

function toPolar(v: THREE.Vector3): { a: number, r: number, y: number } {
  return { a: Math.atan2(v.x, -v.z), r: Math.hypot(v.x, v.z), y: v.y }
}

function wrap(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2
  while (a < -Math.PI) a += Math.PI * 2
  return a
}

export class CameraRig {
  readonly camera: THREE.PerspectiveCamera
  private pos = new THREE.Vector3()
  private target = new THREE.Vector3()
  private flight: Flight | null = null
  private drift = 0
  private pointer = new THREE.Vector2()
  private pointerSmooth = new THREE.Vector2()
  private tmp = new THREE.Vector3()
  private right = new THREE.Vector3()
  /** 0 disables idle drift / parallax (e.g. stage mode wants steadier framing). */
  driftScale = 1

  constructor(camera: THREE.PerspectiveCamera) {
    this.camera = camera
  }

  get moving(): boolean { return this.flight !== null }

  /** Where the camera will be once the current flight finishes. */
  get destination(): CameraPose {
    return this.flight ? this.flight.to : { position: this.pos.clone(), target: this.target.clone() }
  }

  jumpTo(pose: CameraPose): void {
    this.flight = null
    this.pos.copy(pose.position)
    this.target.copy(pose.target)
  }

  flyTo(pose: CameraPose, opts: { duration?: number, onMid?: () => void, onDone?: () => void } = {}): void {
    // finish a pending flight's midpoint callback so the guide is never left behind
    if (this.flight && !this.flight.midFired) this.flight.onMid?.()
    const from = { position: this.pos.clone(), target: this.target.clone() }
    const a = toPolar(from.position)
    const b = toPolar(pose.position)
    const polar = Math.abs(wrap(b.a - a.a)) < 2.0 && a.r > 1 && b.r > 1
    this.flight = {
      from,
      to: { position: pose.position.clone(), target: pose.target.clone() },
      t: 0,
      duration: opts.duration ?? 1.6,
      polar,
      midFired: false,
      onMid: opts.onMid,
      onDone: opts.onDone,
    }
  }

  setPointer(nx: number, ny: number): void {
    this.pointer.set(nx, ny)
  }

  update(dt: number, time: number): void {
    const f = this.flight
    if (f) {
      f.t = Math.min(1, f.t + dt / f.duration)
      const e = easeInOut(f.t)
      if (f.polar) {
        const a = toPolar(f.from.position)
        const b = toPolar(f.to.position)
        const ang = a.a + wrap(b.a - a.a) * e
        const r = THREE.MathUtils.lerp(a.r, b.r, e)
        const y = THREE.MathUtils.lerp(a.y, b.y, e)
        this.pos.set(Math.sin(ang) * r, y, -Math.cos(ang) * r)
      }
      else {
        this.pos.lerpVectors(f.from.position, f.to.position, e)
        this.pos.y += Math.sin(Math.PI * e) * 0.9
      }
      this.target.lerpVectors(f.from.target, f.to.target, e)
      if (!f.midFired && f.t >= 0.5) {
        f.midFired = true
        f.onMid?.()
      }
      if (f.t >= 1) {
        this.flight = null
        f.onDone?.()
      }
      this.drift = Math.max(0, this.drift - dt * 2)
    }
    else {
      this.drift = Math.min(1, this.drift + dt * 0.4)
    }

    const d = this.drift * this.driftScale
    this.pointerSmooth.lerp(this.pointer, 1 - Math.exp(-dt * 2))
    this.camera.position.copy(this.pos)
    this.tmp.copy(this.target)
    // idle drift: slow breathing orbit
    this.right.subVectors(this.target, this.pos).cross(this.camera.up).normalize()
    const sway = Math.sin(time * 0.17) * 0.16 + this.pointerSmooth.x * 0.18
    this.camera.position.addScaledVector(this.right, sway * d)
    this.camera.position.y += (Math.sin(time * 0.23) * 0.05 - this.pointerSmooth.y * 0.08) * d
    this.tmp.addScaledVector(this.right, sway * d * 0.25)
    this.tmp.y += Math.sin(time * 0.31) * 0.02 * d
    this.camera.lookAt(this.tmp)
  }
}
