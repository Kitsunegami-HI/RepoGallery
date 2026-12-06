// The rotunda after dark, like most galleries: charcoal walls with pilasters, a dark dome with a
// faint skylight, black polished stone with gold rings, low ambient light — the works and the guide
// carry their own spotlights. Plus the light shaft, dust motes and the global lights.
import * as THREE from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { HALL, type Layout, polar } from './layout'
import { dotTexture, floorTexture } from './textures'

export const PALETTE = {
  wall: new THREE.Color('#25202c'),
  wainscot: new THREE.Color('#141118'),
  pilaster: new THREE.Color('#2e2836'),
  gold: new THREE.Color('#d6aa4f'),
  walnut: new THREE.Color('#6b4630'),
  domeRim: new THREE.Color('#121016'),
  domeMid: new THREE.Color('#1b1723'),
  sky: new THREE.Color('#5a5274'),
}

export interface Hall {
  group: THREE.Group
  goldMaterial: THREE.MeshStandardMaterial
  update(time: number): void
  /** Drawing-buffer height in px and vertical fov (deg), for point sizes. */
  resize(heightPx: number, fovDeg: number): void
}

export function createHall(scene: THREE.Scene, renderer: THREE.WebGLRenderer, layout: Layout): Hall {
  const group = new THREE.Group()
  group.name = 'hall'
  scene.add(group)

  // Gentle reflections without HDR files.
  const pmrem = new THREE.PMREMGenerator(renderer)
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
  scene.environment = envTex
  scene.environmentIntensity = 0.22
  pmrem.dispose()
  scene.background = new THREE.Color('#0b0a0e')

  const R = HALL.radius
  const H = HALL.wallHeight

  const goldMaterial = new THREE.MeshStandardMaterial({ color: PALETTE.gold, metalness: 1, roughness: 0.28, envMapIntensity: 1.6 })

  // Floor
  const floorMap = floorTexture()
  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(R, 96),
    new THREE.MeshStandardMaterial({ map: floorMap, roughness: 0.13, metalness: 0.0, envMapIntensity: 0.9 }),
  )
  floor.rotation.x = -Math.PI / 2
  floor.name = 'floor'
  group.add(floor)

  // Walls (inside of a cylinder)
  const wall = new THREE.Mesh(
    new THREE.CylinderGeometry(R, R, H, 128, 1, true),
    new THREE.MeshStandardMaterial({ color: PALETTE.wall, roughness: 0.82, side: THREE.BackSide }),
  )
  wall.position.y = H / 2
  group.add(wall)

  const wainscot = new THREE.Mesh(
    new THREE.CylinderGeometry(R - 0.03, R - 0.03, 0.85, 128, 1, true),
    new THREE.MeshStandardMaterial({ color: PALETTE.wainscot, roughness: 0.6, side: THREE.BackSide }),
  )
  wainscot.position.y = 0.425
  group.add(wainscot)

  const ringAt = (y: number, radius: number, tube: number) => {
    const m = new THREE.Mesh(new THREE.TorusGeometry(radius, tube, 6, 160), goldMaterial)
    m.rotation.x = Math.PI / 2
    m.position.y = y
    group.add(m)
  }
  ringAt(0.86, R - 0.04, 0.025)
  ringAt(0.04, R - 0.04, 0.05)
  ringAt(H - 0.15, R - 0.06, 0.07)
  ringAt(H + 0.02, R - 0.04, 0.05)

  // Pilasters (instanced shafts + gold capitals and bases)
  const n = layout.pilasterAngles.length
  const shaftGeo = new THREE.BoxGeometry(0.34, H - 0.4, 0.16)
  const capGeo = new THREE.BoxGeometry(0.5, 0.16, 0.24)
  const shafts = new THREE.InstancedMesh(shaftGeo, new THREE.MeshStandardMaterial({ color: PALETTE.pilaster, roughness: 0.62 }), n)
  const caps = new THREE.InstancedMesh(capGeo, goldMaterial, n * 2)
  const m4 = new THREE.Matrix4()
  const q = new THREE.Quaternion()
  const s1 = new THREE.Vector3(1, 1, 1)
  layout.pilasterAngles.forEach((a, i) => {
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), -a)
    m4.compose(polar(a, R - 0.08, (H - 0.4) / 2 + 0.2), q, s1)
    shafts.setMatrixAt(i, m4)
    m4.compose(polar(a, R - 0.1, H - 0.32), q, s1)
    caps.setMatrixAt(i * 2, m4)
    m4.compose(polar(a, R - 0.1, 0.95), q, s1)
    caps.setMatrixAt(i * 2 + 1, m4)
  })
  group.add(shafts, caps)

  // Dome: dark shader gradient with gold ribs and a faint skylight (self-lit).
  const domeMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: {
      uRim: { value: PALETTE.domeRim.clone() },
      uMid: { value: PALETTE.domeMid.clone() },
      uTop: { value: PALETTE.sky.clone() },
      uGold: { value: PALETTE.gold.clone() },
      uTime: { value: 0 },
    },
    vertexShader: /* glsl */`
      varying vec3 vPos;
      void main() {
        vPos = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uRim; uniform vec3 uMid; uniform vec3 uTop; uniform vec3 uGold; uniform float uTime;
      varying vec3 vPos;
      void main() {
        vec3 p = normalize(vPos);
        float h = clamp(p.y, 0.0, 1.0);
        vec3 col = mix(uRim, uMid, smoothstep(0.0, 0.6, h));
        // ribs + coffers
        float ang = atan(p.z, p.x);
        float rib = abs(sin(ang * 8.0));
        float ribLine = smoothstep(0.035, 0.0, 1.0 - rib) * smoothstep(0.92, 0.2, h);
        float band = smoothstep(0.012, 0.0, abs(fract(h * 5.0) - 0.5) - 0.48) * step(h, 0.85);
        col = mix(col, uGold * 0.55, (ribLine + band) * 0.4);
        // skylight
        float sky = smoothstep(0.86, 0.97, h);
        float shimmer = 0.04 * sin(uTime * 0.6 + ang * 3.0);
        col = mix(col, uTop, sky + shimmer * sky);
        col *= 0.92 + 0.12 * h;
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  })
  const dome = new THREE.Mesh(new THREE.SphereGeometry(R, 64, 24, 0, Math.PI * 2, 0, Math.PI / 2), domeMat)
  dome.position.y = H
  dome.scale.y = 0.62
  group.add(dome)

  // Light shaft from the skylight (additive, view-dependent falloff).
  const shaftMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: { uColor: { value: new THREE.Color('#ffe8c2') }, uTime: { value: 0 } },
    vertexShader: /* glsl */`
      varying float vH; varying vec3 vN; varying vec3 vView;
      void main() {
        vH = uv.y;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vView = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uColor; uniform float uTime;
      varying float vH; varying vec3 vN; varying vec3 vView;
      void main() {
        float edge = pow(abs(dot(vN, vView)), 1.6);
        float a = edge * smoothstep(0.0, 0.9, vH) * 0.05 * (0.9 + 0.1 * sin(uTime * 0.7));
        gl_FragColor = vec4(uColor, a);
      }`,
  })
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 3.4, H + 3.6, 48, 1, true), shaftMat)
  shaft.position.y = (H + 3.6) / 2
  group.add(shaft)

  // Lights: low cool ambient and a dim key from the skylight (no shadows; contact shadows are faked).
  // The spotlights on the works and on the guide do the rest.
  const hemi = new THREE.HemisphereLight(new THREE.Color('#8f88b8'), new THREE.Color('#2a2230'), 0.5)
  group.add(hemi)
  const key = new THREE.DirectionalLight(new THREE.Color('#d9d2ff'), 0.32)
  key.position.set(1.5, 12, 3)
  group.add(key)
  const warm = new THREE.PointLight(new THREE.Color('#ffc99a'), 9, 0, 2)
  warm.position.set(0, 5.2, 0)
  group.add(warm)

  // Dust motes drifting in the light.
  const dust = createDust(260)
  group.add(dust)

  return {
    group,
    goldMaterial,
    resize(heightPx: number, fovDeg: number) {
      ;(dust.material as THREE.ShaderMaterial).uniforms.uScale.value = heightPx / 2 / Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2)
    },
    update(time: number) {
      domeMat.uniforms.uTime.value = time
      shaftMat.uniforms.uTime.value = time
      ;(dust.material as THREE.ShaderMaterial).uniforms.uTime.value = time
    },
  }
}

function createDust(count: number): THREE.Points {
  const pos = new Float32Array(count * 3)
  const seed = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const r = Math.sqrt(Math.random()) * 7.5
    const a = Math.random() * Math.PI * 2
    pos[i * 3] = Math.cos(a) * r
    pos[i * 3 + 1] = 0.3 + Math.random() * 6
    pos[i * 3 + 2] = Math.sin(a) * r
    seed[i] = Math.random()
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  geo.setAttribute('seed', new THREE.BufferAttribute(seed, 1))
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uMap: { value: dotTexture() },
      uScale: { value: 1 },
    },
    vertexShader: /* glsl */`
      attribute float seed; uniform float uTime; uniform float uScale; varying float vA;
      void main() {
        vec3 p = position;
        float t = uTime * (0.05 + seed * 0.06);
        p.x += sin(t * 6.0 + seed * 40.0) * 0.35;
        p.z += cos(t * 5.0 + seed * 23.0) * 0.35;
        p.y = mod(p.y + t * 1.2, 6.3) + 0.2;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (0.022 + seed * 0.035) * uScale / -mv.z;
        vA = (0.35 + 0.65 * fract(seed * 7.13)) * smoothstep(0.2, 1.2, p.y) * (0.6 + 0.4 * sin(uTime * (0.8 + seed) + seed * 9.0));
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D uMap; varying float vA;
      void main() {
        float a = texture2D(uMap, gl_PointCoord).a * vA * 0.55;
        gl_FragColor = vec4(vec3(1.0, 0.93, 0.8), a);
      }`,
  })
  const pts = new THREE.Points(geo, mat)
  pts.frustumCulled = false
  return pts
}
