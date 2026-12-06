// Wire types — mirror docs/PROTOCOL.md exactly.

export interface GalleryPayload {
  site: { title: string, subtitle?: string, owner?: string, language: string }
  guide: {
    name: string
    vrm_url: string
    idle_animation_url: string | null
    expressions: string[]
  }
  modes: {
    exhibition: { mic: 'ptt' | 'off', greet_on_enter: boolean, invitation?: boolean }
    presentation: { mic: 'ptt' | 'off', show: ShowSummary | null }
  }
  exhibits: ExhibitCard[]
  /** Live add: empty frames kept in the hall for repositories added on stage. */
  live_add?: { enabled: boolean, reserve: number, pending?: string | null }
  auth?: { enabled: boolean, protect: 'site' | 'owner', signup?: boolean }
  /** The director (the author): entrance staff panel + info card (profile.yaml). */
  profile?: ProfileInfo | null
  /** Visitors see each other in the hall (/ws/presence). */
  presence?: { enabled: boolean, names: boolean, on_stage: boolean }
  /** Comments drifting across the screen (gallery.yaml danmaku; rides on /ws/presence). */
  danmaku?: DanmakuInfo
}

export interface DanmakuInfo {
  enabled: boolean
  /** The presentation stage shows them too (the console or the D key turns them off there). */
  on_stage: boolean
  max_chars: number
  /** Seconds between two comments from one visitor. */
  cooldown: number
}

/** A comment from another visitor. */
export interface Comment {
  id: string
  name: string
  host: boolean
  text: string
}

/** Another visitor in the hall (/ws/presence). `at` = the station they look at (null = entrance). */
export interface VisitorInfo {
  id: string
  /** Order of arrival since the server started. */
  no: number
  /** Display name of their account ('' when names are hidden). */
  name: string
  /** The gallery's admin (presenter). */
  host: boolean
  at: string | null
  /** Talking with their guide right now. */
  busy: boolean
}

export type PresenceMessage
  = | { type: 'hello', you: string, peers: VisitorInfo[] }
    | ({ type: 'join' } & VisitorInfo)
    | { type: 'move', id: string, at: string | null }
    | { type: 'busy', id: string, on: boolean }
    | { type: 'leave', id: string }
    | ({ type: 'say' } & Comment)

export interface ProfileInfo {
  id: 'profile'
  name: string
  reading: string
  role: string
  tagline: string
  emblem: string
  photo: string | null
  greeting: string
  skills: string[]
  links: { label: string, url: string }[]
  staff: { name: string, role: string, note: string }[]
}

export interface UserInfo { name: string, display: string, role: 'owner' | 'guest' }

/** GET /api/me */
export interface Me {
  auth: { enabled: boolean, protect: 'site' | 'owner', signup?: boolean }
  user: UserInfo | null
  site: { title: string, subtitle: string }
}

export interface ExhibitCard {
  id: string
  repo: string
  url: string
  title: string
  tagline: string
  summary: string
  highlights: string[]
  tech: string[]
  stats: { stars: number, language: string | null, updated_at: string | null, languages?: Record<string, number> }
  cover: string | null
  video: string | null
  demo: { kind: 'url' | 'video' | 'command', label?: string } | null
  ready: boolean
  /** Added at runtime (live add), not listed in gallery.yaml. */
  added?: boolean
  /** The guide can search / read this exhibit's source. */
  code?: boolean
}

export interface BeatInfo {
  index: number
  id: string
  title: string
  lead: 'guide' | 'presenter'
  presenter: string
  goal: string
  focus: string | null
  demo: string | null
  /** Live add: this repository becomes an exhibit during the beat. */
  add_repo?: string | null
  /** The guide may read exhibit source in this beat. */
  code?: boolean
}

export interface ShowSummary {
  title: string
  duration_min: number
  beats: BeatInfo[]
}

export interface ShowState {
  index: number
  total: number
  beat: BeatInfo | null
  next: BeatInfo | null
  running: boolean
}

export type Mode = 'exhibition' | 'presentation'
export type GuideStatus = 'idle' | 'thinking' | 'speaking'

export interface CodeHit { path: string, line: number, text: string }
export interface CodeShow { action: 'code.show', exhibit_id: string, repo: string, path: string, start: number, end: number, total: number, lines: string[] }
export interface CodeSearch { action: 'code.search', exhibit_id: string, repo: string, query: string, files: number, lines: number, hits: CodeHit[] }

export type UiCommand
  = | { action: 'focus', exhibit_id: string | null }
    | { action: 'demo.open', exhibit_id: string, kind: 'url' | 'video' | 'native', url?: string, title?: string }
    | { action: 'demo.close' }
    | { action: 'emotion', name: string }
    | CodeShow
    | CodeSearch

/** Card fields streamed while the LLM writes a live-added exhibit (strings may be cut off). */
export interface LiveFields {
  title?: string
  reading?: string
  tagline?: string
  summary?: string
  highlights?: string[]
  tech?: string[]
}

export type LiveProgress
  = | { stage: 'meta', repo: string, description: string, topics: string[], stats: ExhibitCard['stats'] & { forks?: number }, private: boolean, readme_chars: number }
    | { stage: 'media', cover: string | null, video: string | null }
    | ({ stage: 'text' } & LiveFields)
    | { stage: 'code', files: number }

/** Live-add status shown on the presenter console. */
export interface LiveStatus { id: string, repo: string, label: string, state: 'working' | 'done' | 'failed' }

export type ServerMessage
  = | { type: 'ready', mode: Mode, guide_name: string, user?: UserInfo | null }
    | { type: 'status', state: GuideStatus }
    | { type: 'transcript.user', text: string }
    | { type: 'message.delta', text: string }
    | { type: 'sentence', seq: number, text: string, emotion: string | null }
    | ({ type: 'ui.command' } & UiCommand)
    | { type: 'message.end', text: string }
    | { type: 'audio.end' }
    | { type: 'show.state' } & ShowState
    | { type: 'error', code: string, message: string }
    | { type: 'exhibit.pending', id: string, repo: string, title: string }
    | ({ type: 'exhibit.progress', id: string } & LiveProgress)
    | { type: 'exhibit.added', exhibit: ExhibitCard }
    | { type: 'exhibit.failed', id: string, message: string }
    | { type: 'exhibit.removed', id: string }

export type ClientMessage
  = | { type: 'hello', mode: Mode, lang?: string }
    | { type: 'greet' }
    | { type: 'visit', exhibit_id: string }
    | { type: 'text', text: string }
    | { type: 'audio.end' }
    | { type: 'interrupt' }
    | { type: 'cue', action: 'go' | 'next' | 'prev' | 'goto', index?: number }
    | { type: 'demo.closed', exhibit_id: string }
    | { type: 'exhibit.add', repo: string }
    | { type: 'exhibit.reset' }

// presenter console <-> stage window: BroadcastChannel 'repogallery-show' in one browser,
// the server relay /ws/show across devices (presentation/link.ts adds a message id `mid`)
export type ShowChannelMessage
  /** state.danmaku: comments shown on the stage (null = the stage shows none). */
  = | { kind: 'state', show: ShowState | null, status: GuideStatus, recording: boolean, connected: boolean, subtitle: string, mic?: boolean, live?: LiveStatus | null, danmaku?: boolean | null }
    | { kind: 'cmd', cmd: 'advance' | 'prev' | 'interrupt' | 'goto' | 'go' | 'say' | 'add' | 'reset-added' | 'danmaku', index?: number, text?: string, on?: boolean }
    /** A stage window that was just started takes over; older stage windows stop obeying the console.
     *  `at` = when it started obeying (ms): the newest window wins, on any device. */
    | { kind: 'claim', id: string, at?: number }
    | { kind: 'hello' }
