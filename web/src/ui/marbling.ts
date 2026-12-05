// 墨流し (suminagashi) — Japanese paper marbling, generated from a seed (the invitation's artwork).
// Mathematical marbling: every drop of ink pushes the ink already on the water outward
// (P' = C + (P − C)·√(1 + r²/|P − C|²)), then tine strokes and a swirl comb the rings into
// flowing bands. Each ink film is a polygon; drawing them oldest first gives the picture.

export interface Palette {
  name: string
  paper: string
  inks: string[]
  /** Index into inks drawn as gold leaf (also returned as a mask for the foil sheen). */
  gold: number
}

export const PALETTES: Palette[] = [
  { name: '夜', paper: '#f4eee4', inks: ['#1d1a22', '#3b3550', '#c9a04a', '#6f6a80'], gold: 2 },
  { name: '藍', paper: '#f2ede3', inks: ['#1f2f5a', '#7a8fb8', '#b98a3e', '#2e4a7d'], gold: 2 },
  { name: '紅', paper: '#f4ede2', inks: ['#8f2433', '#23202a', '#c9a04a', '#c9737e'], gold: 2 },
  { name: '薄暮', paper: '#f6efe6', inks: ['#4a2f4f', '#e2859f', '#c99a3f', '#a890d8'], gold: 2 },
]

/** FNV-1a: a stable 32-bit seed from text. */
export function seedOf(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return h >>> 0
}

/** mulberry32: small, fast, deterministic. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Film { pts: number[], ink: number }

const MAX_POINTS = 5000

/** Insert points on edges longer than `step` so the outline stays smooth after a stretch. */
function refine(f: Film, step: number): void {
  const p = f.pts
  const n = p.length / 2
  if (n >= MAX_POINTS) return
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    const x = p[i * 2]
    const y = p[i * 2 + 1]
    const j = (i + 1) % n
    const nx = p[j * 2]
    const ny = p[j * 2 + 1]
    out.push(x, y)
    const len = Math.hypot(nx - x, ny - y)
    if (len > step && out.length / 2 < MAX_POINTS) {
      const k = Math.min(8, Math.floor(len / step))
      for (let s = 1; s <= k; s++) out.push(x + (nx - x) * s / (k + 1), y + (ny - y) * s / (k + 1))
    }
  }
  f.pts = out
}

export interface MarblingResult {
  palette: Palette
  /** Same size as the target canvas: white where the gold leaf is (for a CSS mask). */
  goldMask: HTMLCanvasElement
}

/** Paint a seeded marbling into `canvas` (its current width/height in device pixels). */
export function paintMarbling(canvas: HTMLCanvasElement, seed: number): MarblingResult {
  const W = canvas.width
  const H = canvas.height
  const rand = rng(seed)
  const pick = <T>(arr: T[]) => arr[Math.floor(rand() * arr.length)]
  const between = (a: number, b: number) => a + (b - a) * rand()
  const palette = PALETTES[seed % PALETTES.length]
  const S = Math.min(W, H)
  const films: Film[] = []

  const drop = (cx: number, cy: number, r: number, ink: number) => {
    const r2 = r * r
    for (const f of films) {
      const p = f.pts
      for (let i = 0; i < p.length; i += 2) {
        const dx = p[i] - cx
        const dy = p[i + 1] - cy
        const d2 = dx * dx + dy * dy || 1e-6
        const k = Math.sqrt(1 + r2 / d2)
        p[i] = cx + dx * k
        p[i + 1] = cy + dy * k
      }
      refine(f, S * 0.006)
    }
    const n = Math.max(48, Math.round((Math.PI * 2 * r) / (S * 0.006)))
    const pts: number[] = []
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2
      pts.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r)
    }
    films.push({ pts, ink })
  }

  /** A comb tine dragged along direction (mx, my) through point (bx, by). */
  const tine = (bx: number, by: number, mx: number, my: number, z: number, lambda: number) => {
    const nx = -my
    const ny = mx
    for (const f of films) {
      const p = f.pts
      for (let i = 0; i < p.length; i += 2) {
        const d = Math.abs((p[i] - bx) * nx + (p[i + 1] - by) * ny)
        const s = (z * lambda) / (d + lambda)
        p[i] += mx * s
        p[i + 1] += my * s
      }
      refine(f, S * 0.006)
    }
  }

  /** A gentle swirl around (cx, cy): rotation fading with distance. */
  const swirl = (cx: number, cy: number, strength: number, radius: number) => {
    for (const f of films) {
      const p = f.pts
      for (let i = 0; i < p.length; i += 2) {
        const dx = p[i] - cx
        const dy = p[i + 1] - cy
        const a = strength * Math.exp(-Math.hypot(dx, dy) / radius)
        const c = Math.cos(a)
        const s = Math.sin(a)
        p[i] = cx + dx * c - dy * s
        p[i + 1] = cy + dx * s + dy * c
      }
      refine(f, S * 0.006)
    }
  }

  // ① drop sites: rings of ink and clear water, one on top of another (concentric rings).
  // Ink covers about half of the picture whatever its shape: the drop size follows the area.
  const tall = H / W
  const sites = Math.round(between(2.5, 4.5) * Math.max(1, Math.sqrt(tall)))
  const ringsEach = 8 + Math.floor(rand() * 5)
  const base = Math.sqrt((W * H * between(0.4, 0.55)) / (Math.PI * sites * ringsEach))
  for (let s = 0; s < sites; s++) {
    // spread the sites along the long side, jittered
    const along = (s + 0.5) / sites + between(-0.12, 0.12) / sites
    const cx = W > H ? W * along : W * between(0.25, 0.75)
    const cy = W > H ? H * between(0.28, 0.72) : H * along
    const r = base * between(0.8, 1.2)
    const inks = [pick([0, 1, 3]), -1, pick([0, 1, 3]), -1, palette.gold, -1]
    for (let k = 0; k < ringsEach; k++) drop(cx + between(-1, 1) * S * 0.01, cy + between(-1, 1) * S * 0.01, r * between(0.85, 1.15), inks[k % inks.length])
  }
  // ② comb strokes: alternate directions like a tine pulled back and forth (along the long side)
  const horizontal = W >= H ? rand() < 0.75 : rand() < 0.25
  const strokes = 2 + Math.floor(rand() * 3)
  for (let i = 0; i < strokes; i++) {
    const dir = i % 2 === 0 ? 1 : -1
    const z = S * between(0.12, 0.24) * dir
    const lambda = S * between(0.05, 0.1)
    if (horizontal) tine(0, H * between(0.2, 0.8), 1, 0, z, lambda)
    else tine(W * between(0.2, 0.8), 0, 0, 1, z, lambda)
  }
  if (rand() < 0.75) swirl(W * between(0.3, 0.7), H * between(0.3, 0.7), between(1.2, 2.6) * (rand() < 0.5 ? 1 : -1), S * between(0.18, 0.3))
  // ③ a few late gold specks on top
  const specks = 2 + Math.floor(rand() * 4)
  for (let i = 0; i < specks; i++) drop(W * between(0.1, 0.9), H * between(0.1, 0.9), S * between(0.008, 0.02), palette.gold)

  // ── paint ──
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = palette.paper
  ctx.fillRect(0, 0, W, H)
  const goldMask = document.createElement('canvas')
  goldMask.width = W
  goldMask.height = H
  const gctx = goldMask.getContext('2d')!
  const leaf = ctx.createLinearGradient(0, 0, W, H)
  leaf.addColorStop(0, '#a77d36')
  leaf.addColorStop(0.35, '#e3c27a')
  leaf.addColorStop(0.55, '#b88a3d')
  leaf.addColorStop(0.8, '#f0d89a')
  leaf.addColorStop(1, '#9c7432')
  const path = (c: CanvasRenderingContext2D, pts: number[]) => {
    c.beginPath()
    c.moveTo(pts[0], pts[1])
    for (let i = 2; i < pts.length; i += 2) c.lineTo(pts[i], pts[i + 1])
    c.closePath()
  }
  for (const f of films) {
    const gold = f.ink === palette.gold
    path(ctx, f.pts)
    ctx.fillStyle = f.ink < 0 ? palette.paper : gold ? leaf : palette.inks[f.ink]
    ctx.globalAlpha = f.ink < 0 ? 1 : gold ? 1 : 0.92
    ctx.fill()
    // the mask follows the painting: later films cover earlier gold
    path(gctx, f.pts)
    gctx.fillStyle = gold ? '#fff' : '#000'
    gctx.fill()
  }
  ctx.globalAlpha = 1
  // paper grain: faint speckles
  const grain = rng(seed ^ 0x9e3779b9)
  ctx.fillStyle = 'rgba(60, 40, 30, 0.05)'
  for (let i = 0; i < (W * H) / 900; i++) ctx.fillRect(grain() * W, grain() * H, 1, 1)
  // mask: black → transparent so CSS mask-image uses it as alpha
  const img = gctx.getImageData(0, 0, W, H)
  for (let i = 0; i < img.data.length; i += 4) img.data[i + 3] = img.data[i]
  gctx.putImageData(img, 0, 0)
  return { palette, goldMask }
}

/** An irregular wax-seal outline (SVG path, centred on 0,0, radius ≈ r). */
export function sealPath(seed: number, r: number): string {
  const rand = rng(seed)
  const n = 26
  const pts: [number, number][] = []
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2
    const rr = r * (0.9 + rand() * 0.13 + (i % 3 === 0 ? 0.04 : 0))
    pts.push([Math.cos(a) * rr, Math.sin(a) * rr])
  }
  // smooth closed curve through the points (Catmull-Rom → cubic Bézier)
  let d = `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n]
    const p1 = pts[i]
    const p2 = pts[(i + 1) % n]
    const p3 = pts[(i + 2) % n]
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6]
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6]
    d += `C${c1[0].toFixed(2)},${c1[1].toFixed(2)} ${c2[0].toFixed(2)},${c2[1].toFixed(2)} ${p2[0].toFixed(2)},${p2[1].toFixed(2)}`
  }
  return `${d}Z`
}
