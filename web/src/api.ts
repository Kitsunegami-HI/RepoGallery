// HTTP helpers for the backend (proxied by Vite in dev).
import type { GalleryPayload, Me } from './types'

/** Who is signed in, and what needs a login (always reachable, also before logging in). */
export async function fetchMe(): Promise<Me> {
  const res = await fetch('/api/me', { cache: 'no-store' })
  if (!res.ok) throw new Error(`/api/me ${res.status}`)
  return await res.json() as Me
}

export async function logout(): Promise<void> {
  await fetch('/api/logout', { method: 'POST' }).catch(() => undefined)
  location.replace(`/login.html?next=${encodeURIComponent(location.pathname + location.search)}`)
}

/** Send the browser to the login page when this page needs a (different) signed-in user.
 *  `leaving` = the page is being replaced, stop booting. `me` is null when the backend is down. */
export async function requireLogin(needed: (me: Me) => boolean): Promise<{ me: Me | null, leaving: boolean }> {
  let me: Me
  try { me = await fetchMe() }
  catch { return { me: null, leaving: false } } // backend down: let the page show its own error
  if (me.auth.enabled && needed(me)) {
    location.replace(`/login.html?next=${encodeURIComponent(location.pathname + location.search)}`)
    return { me, leaving: true }
  }
  return { me, leaving: false }
}

/** Only same-site paths may follow a login (no open redirect to another origin). Parsed the way
 *  the browser will parse it — the URL parser drops tabs / CR / LF, so "/\t/evil.com" is "//evil.com". */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith('/')) return '/'
  try {
    const url = new URL(next, location.origin)
    return url.origin === location.origin ? url.pathname + url.search + url.hash : '/'
  }
  catch {
    return '/'
  }
}

export async function fetchGallery(mock = false): Promise<GalleryPayload> {
  if (mock) return mockGallery()
  const res = await fetch('/api/gallery', { cache: 'no-store' })
  if (!res.ok) throw new Error(`/api/gallery ${res.status}`)
  return await res.json() as GalleryPayload
}

/** Fake payload for ?mock=1 (UI work without the backend). */
export function mockGallery(): GalleryPayload {
  const ex = (id: string, title: string, tagline: string, tech: string[], stars: number, demo: boolean): GalleryPayload['exhibits'][number] => ({
    id,
    repo: `Kitsunegami-HI/${title}`,
    url: `https://github.com/Kitsunegami-HI/${title}`,
    title,
    tagline,
    summary: `${title} のモック説明文です。バックエンドなしで UI を確認するためのダミーデータです。`,
    highlights: ['ハイライト その一', 'ハイライト その二', 'ハイライト その三'],
    tech,
    stats: { stars, language: tech[0] ?? null, updated_at: '2026-11-30T00:00:00Z' },
    cover: null,
    video: null,
    demo: demo ? { kind: 'url', label: 'デモ' } : null,
    ready: true,
  })
  const exhibits = [
    ex('starbloom', 'StarbloomOrchestra', '星の楽団を Minecraft に呼ぶ mod', ['Java', 'Fabric', 'OpenAL'], 42, true),
    ex('cogito', 'Cogito', 'Minecraft の中で考えて動く具身 AI', ['Python', 'TypeScript', 'LLM'], 128, false),
    ex('logos', 'MinecraftLogosMod', 'コードで唱える魔法の呪文書', ['Java', 'Kotlin', 'DSL'], 77, true),
  ]
  return {
    site: { title: 'Kitsunegami Gallery', subtitle: 'GitHub リポジトリの展覧会', owner: 'Kitsunegami', language: 'ja' },
    guide: { name: '琴葉', vrm_url: '/assets/private/Kotoba.vrm', idle_animation_url: '/assets/animations/idle_loop.vrma', expressions: ['happy', 'angry', 'sad', 'relaxed', 'surprised', 'neutral'] },
    modes: {
      exhibition: { mic: 'ptt', greet_on_enter: true },
      presentation: {
        mic: 'ptt',
        show: {
          title: 'モック発表',
          duration_min: 5,
          beats: [
            { index: 0, id: 'intro', title: 'はじまり', lead: 'guide', presenter: '', goal: '自己紹介して会場をあたためる', focus: null, demo: null },
            { index: 1, id: 'starbloom', title: '楽団', lead: 'presenter', presenter: '最初の作品は Minecraft の楽団 mod です', goal: '音が鳴る楽しさを伝える', focus: 'starbloom', demo: 'starbloom' },
            { index: 2, id: 'cogito', title: '具身 AI', lead: 'presenter', presenter: '次はマイクラの中で動く AI です', goal: '考えて動く仕組みを一言で', focus: 'cogito', demo: null },
            { index: 3, id: 'outro', title: 'おわり', lead: 'guide', presenter: '', goal: 'お礼と締め', focus: null, demo: null },
          ],
        },
      },
    },
    exhibits,
    presence: { enabled: true, names: true, on_stage: true },
    danmaku: { enabled: true, on_stage: true, max_chars: 40, cooldown: 3 },
  }
}
