// Assembles renderer, hall, exhibits, camera rig, effects and the guide; handles stations,
// hover and click picking.
import * as THREE from 'three'
import type { AvatarHandle } from '../contracts'
import type { ExhibitCard, GalleryPayload } from '../types'
import { Sparkles, contactShadow } from './fx'
import { createExhibits, type Exhibits } from './exhibits'
import { Ghosts } from './ghosts'
import { createHall, type Hall } from './hall'
import { computeLayout, HALL, isReserved, type Layout, renameSlot, RESERVED_PREFIX, type Station } from './layout'
import { createProfilePanel, PROFILE_ID, profileStation, type ProfilePanel } from './profile'
import { CameraRig } from './rig'
import { blobTexture } from './textures'

export interface StageOptions {
  interactive: boolean
  onExhibitClick?: (id: string) => void
  /** Fires when a focus move starts (exhibit id or null for the entrance). */
  onFocus?: (id: string | null) => void
}

export class Stage {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly camera: THREE.PerspectiveCamera
  readonly rig: CameraRig
  readonly layout: Layout
  /** Other visitors in the hall (translucent figures). */
  readonly ghosts: Ghosts
  private hall: Hall
  private exhibits: Exhibits
  private profile: ProfilePanel | null = null
  private sparkles = new Sparkles()
  private shadow = contactShadow()
  private faceLight: THREE.DirectionalLight
  /** The guide's own spotlight and the pool of light at her feet: she stands out in the dark hall. */
  private guideLight = new THREE.SpotLight(new THREE.Color('#fff1de'), 0, 0, 0.36, 0.85, 2)
  private guidePool = new THREE.Mesh(
    new THREE.PlaneGeometry(2.6, 2.6),
    new THREE.MeshBasicMaterial({ map: blobTexture('rgba(255,236,206,1)', 'rgba(255,236,206,0)'), transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.32 }),
  )
  private avatar: AvatarHandle | null = null
  private _focus: string | null = null
  private time = 0
  private pointerNdc = new THREE.Vector2()
  private pointerActive = false
  private raycaster = new THREE.Raycaster()
  private hoverId: string | null = null
  private head = new THREE.Vector3()
  private readonly opts: StageOptions

  constructor(container: HTMLElement, gallery: GalleryPayload, opts: StageOptions) {
    this.opts = opts
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75))
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.0
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.domElement.className = 'stage-canvas'
    container.appendChild(renderer.domElement)
    this.renderer = renderer

    this.camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 80)
    this.scene.add(this.camera)
    this.rig = new CameraRig(this.camera)

    this.layout = computeLayout(gallery.exhibits.map(e => e.id), gallery.live_add?.reserve ?? 0)
    this.hall = createHall(this.scene, renderer, this.layout)
    this.exhibits = createExhibits(this.scene, gallery.exhibits, this.layout.slots, this.hall.goldMaterial)
    if (gallery.profile) {
      this.profile = createProfilePanel(this.scene, gallery.profile, this.hall.goldMaterial)
      this.layout.stations.set(PROFILE_ID, profileStation())
    }
    this.scene.add(this.sparkles.group, this.shadow)
    this.shadow.visible = false
    this.ghosts = new Ghosts(id => this.station(id), { onAppear: at => this.sparkles.emit(at, 1.8, 0.45) })
    this.scene.add(this.ghosts.group)

    // Soft light that follows the camera so the guide's face is lit at every station.
    this.faceLight = new THREE.DirectionalLight(new THREE.Color('#fff4ea'), 0.95)
    this.scene.add(this.faceLight, this.faceLight.target)
    this.guidePool.rotation.x = -Math.PI / 2
    this.guidePool.visible = false
    this.scene.add(this.guideLight, this.guideLight.target, this.guidePool)

    this.rig.jumpTo(this.layout.establishing)
    this.resize()
    window.addEventListener('resize', () => this.resize())

    if (opts.interactive) this.bindPointer()
  }

  get focusedId(): string | null { return this._focus }

  station(id: string | null): Station | undefined {
    return this.layout.stations.get(id)
  }

  setAvatar(avatar: AvatarHandle): void {
    this.avatar = avatar
    this.scene.add(avatar.root)
    this.shadow.visible = true
    this.guideLight.intensity = 46
    this.guidePool.visible = true
    const st = this.station(this._focus)!
    avatar.root.position.copy(st.guideSpot)
    avatar.faceTowards(st.camera.position, true)
    avatar.resetPhysics()
    avatar.setLookTarget('camera')
  }

  /** Opening flight from the establishing shot to the entrance. */
  enter(duration = 2.6): void {
    const st = this.station(null)!
    this._focus = null
    this.exhibits.setFocus(null)
    this.opts.onFocus?.(null)
    this.rig.flyTo(st.camera, { duration })
  }

  /** Move camera and guide to a station. Returns false for unknown ids. */
  focus(id: string | null, opts: { duration?: number } = {}): boolean {
    const st = this.station(id)
    if (!st) return false
    if (id === this._focus) return true // e.g. the server confirming an optimistic move
    this._focus = id
    this.exhibits.setFocus(id)
    this.opts.onFocus?.(id)
    this.rig.flyTo(st.camera, {
      duration: opts.duration ?? 1.6,
      onMid: () => this.placeGuide(st),
    })
    return true
  }

  // ── live add ──────────────────────────────────────────────────
  get hasFreeFrame(): boolean {
    return this.layout.slots.some(s => isReserved(s.id))
  }

  /** A repository is being added: the first empty frame becomes it. False when no frame is free. */
  addPending(card: ExhibitCard): boolean {
    if (this.layout.stations.has(card.id)) return true
    const slot = this.layout.slots.find(s => isReserved(s.id))
    if (!slot) return false
    const reserved = slot.id
    renameSlot(this.layout, reserved, card.id)
    if (this._focus === reserved) this._focus = card.id
    this.exhibits.fill(slot, card)
    this.burstAt(card.id)
    this.ghosts.relocate(card.id)
    return true
  }

  /** Poster / nameplate follow the card while it is being written. */
  updateLive(card: ExhibitCard, label: string): void {
    this.exhibits.refresh(card, label)
  }

  revealExhibit(card: ExhibitCard): void {
    if (!this.layout.stations.has(card.id) && !this.addPending(card)) return
    this.exhibits.reveal(card)
    this.burstAt(card.id)
    window.setTimeout(() => this.burstAt(card.id), 260)
  }

  /** A live-added exhibit goes away; its frame is empty again. */
  removeExhibit(id: string): void {
    if (!this.layout.stations.has(id)) return
    let n = 0
    while (this.layout.stations.has(`${RESERVED_PREFIX}${n}`)) n++
    const free = `${RESERVED_PREFIX}${n}`
    renameSlot(this.layout, id, free)
    this.exhibits.clear(id)
    if (this._focus === id) {
      this._focus = free
      this.focus(null)
    }
  }

  private burstAt(id: string): void {
    const at = new THREE.Vector3()
    if (!this.exhibits.pictureCenter(id, at)) return
    at.y = HALL.frameY - HALL.frameH * 0.75
    this.sparkles.emit(at, HALL.frameH * 1.5, 1.5)
  }

  private placeGuide(st: Station): void {
    const a = this.avatar
    if (!a) return
    if (a.root.position.distanceToSquared(st.guideSpot) < 0.01) return
    this.sparkles.emit(a.root.position, a.height)
    a.root.position.copy(st.guideSpot)
    a.faceTowards(st.camera.position, true)
    a.resetPhysics()
    a.setLookTarget('camera')
    this.sparkles.emit(st.guideSpot, a.height)
  }

  update(dt: number): void {
    this.time += dt
    this.rig.update(dt, this.time)
    this.hall.update(this.time)
    this.exhibits.update(dt, this.time)
    this.profile?.update(dt, this.time, this._focus, this.hoverId)
    this.sparkles.update(dt)
    this.ghosts.update(dt, this.time, this.camera)

    if (this.opts.interactive && this.pointerActive && !this.rig.moving) {
      this.raycaster.setFromCamera(this.pointerNdc, this.camera)
      this.setHover(this.exhibits.pick(this.raycaster) ?? this.profile?.pick(this.raycaster) ?? null)
    }
    else if (this.hoverId) {
      this.setHover(null)
    }

    const a = this.avatar
    if (a) {
      this.shadow.position.set(a.root.position.x, 0.015, a.root.position.z)
      this.guidePool.position.set(a.root.position.x, 0.013, a.root.position.z)
      // from above and a little towards the camera, so the face is lit and the light falls on the floor around her
      this.guideLight.position.set(a.root.position.x, 5.6, a.root.position.z)
        .lerp(new THREE.Vector3(this.camera.position.x, 5.6, this.camera.position.z), 0.22)
      this.guideLight.target.position.set(a.root.position.x, 0.9, a.root.position.z)
      a.update(dt, this.camera)
      a.getHeadPosition(this.head)
    }
    else {
      this.head.copy(this.station(this._focus)!.guideSpot).setY(1.4)
    }
    this.faceLight.position.copy(this.camera.position).add(new THREE.Vector3(0, 0.6, 0))
    this.faceLight.target.position.copy(this.head)
  }

  render(): void {
    this.renderer.render(this.scene, this.camera)
  }

  private setHover(id: string | null): void {
    if (id === this.hoverId) return
    this.hoverId = id
    this.exhibits.setHover(id)
    this.renderer.domElement.style.cursor = id ? 'pointer' : ''
  }

  private bindPointer(): void {
    const el = this.renderer.domElement
    let down: { x: number, y: number } | null = null
    el.addEventListener('pointermove', (e) => {
      const r = el.getBoundingClientRect()
      this.pointerNdc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
      this.pointerActive = true
      this.rig.setPointer(this.pointerNdc.x, this.pointerNdc.y)
    })
    el.addEventListener('pointerleave', () => {
      this.pointerActive = false
      this.rig.setPointer(0, 0)
    })
    el.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY } })
    el.addEventListener('pointerup', (e) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return
      down = null
      const r = el.getBoundingClientRect()
      this.pointerNdc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
      this.raycaster.setFromCamera(this.pointerNdc, this.camera)
      const id = this.exhibits.pick(this.raycaster) ?? this.profile?.pick(this.raycaster) ?? null
      if (id) this.opts.onExhibitClick?.(id)
    })
  }

  resize(): void {
    const w = window.innerWidth
    const h = window.innerHeight
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75))
    this.renderer.setSize(w, h)
    const aspect = w / h
    // keep the horizontal framing of a 16:9 40° view on narrow screens
    const hHalf = Math.atan(Math.tan(THREE.MathUtils.degToRad(20)) * (16 / 9))
    const vFov = aspect < 16 / 9 ? THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(hHalf) / aspect)) : 40
    // portrait phones: a little wider, and turned towards the guide (she stands at the left of every shot)
    const narrow = THREE.MathUtils.clamp((1.1 - aspect) / 0.6, 0, 1)
    this.camera.fov = Math.min(72 + 8 * narrow, vFov)
    this.rig.lookShift = THREE.MathUtils.degToRad(9) * narrow
    this.camera.aspect = aspect
    this.camera.updateProjectionMatrix()
    this.hall.resize(this.renderer.getDrawingBufferSize(new THREE.Vector2()).y, this.camera.fov)
  }
}
