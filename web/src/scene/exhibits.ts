// Exhibits on the wall ring: gold/walnut frame, cover (or video), nameplate, pedestal with a
// floating gem, a spotlight and a floor light pool. Focus brightens one and dims the others.
// Reserved slots hold an empty "NEXT" frame; a live-added exhibit materialises there and its
// poster / nameplate are redrawn while the card is being written.
import * as THREE from 'three'
import type { ExhibitCard } from '../types'
import { HALL, type ExhibitSlot } from './layout'
import {
  blobTexture, coverFit, emptyPlate, emptyPoster, fallbackCover, hashHue, LivePoster, loadCover, nameplateTexture,
} from './textures'

/** exhibit = ready card; live = being written right now; empty = reserved frame. */
type Kind = 'exhibit' | 'live' | 'empty'

interface ExhibitView {
  card: ExhibitCard
  slot: ExhibitSlot
  kind: Kind
  group: THREE.Group
  picture: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>
  cover: THREE.Texture
  coverUrl: string | null
  plate: THREE.MeshBasicMaterial
  spot: THREE.SpotLight
  pool: THREE.MeshBasicMaterial
  gem: THREE.Mesh<THREE.OctahedronGeometry, THREE.MeshStandardMaterial>
  live: LivePoster | null
  pickables: THREE.Object3D[]
  level: number
  hover: number
  appear: number
  leaving: boolean
  flash: number
  video: HTMLVideoElement | null
  videoTex: THREE.VideoTexture | null
}

export interface Exhibits {
  group: THREE.Group
  setFocus(id: string | null): void
  setHover(id: string | null): void
  /** Exhibit id under the ray, if any. */
  pick(raycaster: THREE.Raycaster): string | null
  update(dt: number, time: number): void
  /** An empty frame becomes a live exhibit (the slot was already renamed to card.id). */
  fill(slot: ExhibitSlot, card: ExhibitCard): void
  /** Card fields changed while it is written: redraw poster / nameplate, load a new cover. */
  refresh(card: ExhibitCard, label?: string): void
  /** The card is finished: final cover, clickable, flash. */
  reveal(card: ExhibitCard): void
  /** The exhibit goes away and its frame is empty again (failed / removed live add). */
  clear(id: string): void
  /** World position of the picture centre. */
  pictureCenter(id: string, out: THREE.Vector3): boolean
}

const easeOutBack = (t: number) => {
  const c1 = 1.70158
  const c3 = c1 + 1
  return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2
}

export function createExhibits(scene: THREE.Scene, cards: ExhibitCard[], slots: ExhibitSlot[], gold: THREE.Material): Exhibits {
  const group = new THREE.Group()
  group.name = 'exhibits'
  scene.add(group)

  const walnut = new THREE.MeshStandardMaterial({ color: '#5e3b27', roughness: 0.45, metalness: 0.05 })
  const liner = new THREE.MeshStandardMaterial({ color: '#ece2cf', roughness: 0.9 })
  const marble = new THREE.MeshStandardMaterial({ color: '#1d1a22', roughness: 0.2, envMapIntensity: 1.0 }) // black plinths
  const poolTex = blobTexture('rgba(255,236,200,1)', 'rgba(255,236,200,0)')
  const shared = new Set<unknown>([walnut, liner, marble, poolTex, gold])
  let emptyCover: THREE.Texture | null = null
  let emptyPlateTex: THREE.Texture | null = null

  const W = HALL.frameW
  const H = HALL.frameH
  const bar = 0.13
  const views: ExhibitView[] = []
  let focusId: string | null = null
  let hoverId: string | null = null

  function build(card: ExhibitCard, slot: ExhibitSlot, kind: Kind): ExhibitView {
    const g = new THREE.Group()
    g.name = `exhibit:${card.id}`
    g.position.copy(slot.wallPoint).setY(0)
    g.lookAt(g.position.clone().add(slot.inward))
    group.add(g)

    // backboard + liner
    const board = new THREE.Mesh(new THREE.BoxGeometry(W + 0.62, H + 0.62, 0.05), walnut)
    board.position.set(0, HALL.frameY, 0.03)
    const lin = new THREE.Mesh(new THREE.BoxGeometry(W + 0.12, H + 0.12, 0.04), liner)
    lin.position.set(0, HALL.frameY, 0.07)
    g.add(board, lin)

    // gold frame bars
    const hBar = new THREE.BoxGeometry(W + bar * 2 + 0.12, bar, 0.1)
    const vBar = new THREE.BoxGeometry(bar, H + 0.12, 0.1)
    const top = new THREE.Mesh(hBar, gold)
    top.position.set(0, HALL.frameY + H / 2 + 0.06 + bar / 2, 0.1)
    const bottom = top.clone()
    bottom.position.y = HALL.frameY - H / 2 - 0.06 - bar / 2
    const left = new THREE.Mesh(vBar, gold)
    left.position.set(-(W / 2 + 0.06 + bar / 2), HALL.frameY, 0.1)
    const right = left.clone()
    right.position.x = -left.position.x
    g.add(top, bottom, left, right)

    // picture (unlit so covers keep their true colours on a projector)
    const live = kind === 'live' ? new LivePoster(card) : null
    const cover = kind === 'empty' ? (emptyCover ??= emptyPoster()) : live ? live.texture : fallbackCover(card)
    const picMat = new THREE.MeshBasicMaterial({ map: cover, toneMapped: false })
    const picture = new THREE.Mesh(new THREE.PlaneGeometry(W, H), picMat)
    picture.position.set(0, HALL.frameY, 0.095)
    g.add(picture)

    // nameplate
    const plateTex = kind === 'empty' ? (emptyPlateTex ??= emptyPlate()) : nameplateTexture(card)
    const plateMat = new THREE.MeshBasicMaterial({ map: plateTex, toneMapped: false, transparent: true })
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(1.7, 0.53), plateMat)
    plate.position.set(0, HALL.plateY, 0.04)
    g.add(plate)

    // pedestal with floating gem (left of the frame; the guide stands on the right)
    const ped = new THREE.Group()
    ped.position.set(-(W / 2 + 0.5), 0, 0.75)
    const column = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.24, 0.92, 24), marble)
    column.position.y = 0.46
    const capTop = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.27, 0.05, 24), gold)
    capTop.position.y = 0.94
    const capBot = capTop.clone()
    capBot.position.y = 0.025
    const hue = hashHue(card.id) / 360
    const gemMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setHSL(hue, 0.6, 0.75),
      emissive: new THREE.Color().setHSL(hue, 0.8, 0.55),
      emissiveIntensity: 0.6,
      metalness: 0.2,
      roughness: 0.15,
      flatShading: true,
    })
    const gem = new THREE.Mesh(new THREE.OctahedronGeometry(0.13), gemMat)
    gem.position.y = 1.22
    gem.visible = kind !== 'empty'
    ped.add(column, capTop, capBot, gem)
    g.add(ped)

    // spotlight (no shadows)
    const spot = new THREE.SpotLight(new THREE.Color('#fff0d8'), 20, 0, 0.44, 0.75, 2)
    spot.position.set(0, 5.9, 2.7)
    spot.target.position.set(0, HALL.frameY - 0.35, 0)
    g.add(spot, spot.target)

    // light pool on the floor
    const poolMat = new THREE.MeshBasicMaterial({ map: poolTex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.2 })
    const pool = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 3.2), poolMat)
    pool.rotation.x = -Math.PI / 2
    pool.position.set(0.3, 0.012, 1.6)
    g.add(pool)

    const view: ExhibitView = {
      card, slot, kind, group: g, picture, cover, coverUrl: null, plate: plateMat, spot, pool: poolMat, gem, live,
      pickables: [board, top, bottom, left, right, picture, plate, column, gem],
      level: 0.4, hover: 0, appear: kind === 'live' ? 0 : 1, leaving: false, flash: 0, video: null, videoTex: null,
    }
    for (const o of view.pickables) o.userData.exhibitId = card.id
    if (kind !== 'empty' && card.cover) setCover(view, card.cover)
    views.push(view)
    return view
  }

  function setCover(v: ExhibitView, url: string): void {
    if (v.coverUrl === url) return
    v.coverUrl = url
    loadCover(url, (t) => {
      if (v.leaving || v.coverUrl !== url) {
        t.dispose()
        return
      }
      v.cover = t
      v.flash = Math.max(v.flash, 0.6)
      if (!v.videoTex || v.picture.material.map !== v.videoTex) {
        v.picture.material.map = t
        v.picture.material.needsUpdate = true
      }
    })
  }

  function setPlate(v: ExhibitView): void {
    const old = v.plate.map
    v.plate.map = nameplateTexture(v.card)
    v.plate.needsUpdate = true
    if (old && old !== emptyPlateTex) old.dispose()
  }

  function dispose(v: ExhibitView): void {
    group.remove(v.group)
    v.video?.pause()
    v.videoTex?.dispose()
    v.group.traverse((o) => {
      const mesh = o as THREE.Mesh
      if (!mesh.isMesh) return
      mesh.geometry.dispose()
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const m of mats) {
        if (shared.has(m)) continue
        const map = (m as THREE.MeshBasicMaterial).map
        if (map && map !== emptyCover && map !== emptyPlateTex && !shared.has(map)) map.dispose()
        m.dispose()
      }
    })
    v.live?.texture.dispose()
    const i = views.indexOf(v)
    if (i >= 0) views.splice(i, 1)
  }

  const byId = (id: string) => views.find(v => v.card.id === id && !v.leaving)

  cards.forEach((card, i) => { if (slots[i]) build(card, slots[i], 'exhibit') })
  slots.slice(cards.length).forEach((slot) => {
    build({ ...emptyCard(), id: slot.id }, slot, 'empty')
  })

  function ensureVideo(v: ExhibitView): void {
    if (!v.card.video || v.video) return
    const el = document.createElement('video')
    el.src = v.card.video
    el.muted = true
    el.loop = true
    el.playsInline = true
    el.crossOrigin = 'anonymous'
    el.preload = 'auto'
    const vt = new THREE.VideoTexture(el)
    vt.colorSpace = THREE.SRGBColorSpace
    el.addEventListener('loadedmetadata', () => coverFit(vt, el.videoWidth / el.videoHeight))
    v.video = el
    v.videoTex = vt
  }

  function applyFocusMedia(): void {
    for (const v of views) {
      if (v.kind !== 'exhibit') continue
      const focused = v.card.id === focusId
      if (focused && v.card.video) {
        ensureVideo(v)
        v.video!.play().catch(() => { /* autoplay blocked: keep the cover */ })
        v.picture.material.map = v.videoTex
      }
      else {
        v.video?.pause()
        v.picture.material.map = v.cover
      }
      v.picture.material.needsUpdate = true
    }
  }

  const ray: THREE.Intersection[] = []

  return {
    group,
    setFocus(id) {
      if (id === focusId) return
      focusId = id
      applyFocusMedia()
    },
    setHover(id) {
      hoverId = id
    },
    pick(raycaster) {
      ray.length = 0
      const targets = views.filter(v => v.kind === 'exhibit' && !v.leaving).flatMap(v => v.pickables)
      raycaster.intersectObjects(targets, false, ray)
      return (ray[0]?.object.userData.exhibitId as string | undefined) ?? null
    },
    fill(slot, card) {
      const old = views.find(v => v.slot === slot && !v.leaving)
      if (old) {
        old.leaving = true
        // keep the number of lights constant: N+1 lights would recompile every lit shader (a visible hitch)
        old.spot.visible = false
      }
      const v = build(card, slot, 'live')
      v.flash = 1
    },
    refresh(card, label) {
      const v = byId(card.id)
      if (!v || v.kind === 'empty') return
      v.card = card
      if (v.live && v.kind === 'live') v.live.draw(label ?? '')
      if (card.cover) setCover(v, card.cover)
      setPlate(v)
    },
    reveal(card) {
      const v = byId(card.id)
      if (!v) return
      v.card = card
      v.kind = 'exhibit'
      for (const o of v.pickables) o.userData.exhibitId = card.id
      if (card.cover) {
        setCover(v, card.cover)
      }
      else {
        v.cover = fallbackCover(card)
        v.picture.material.map = v.cover
        v.picture.material.needsUpdate = true
      }
      setPlate(v)
      v.flash = 1
      if (card.id === focusId) applyFocusMedia()
    },
    clear(id) {
      const v = byId(id)
      if (!v) return
      v.leaving = true
      v.spot.visible = false
      build({ ...emptyCard(), id: v.slot.id }, v.slot, 'empty').appear = 0
    },
    pictureCenter(id, out) {
      const v = byId(id)
      if (!v) return false
      out.set(0, HALL.frameY, 0.2)
      v.group.localToWorld(out)
      return true
    },
    update(dt, time) {
      const k = 1 - Math.exp(-dt * 3.2)
      for (const v of [...views]) {
        if (v.leaving) {
          v.appear -= dt / 0.45
          if (v.appear <= 0) {
            dispose(v)
            continue
          }
        }
        else if (v.appear < 1) {
          v.appear = Math.min(1, v.appear + dt / 1.1)
        }
        v.flash *= Math.exp(-dt * 1.8)
        const empty = v.kind === 'empty'
        const target = empty ? 0.25 : focusId === null ? 0.42 : v.card.id === focusId ? 1 : 0.12
        v.level += (target - v.level) * k
        v.hover += ((v.card.id === hoverId ? 1 : 0) - v.hover) * (1 - Math.exp(-dt * 10))
        const lv = v.level
        const ready = v.kind === 'exhibit' ? (v.card.ready ? 1 : 0.8) : empty ? 0.92 : 0.86 + 0.14 * Math.sin(time * 3.2)
        const bright = (0.66 + 0.34 * lv + 0.12 * v.hover) * ready + v.flash * 0.7
        v.picture.material.color.setScalar(Math.min(1.8, bright))
        v.plate.color.setScalar(0.78 + 0.22 * lv + 0.08 * v.hover)
        const shown = v.leaving ? Math.max(0, v.appear) : easeOutBack(Math.max(0, v.appear))
        v.spot.intensity = (6 + 70 * lv ** 1.3 + 14 * v.hover + 40 * v.flash) * Math.min(1, Math.max(0, v.appear) * 1.5)
        v.pool.opacity = (0.08 + 0.55 * lv + 0.15 * v.hover) * Math.min(1, Math.max(0, v.appear))
        v.gem.rotation.y = time * (0.6 + lv * 0.8 + (v.kind === 'live' ? 3 : 0))
        v.gem.position.y = 1.22 + Math.sin(time * 1.4 + v.card.id.length) * 0.04
        v.gem.material.emissiveIntensity = 0.35 + 1.1 * lv + 0.5 * v.hover + v.flash
        v.group.scale.setScalar(Math.max(0.0001, shown) * (1 + 0.012 * v.hover))
      }
    },
  }
}

function emptyCard(): ExhibitCard {
  return {
    id: '', repo: '', url: '', title: '', tagline: '', summary: '', highlights: [], tech: [],
    stats: { stars: 0, language: null, updated_at: null }, cover: null, video: null, demo: null, ready: false,
  }
}
