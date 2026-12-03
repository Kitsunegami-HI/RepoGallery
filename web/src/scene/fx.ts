// Small effects: sparkle bursts (guide teleport) and a soft contact shadow.
import * as THREE from 'three'
import { blobTexture, dotTexture } from './textures'

const COUNT = 110
const LIFE = 1.4

interface Burst {
  points: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>
  vel: Float32Array
  age: number
}

export class Sparkles {
  readonly group = new THREE.Group()
  private bursts: Burst[] = []
  private map = dotTexture()

  constructor() {
    for (let b = 0; b < 3; b++) {
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(COUNT * 3), 3))
      const col = new Float32Array(COUNT * 3)
      const palette = [new THREE.Color('#ffe7a3'), new THREE.Color('#ffc4dd'), new THREE.Color('#d9c8ff'), new THREE.Color('#ffffff')]
      for (let i = 0; i < COUNT; i++) palette[i % palette.length].toArray(col, i * 3)
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3))
      const mat = new THREE.PointsMaterial({
        size: 0.09, map: this.map, vertexColors: true, transparent: true, depthWrite: false,
        blending: THREE.AdditiveBlending, opacity: 0, sizeAttenuation: true,
      })
      const points = new THREE.Points(geo, mat)
      points.frustumCulled = false
      points.visible = false
      this.group.add(points)
      this.bursts.push({ points, vel: new Float32Array(COUNT * 3), age: LIFE })
    }
  }

  /** Burst around a standing figure at `at` (floor point); `radius` widens it (e.g. around a frame). */
  emit(at: THREE.Vector3, height = 1.5, radius = 0.5): void {
    const b = this.bursts.reduce((a, c) => (c.age > a.age ? c : a))
    const pos = b.points.geometry.getAttribute('position') as THREE.BufferAttribute
    for (let i = 0; i < COUNT; i++) {
      const a = Math.random() * Math.PI * 2
      const r = (0.15 + Math.random() * 0.35) * (radius / 0.5)
      const y = Math.random() * height
      pos.setXYZ(i, at.x + Math.cos(a) * r, at.y + y, at.z + Math.sin(a) * r)
      const sp = 0.4 + Math.random() * 1.1
      b.vel[i * 3] = Math.cos(a) * sp
      b.vel[i * 3 + 1] = 0.3 + Math.random() * 1.4
      b.vel[i * 3 + 2] = Math.sin(a) * sp
    }
    pos.needsUpdate = true
    b.age = 0
    b.points.visible = true
  }

  update(dt: number): void {
    for (const b of this.bursts) {
      if (b.age >= LIFE) continue
      b.age += dt
      const pos = b.points.geometry.getAttribute('position') as THREE.BufferAttribute
      const arr = pos.array as Float32Array
      const drag = Math.exp(-dt * 2.2)
      for (let i = 0; i < COUNT; i++) {
        arr[i * 3] += b.vel[i * 3] * dt
        arr[i * 3 + 1] += b.vel[i * 3 + 1] * dt
        arr[i * 3 + 2] += b.vel[i * 3 + 2] * dt
        b.vel[i * 3] *= drag
        b.vel[i * 3 + 1] = b.vel[i * 3 + 1] * drag + 0.15 * dt
        b.vel[i * 3 + 2] *= drag
      }
      pos.needsUpdate = true
      const t = b.age / LIFE
      b.points.material.opacity = Math.min(1, t * 8) * (1 - t) ** 1.5
      b.points.material.size = 0.09 * (1 - t * 0.5) * (0.85 + 0.3 * Math.sin(b.age * 30))
      if (b.age >= LIFE) b.points.visible = false
    }
  }
}

/** Soft blob shadow that follows a target on the floor. */
export function contactShadow(): THREE.Mesh {
  const mat = new THREE.MeshBasicMaterial({
    map: blobTexture('rgba(70,40,60,0.38)', 'rgba(70,40,60,0)'),
    transparent: true,
    depthWrite: false,
  })
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 1.1), mat)
  m.rotation.x = -Math.PI / 2
  m.position.y = 0.015
  m.renderOrder = 1
  return m
}
