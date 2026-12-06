// Procedural canvas textures (no image assets needed).
import * as THREE from 'three'
import type { ExhibitCard } from '../types'

export const FONT = '"Yu Gothic UI","Hiragino Sans","Noto Sans JP",sans-serif'
export const SERIF = '"Yu Mincho","Hiragino Mincho ProN","Noto Serif JP",serif'

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return [c, c.getContext('2d')!]
}

function tex(c: HTMLCanvasElement, srgb = true): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c)
  if (srgb) t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = 4
  return t
}

export function hashHue(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return Math.abs(h) % 360
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
}

/** Fit text into maxW by shrinking, then ellipsis. */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number, size: number, minSize: number, weight: string, family: string): number {
  let s = size
  ctx.font = `${weight} ${s}px ${family}`
  while (ctx.measureText(text).width > maxW && s > minSize) {
    s -= 2
    ctx.font = `${weight} ${s}px ${family}`
  }
  return s
}

function ellipsize(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text
  let t = text
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1)
  return `${t}…`
}

/** Concentric gold rings on black polished stone, used as floor albedo. */
export function floorTexture(): THREE.CanvasTexture {
  const S = 2048
  const [c, ctx] = canvas(S, S)
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2)
  g.addColorStop(0, '#2b2632')
  g.addColorStop(0.55, '#1f1b25')
  g.addColorStop(1, '#15121a')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, S, S)
  // soft marble veins
  ctx.globalAlpha = 0.07
  for (let i = 0; i < 70; i++) {
    ctx.strokeStyle = i % 2 ? '#4d4456' : '#000000'
    ctx.lineWidth = 1 + Math.random() * 3
    ctx.beginPath()
    let x = Math.random() * S
    let y = Math.random() * S
    ctx.moveTo(x, y)
    for (let k = 0; k < 8; k++) {
      x += (Math.random() - 0.5) * 260
      y += (Math.random() - 0.5) * 260
      ctx.lineTo(x, y)
    }
    ctx.stroke()
  }
  ctx.globalAlpha = 1
  // concentric rings (radius in hall metres: canvas radius = 10 m)
  const ring = (rm: number, w: number, color: string, alpha: number) => {
    ctx.globalAlpha = alpha
    ctx.strokeStyle = color
    ctx.lineWidth = w
    ctx.beginPath()
    ctx.arc(S / 2, S / 2, (rm / 10) * (S / 2), 0, Math.PI * 2)
    ctx.stroke()
  }
  ring(1.2, 6, '#c9a24f', 0.6)
  ring(1.35, 2, '#c9a24f', 0.45)
  ring(3.2, 3, '#c9a24f', 0.4)
  ring(5.4, 10, '#5a4a68', 0.35)
  ring(5.6, 2, '#c9a24f', 0.4)
  ring(7.6, 3, '#c9a24f', 0.35)
  ring(9.4, 18, '#0c0a0f', 0.5)
  // star rosette in the centre
  ctx.globalAlpha = 0.34
  ctx.fillStyle = '#c9a24f'
  ctx.translate(S / 2, S / 2)
  for (let i = 0; i < 16; i++) {
    ctx.rotate(Math.PI / 8)
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(18, 105)
    ctx.lineTo(0, 120)
    ctx.lineTo(-18, 105)
    ctx.closePath()
    ctx.fill()
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  return tex(c)
}

/** Soft round sprite for points. */
export function dotTexture(): THREE.CanvasTexture {
  const [c, ctx] = canvas(64, 64)
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32)
  g.addColorStop(0, 'rgba(255,255,255,1)')
  g.addColorStop(0.35, 'rgba(255,255,255,0.55)')
  g.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 64, 64)
  return tex(c, false)
}

/** Radial blob for contact shadows and light pools. */
export function blobTexture(inner: string, outer: string): THREE.CanvasTexture {
  const [c, ctx] = canvas(128, 128)
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64)
  g.addColorStop(0, inner)
  g.addColorStop(1, outer)
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 128, 128)
  return tex(c, false)
}

/** Generated cover when the exhibit has none. */
export function fallbackCover(card: ExhibitCard): THREE.CanvasTexture {
  const W = 1280
  const H = 720
  const [c, ctx] = canvas(W, H)
  const hue = hashHue(card.id)
  const g = ctx.createLinearGradient(0, 0, W, H)
  g.addColorStop(0, `hsl(${hue} 70% 82%)`)
  g.addColorStop(0.55, `hsl(${(hue + 40) % 360} 65% 78%)`)
  g.addColorStop(1, `hsl(${(hue + 80) % 360} 60% 72%)`)
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, H)
  // soft bokeh
  for (let i = 0; i < 14; i++) {
    const x = (hashHue(card.id + i) / 360) * W
    const y = (hashHue(i + card.id) / 360) * H
    const r = 60 + (i * 37) % 160
    const b = ctx.createRadialGradient(x, y, 0, x, y, r)
    b.addColorStop(0, 'rgba(255,255,255,0.35)')
    b.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = b
    ctx.fillRect(x - r, y - r, r * 2, r * 2)
  }
  ctx.fillStyle = 'rgba(60,40,70,0.85)'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const s = fitText(ctx, card.title, W - 160, 112, 48, '700', FONT)
  ctx.fillText(card.title, W / 2, H / 2 - 30)
  ctx.font = `500 ${Math.round(s * 0.36)}px ${FONT}`
  ctx.fillStyle = 'rgba(60,40,70,0.6)'
  ctx.fillText(ellipsize(ctx, card.repo, W - 200), W / 2, H / 2 + s * 0.55)
  if (!card.ready) {
    ctx.fillStyle = 'rgba(255,255,255,0.75)'
    roundRect(ctx, W / 2 - 130, H - 150, 260, 70, 35)
    ctx.fill()
    ctx.fillStyle = 'rgba(90,70,100,0.9)'
    ctx.font = `600 36px ${FONT}`
    ctx.fillText('準備中…', W / 2, H - 115)
  }
  return tex(c)
}

/** Load a cover image and crop it to cover a 16:9 picture. */
export function loadCover(url: string, onReady: (t: THREE.Texture) => void): void {
  new THREE.TextureLoader().load(url, (t) => {
    t.colorSpace = THREE.SRGBColorSpace
    t.anisotropy = 4
    const img = t.image as { width: number, height: number }
    coverFit(t, img.width / img.height)
    onReady(t)
  }, undefined, () => { /* keep fallback */ })
}

export function coverFit(t: THREE.Texture, aspect: number, target = 16 / 9): void {
  if (!Number.isFinite(aspect) || aspect <= 0) return
  if (aspect > target) {
    const r = target / aspect
    t.repeat.set(r, 1)
    t.offset.set((1 - r) / 2, 0)
  }
  else {
    const r = aspect / target
    t.repeat.set(1, r)
    t.offset.set(0, (1 - r) / 2)
  }
}

/** Nameplate: title, tagline and tech chips on cream card with a gold rule. */
export function nameplateTexture(card: ExhibitCard): THREE.CanvasTexture {
  const W = 1024
  const H = 320
  const [c, ctx] = canvas(W, H)
  ctx.fillStyle = '#fffaf2'
  roundRect(ctx, 6, 6, W - 12, H - 12, 22)
  ctx.fill()
  ctx.strokeStyle = '#c9a24f'
  ctx.lineWidth = 5
  roundRect(ctx, 14, 14, W - 28, H - 28, 16)
  ctx.stroke()

  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = 'left'
  ctx.fillStyle = '#3d2c3e'
  fitText(ctx, card.title, W - 96, 74, 40, '700', FONT)
  ctx.fillText(card.title, 48, 108)
  ctx.fillStyle = '#c9a24f'
  ctx.fillRect(48, 128, 120, 4)

  ctx.fillStyle = '#6d5a6e'
  ctx.font = `500 34px ${FONT}`
  ctx.fillText(ellipsize(ctx, card.tagline || card.repo, W - 96), 48, 184)

  // chips
  let x = 48
  ctx.font = `600 26px ${FONT}`
  for (const t of card.tech.slice(0, 5)) {
    const w = ctx.measureText(t).width + 36
    if (x + w > W - 160) break
    const hue = hashHue(t)
    ctx.fillStyle = `hsl(${hue} 60% 90%)`
    roundRect(ctx, x, 222, w, 46, 23)
    ctx.fill()
    ctx.fillStyle = `hsl(${hue} 35% 32%)`
    ctx.fillText(t, x + 18, 254)
    x += w + 12
  }
  if (card.stats.stars > 0) {
    ctx.textAlign = 'right'
    ctx.fillStyle = '#b8892c'
    ctx.font = `700 32px ${FONT}`
    ctx.fillText(`★ ${card.stats.stars}`, W - 48, 256)
  }
  return tex(c)
}

/** An empty frame kept for a repository added live. */
export function emptyPoster(): THREE.CanvasTexture {
  const W = 1280
  const H = 720
  const [c, ctx] = canvas(W, H)
  const g = ctx.createLinearGradient(0, 0, W, H)
  g.addColorStop(0, '#f8f1e8')
  g.addColorStop(1, '#eee0d3')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, H)
  ctx.setLineDash([22, 16])
  ctx.strokeStyle = 'rgba(201,162,79,0.6)'
  ctx.lineWidth = 6
  roundRect(ctx, 70, 70, W - 140, H - 140, 30)
  ctx.stroke()
  ctx.setLineDash([])
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = 'rgba(190,148,62,0.9)'
  ctx.font = `700 72px ${SERIF}`
  ctx.fillText('✦  N E X T  ✦', W / 2, H / 2 - 50)
  ctx.fillStyle = 'rgba(110,90,112,0.75)'
  ctx.font = `500 42px ${FONT}`
  ctx.fillText('次の作品を待っています', W / 2, H / 2 + 50)
  return tex(c)
}

/** Placard on the empty frame's nameplate. */
export function emptyPlate(): THREE.CanvasTexture {
  return nameplateTexture({
    id: '__empty', repo: '', url: '', title: 'ここに次の展示', tagline: 'GitHub のリポジトリを足すと、ここに並びます',
    summary: '', highlights: [], tech: [], stats: { stars: 0, language: null, updated_at: null },
    cover: null, video: null, demo: null, ready: false,
  })
}

/** Poster of an exhibit that is being written right now; redrawn as the card streams in. */
export class LivePoster {
  readonly texture: THREE.CanvasTexture
  private readonly ctx: CanvasRenderingContext2D

  constructor(private readonly card: ExhibitCard) {
    const [c, ctx] = canvas(1280, 720)
    this.ctx = ctx
    this.texture = tex(c)
    this.draw('')
  }

  draw(label: string): void {
    const { ctx, card } = this
    const W = 1280
    const H = 720
    const hue = hashHue(card.id)
    const g = ctx.createLinearGradient(0, 0, W, H)
    g.addColorStop(0, `hsl(${hue} 55% 90%)`)
    g.addColorStop(1, `hsl(${(hue + 50) % 360} 50% 84%)`)
    ctx.fillStyle = g
    ctx.fillRect(0, 0, W, H)
    // faint code-like lines: "being written"
    ctx.fillStyle = 'rgba(90,70,110,0.08)'
    for (let i = 0; i < 16; i++) {
      const w = 160 + ((hashHue(card.id + i) / 360) * 760)
      roundRect(ctx, 120 + (i % 3) * 40, 70 + i * 36, w, 14, 7)
      ctx.fill()
    }
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = 'rgba(60,40,70,0.88)'
    const s = fitText(ctx, card.title, W - 180, 104, 44, '700', FONT)
    ctx.fillText(card.title, W / 2, H / 2 - 40)
    ctx.font = `500 ${Math.round(s * 0.34)}px ${FONT}`
    ctx.fillStyle = 'rgba(60,40,70,0.6)'
    ctx.fillText(ellipsize(ctx, card.repo, W - 220), W / 2, H / 2 + s * 0.5)
    if (label) {
      ctx.font = `600 34px ${FONT}`
      const w = Math.min(W - 160, ctx.measureText(label).width + 90)
      ctx.fillStyle = 'rgba(255,255,255,0.8)'
      roundRect(ctx, (W - w) / 2, H - 160, w, 68, 34)
      ctx.fill()
      ctx.fillStyle = 'rgba(110,80,140,0.95)'
      ctx.fillText(ellipsize(ctx, label, w - 60), W / 2, H - 126)
    }
    this.texture.needsUpdate = true
  }
}

/** Wrap text into lines that fit maxW (CJK-friendly: breaks between any characters). */
function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const ch of para) {
      if (ctx.measureText(line + ch).width > maxW && line) {
        out.push(line)
        line = ch.trimStart()
      }
      else {
        line += ch
      }
    }
    out.push(line)
  }
  if (out.length > maxLines) {
    const kept = out.slice(0, maxLines)
    kept[maxLines - 1] = ellipsize(ctx, `${kept[maxLines - 1]}…`, maxW)
    return kept
  }
  return out
}

export interface PanelProfile {
  name: string
  reading: string
  role: string
  tagline: string
  emblem: string
  greeting: string
  staff: { name: string, role: string, note: string }[]
}

/** The entrance "staff" panel: director (the author) on top, the guide below. Portrait 2:3. */
export function profileTexture(p: PanelProfile, photo?: CanvasImageSource): THREE.CanvasTexture {
  const W = 1024
  const H = 1536
  const [c, ctx] = canvas(W, H)
  const g = ctx.createLinearGradient(0, 0, 0, H)
  g.addColorStop(0, '#fffaf2')
  g.addColorStop(1, '#f6ebde')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, H)
  ctx.strokeStyle = '#c9a24f'
  ctx.lineWidth = 6
  roundRect(ctx, 26, 26, W - 52, H - 52, 22)
  ctx.stroke()

  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#b8892c'
  ctx.font = `700 34px ${FONT}`
  ctx.fillText('S T A F F', W / 2, 108)
  ctx.fillStyle = '#6d5a6e'
  ctx.font = `600 40px ${SERIF}`
  ctx.fillText('スタッフ紹介', W / 2, 166)

  // emblem / portrait
  const cx = W / 2
  const cy = 390
  const r = 170

  ctx.save()
  ctx.beginPath()
  ctx.arc(cx, cy, r, 0, Math.PI * 2)
  ctx.clip()
  if (photo) {
    ctx.drawImage(photo, cx - r, cy - r, r * 2, r * 2)
  }
  else {
    // warm amber, like the hall's gold (and a fox): the same for every name
    const eg = ctx.createRadialGradient(cx - 50, cy - 60, 20, cx, cy, r)
    eg.addColorStop(0, 'hsl(36 90% 84%)')
    eg.addColorStop(1, 'hsl(20 72% 64%)')
    ctx.fillStyle = eg
    ctx.fillRect(cx - r, cy - r, r * 2, r * 2)
    ctx.fillStyle = 'rgba(255,255,255,0.95)'
    ctx.font = `700 ${p.emblem.length > 1 ? 150 : 200}px ${SERIF}`
    ctx.textBaseline = 'middle'
    ctx.fillText(p.emblem, cx, cy + 12)
    ctx.textBaseline = 'alphabetic'
  }
  ctx.restore()
  ctx.strokeStyle = '#d6aa4f'
  ctx.lineWidth = 10
  ctx.beginPath()
  ctx.arc(cx, cy, r + 4, 0, Math.PI * 2)
  ctx.stroke()

  // role pill + name + reading + tagline
  ctx.font = `700 34px ${FONT}`
  const pw = ctx.measureText(p.role).width + 64
  ctx.fillStyle = '#d6aa4f'
  roundRect(ctx, (W - pw) / 2, 600, pw, 58, 29)
  ctx.fill()
  ctx.fillStyle = '#fff'
  ctx.fillText(p.role, W / 2, 641)
  ctx.fillStyle = '#3d2c3e'
  const s = fitText(ctx, p.name, W - 160, 96, 48, '700', SERIF)
  ctx.fillText(p.name, W / 2, 760)
  let y = 760
  if (p.reading) {
    ctx.fillStyle = '#8a768c'
    ctx.font = `500 34px ${FONT}`
    ctx.fillText(p.reading, W / 2, y += Math.round(s * 0.62))
  }
  if (p.tagline) {
    ctx.fillStyle = '#6d5a6e'
    ctx.font = `500 34px ${FONT}`
    ctx.fillText(ellipsize(ctx, p.tagline, W - 180), W / 2, y += 62)
  }
  ctx.fillStyle = '#c9a24f'
  ctx.fillRect(W / 2 - 70, (y += 40), 140, 4)

  // greeting
  if (p.greeting) {
    ctx.fillStyle = '#4a3a4c'
    ctx.font = `500 31px ${FONT}`
    ctx.textAlign = 'left'
    y += 64
    for (const line of wrapLines(ctx, p.greeting, W - 220, 7)) {
      ctx.fillText(line, 110, y)
      y += 46
    }
    ctx.textAlign = 'center'
  }

  // the guide (and other staff) along the bottom
  let sy = H - 76 - 120 * p.staff.length
  for (const st of p.staff) {
    ctx.fillStyle = 'rgba(214,170,79,0.12)'
    roundRect(ctx, 90, sy, W - 180, 104, 20)
    ctx.fill()
    const sh = hashHue(st.name)
    ctx.fillStyle = `hsl(${sh} 55% 78%)`
    ctx.beginPath()
    ctx.arc(150, sy + 52, 36, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.font = `700 40px ${SERIF}`
    ctx.textBaseline = 'middle'
    ctx.fillText(st.name.slice(0, 1), 150, sy + 54)
    ctx.textBaseline = 'alphabetic'
    ctx.textAlign = 'left'
    ctx.fillStyle = '#3d2c3e'
    ctx.font = `700 32px ${FONT}`
    ctx.fillText(`${st.role}　${st.name}`, 206, sy + 44)
    ctx.fillStyle = '#7a667c'
    ctx.font = `500 24px ${FONT}`
    ctx.fillText(ellipsize(ctx, st.note, W - 330), 206, sy + 84)
    ctx.textAlign = 'center'
    sy += 120
  }
  return tex(c)
}
