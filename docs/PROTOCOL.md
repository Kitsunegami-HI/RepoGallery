# RepoGallery wire protocol (v1)

Single source of truth for the browser (`web/`) ↔ Python backend (`repogallery/`).
Backend default: `http://127.0.0.1:8770`. In dev, Vite (`:5173`) proxies `/api`, `/ws`,
`/assets`, `/media` to the backend.

## HTTP

| Method | Path | Returns |
|---|---|---|
| GET | `/api/health` | `{status:"ok", providers:{llm:bool, tts:bool, asr:bool}}` |
| GET | `/api/me` | `{auth:{enabled, protect:'site'\|'owner', signup}, user:{name, display, role:'owner'\|'guest'}\|null, site:{title, subtitle}}` (always open) |
| POST | `/api/login` | body `{username, password}` → `{ok, user}` + cookie `rg_session`; 401 wrong credentials (same answer for unknown users), 429 when locked (per address, IPv6 per /64: 5 failures / 5 min, this machine 10 / 1 min; attempts count before hashing, a success does not reset them) or when both password checks are busy (not queued), 403 cross-site Origin |
| POST | `/api/signup` | `auth.signup` only (else 404). body `{display, username, password}` → a new visitor account, signed in like `/api/login` (`{ok, user}` + cookie). 400 with a message (name format, taken or reserved — `auth.admins`, `auth.username`, case-insensitive —, password under 8, no admin account yet, 300 self-registered accounts reached), 429 (per address: 30 / 10 min, this machine 60 / 1 min; or no password-hash slot within 8 s), 403 cross-site Origin. `display` is NFKC-normalised, control characters dropped, 24 characters at most (defaults to the username) |
| POST | `/api/logout` | clears the cookie |
| GET | `/api/gallery` | `GalleryPayload` (below) |
| POST | `/api/reload` | reloads `gallery.yaml` + exhibit cards → `{ok:true}` |
| GET | `/assets/*` | files from the repo's `assets/` (VRM, VRMA, demo videos) |
| GET | `/media/*` | files from `data/media/` (covers downloaded at ingest) |

```ts
interface GalleryPayload {
  site: { title: string; subtitle?: string; owner?: string; language: string }
  guide: { name: string; vrm_url: string; idle_animation_url: string | null;
           expressions: string[] }            // whitelist of VRM presets
  modes: {
    exhibition: { mic: 'ptt' | 'off'; greet_on_enter: boolean; invitation: boolean }
    presentation: { mic: 'ptt' | 'off'; show: ShowSummary | null }
  }
  exhibits: ExhibitCard[]                     // gallery.yaml order, then data/added.json
  live_add: { enabled: boolean; reserve: number; pending?: string | null }  // empty frames kept for live-added exhibits
  auth: { enabled: boolean; protect: 'site' | 'owner'; signup: boolean }
  profile: ProfileInfo | null                  // the director (author): entrance staff panel (profile.yaml)
  presence: { enabled: boolean; names: boolean; on_stage: boolean }  // visitors see each other (/ws/presence)
  danmaku: { enabled: boolean; on_stage: boolean; max_chars: number; cooldown: number }  // comments (rides on /ws/presence)
}

interface ProfileInfo {
  id: 'profile'                               // also the focus / visit id of the panel's station
  name: string; reading: string; role: string; tagline: string
  emblem: string                              // drawn in the panel's circle when there is no photo
  photo: string | null; greeting: string; skills: string[]
  links: { label: string; url: string }[]
  staff: { name: string; role: string; note: string }[]   // shown under the director (the guide)
}

interface ExhibitCard {
  id: string                                  // stable, from gallery.yaml
  repo: string                                // "owner/name"
  url: string                                 // GitHub html url
  title: string
  tagline: string                             // one line
  summary: string                             // 2–3 sentences
  highlights: string[]                        // ≤ 3 short bullets
  tech: string[]                              // languages / frameworks
  stats: { stars: number; language: string | null; updated_at: string | null;
           languages?: Record<string, number> }  // share in %, top 6
  cover: string | null                        // same-origin URL (/media/...) or null
  video: string | null                        // optional looping video for the frame
  demo: { kind: 'url' | 'video' | 'command'; label?: string } | null
  ready: boolean                              // false = placeholder (not ingested yet)
  added?: boolean                             // added at runtime (live add / `repogallery add`)
  code?: boolean                              // the guide can search / read its source
}

interface ShowSummary { title: string; duration_min: number; beats: BeatInfo[] }
interface BeatInfo {
  index: number; id: string; title: string
  lead: 'guide' | 'presenter'                 // who speaks first in this beat
  presenter: string                           // what the presenter roughly says (teleprompter)
  goal: string                                // what the guide should get across
  focus: string | null                        // exhibit id the camera goes to
  demo: string | null                         // exhibit id whose demo opens after the guide's line
  add_repo?: string | null                    // live add: this repository becomes an exhibit in the beat
  code?: boolean                              // the guide may search / read exhibit source in the beat
}
```

### Login (`gallery.yaml` → `auth`)

The cookie `rg_session` is HMAC-signed `{u, sv, exp}` (HttpOnly, SameSite=Lax); `sv` changes with the
password, so a password change signs the account out everywhere. Without a valid cookie:

| `auth.protect` | pages (`/`, `*.html`) | other HTTP (`/api/*`, `/assets`, `/media`) | `/ws` |
|---|---|---|---|
| `site` | 303 → `/login.html?next=<path>` | 401 | refused (close 1008) |
| `owner` | only `/?mode=presentation` and `/presenter.html` redirect | only `/api/reload` → 401 | open; presentation `hello` falls back to exhibition with `error {code:'login'}`, owner actions answer `error {code:'forbidden'}` |

Always open: `/login.html`, `/_app/*`, `/api/login`, `/api/logout`, `/api/signup`, `/api/me`, `/api/health`.
`/ws/show` (presenter console relay) is for the owner only in both modes.

Behind a reverse proxy or tunnel on the same machine (Colab, `scripts/tunnel.py`): uvicorn takes
`X-Forwarded-For` / `X-Forwarded-Proto` from 127.0.0.1 only, so the server sees each visitor's address
(login lockout per visitor) and https (Secure cookie); the proxy must keep the public `Host` header,
which the same-site check compares with the page's `Origin` (Cloudflare tunnels do).
Owner actions (presentation mode, `exhibit.add` / `exhibit.reset`, `/api/reload`) need an account with
role `owner`; with login disabled they fall back to "this machine only" (loopback + local Origin).

Roles come from `gallery.yaml`, not from `users.json`: `owner` (the admin, who presents) = the names in
`auth.admins`, or the first account in `users.json` while that list is empty; every other account is a
`guest` (visitor). `/api/me`, the login answer and the WebSocket all use this role. Accounts made with
`/api/signup` carry `"signup": true` in `users.json`: they are always visitors and never count as "the first
account" (`user purge` removes them all).

Which mode `/` opens: `?mode=` decides when given. Without it the stage page asks `/api/me`: the admin gets
presentation mode (the address becomes `/?mode=presentation`), everyone else the exhibition. A visitor
opening `/?mode=presentation` gets the exhibition with a notice instead of a login loop.

## WebSocket `/ws`

Text frames are JSON objects with a `type`. Binary frames are audio.

### Client → server

| type | fields | meaning |
|---|---|---|
| `hello` | `mode: 'exhibition'\|'presentation'`, `lang?` | first message; server answers `ready` (+ `show.state` in presentation) |
| `greet` | — | guide greets the visitor at the entrance |
| `visit` | `exhibit_id` | visitor picked an exhibit (or `profile`, the staff panel): server sends `ui.command focus` at once, then the guide introduces it |
| `text` | `text` | typed question / line |
| *(binary)* | WAV bytes | one utterance, may be split over several frames |
| `audio.end` | — | commits the buffered WAV → ASR → turn (`transcript.user` is echoed) |
| `interrupt` | — | stop the guide now (cancels LLM + TTS) |
| `cue` | `action: 'go'\|'next'\|'prev'\|'goto'`, `index?` | presentation control (see below) |
| `demo.closed` | `exhibit_id` | the visitor closed a demo overlay |
| `exhibit.add` | `repo` (`owner/name` or GitHub URL) | **owner only**: add a repository live (react → card streams in → intro) |
| `exhibit.reset` | — | **owner only**: remove every live-added exhibit (rehearsal reset) |

Owner-only messages need the owner: with login on, a signed-in account with role `owner`; with login
off, a WebSocket from this machine (loopback + local Origin). The live add also needs `live_add.enabled`;
otherwise the server answers `error {code:'forbidden'|'live_add'}`.

### Server → client

Every server message also carries `turn` (int, increases with each guide turn). After the
client sends `interrupt` it ignores `sentence`, `ui.command`, `audio.end`, `message.*` from
turns older than the next one, and the binary frames that follow such a `sentence` — audio
of the interrupted turn that is still in flight never plays.

| type | fields | meaning |
|---|---|---|
| `ready` | `mode`, `guide_name`, `user` | session ready (`user` = signed-in account or null; `mode` is `exhibition` if presentation was refused) |
| `status` | `state: 'idle'\|'thinking'\|'speaking'` | guide state |
| `transcript.user` | `text` | ASR result of the last utterance |
| `message.delta` | `text` | raw LLM text delta (may contain `[tags]`; strip for display) |
| `sentence` | `seq`, `text`, `emotion` | **sent right before that sentence's audio bytes.** `text` is clean subtitle text, `emotion` is one of the whitelisted presets or `null` |
| *(binary)* | mp3 bytes | guide voice; sentences arrive strictly in order, append to one MSE buffer |
| `ui.command` | `action`, … | see below; **ordered in the same stream as sentences/audio** |
| `message.end` | `text` | turn finished; `text` = full clean reply |
| `audio.end` | — | no more audio for this turn |
| `show.state` | `ShowState` | presentation pointer changed |
| `error` | `code`, `message` | |
| `exhibit.pending` | `id`, `repo`, `title` | live add started: the first empty frame becomes this exhibit |
| `exhibit.progress` | `id`, `stage`, … | `meta` (`stats`, `description`…), `media` (`cover`, `video`), `text` (partial `title`/`reading`/`tagline`/`summary`/`highlights`/`tech`, strings may be cut off), `code` (`files`) |
| `exhibit.added` | `exhibit: ExhibitCard` | the card is finished |
| `exhibit.failed` | `id`, `message` | live add failed; the frame is empty again |
| `exhibit.removed` | `id` | a live-added exhibit was removed |

`exhibit.*` messages go to **every** connected browser and are applied immediately (not on the
audio timeline, never dropped as stale).

`ui.command` actions:

| action | fields | client effect |
|---|---|---|
| `focus` | `exhibit_id` (`null` = entrance/overview) | camera + guide move to that station, info card opens |
| `demo.open` | `exhibit_id`, `kind: 'url'\|'video'\|'native'`, `url?`, `title?` | open the demo overlay (`native` = launched outside the browser, just show a toast) |
| `demo.close` | — | close the demo overlay |
| `emotion` | `name` | set an expression outside of a sentence |
| `code.search` | `exhibit_id`, `repo`, `query`, `files`, `lines`, `hits: {path,line,text}[]` | show the guide's code search results |
| `code.show` | `exhibit_id`, `repo`, `path`, `start`, `end`, `total`, `lines: string[]` | show the source she is reading (replaces the info card until the next question or move) |

**Timing rule (client):** `sentence` and `ui.command` are *timeline markers*. If guide audio is
queued/playing, the client defers them until playback reaches the point where they were
received (`AudioEngine.mark`). If nothing is queued they run immediately. This keeps
subtitles, expressions and camera moves in sync with the voice.

### Presentation control

```ts
interface ShowState {
  index: number                 // current beat (0-based); == total when finished
  total: number
  beat: BeatInfo | null
  next: BeatInfo | null
  running: boolean              // a beat turn is in progress
}
```

- `cue {action:'go'}` runs the current beat with no presenter input (guide-led beat).
- A presenter utterance (`text`, or `audio.end`) while in presentation mode runs the current
  beat with the presenter's words as input.
- After a beat's turn finishes the server advances `index` and sends `show.state`.
- `cue next|prev|goto` only moves the pointer (no speech) and sends `show.state`.
- Beat actions are deterministic: `focus` is sent before the guide speaks, `demo` after.
- `add_repo` beat: the live add starts with the beat (`exhibit.pending`, camera to the empty
  frame), the guide reacts, waits for `exhibit.added` (status `thinking`), then introduces it.
  The beat counts as done after the introduction.
- `code: true` beat: the guide gets the code tools; a work named in the presenter's words is
  focused first.

Client key map (stage window and presenter console):

| key | action |
|---|---|
| PageDown / → / Space | **advance**: if recording → stop & send; else if beat.lead = presenter → start recording; else `cue go` |
| PageUp / ← | `cue prev` |
| Esc / `.` / `b` | `interrupt` (+ cancel recording) |

The presenter console (`presenter.html`) talks to the stage window over two paths at once
(`web/src/presentation/link.ts`):

- **same browser:** `BroadcastChannel('repogallery-show')` — instant, works while the server is away;
- **another device** (the console on a phone, through a tunnel or on Colab): the WebSocket `/ws/show`.
  The server relays every text message from one peer to all the other peers, like the channel. Only
  the owner may connect (login on: an `owner` account; off: this machine), from a same-site page;
  others are closed with 1008 before the handshake completes (HTTP 403 — a browser only sees close
  code 1006, so after a failed connect the console asks `/api/me` and goes to the login page when the
  owner session is gone). Accepted: JSON objects with
  `kind` in `state|cmd|claim|hello`, at most 64 000 chars, `mid` ≤ 64 chars; at most 150 messages
  per 10 s per peer; nothing is queued for later.

Every message carries `mid` (a random id); a page handles a `mid` once, so a message that arrives
over both paths runs once. `?link=relay` on either page turns its BroadcastChannel off (to try the
relay inside one browser).

- stage → console: `{kind:'state', show: ShowState|null, status, recording: boolean, connected: boolean, subtitle: string, mic?: boolean, live?: {id, repo, label, state:'working'|'done'|'failed'}|null, danmaku?: boolean|null}` (`danmaku`: comments shown on the stage; null = this stage shows none)
- console → stage: `{kind:'cmd', cmd: 'advance'|'prev'|'interrupt'|'goto'|'go'|'say'|'add'|'reset-added'|'danmaku', index?, text?, on?}`
  (`say` = typed presenter line, `go` = guide runs the beat alone, `add` = live add `text` as a repository,
  `danmaku` = show (`on: true`) or hide the comments on the stage; the `D` key on the stage toggles them too)
- console → stage: `{kind:'hello'}` (every 2 s, and when the relay connects): the stage answers with its state
- stage → stage: `{kind:'claim', id, at}` when a stage window starts obeying (and again when its relay
  reconnects): the window with the newest `at` keeps obeying, older ones stop.

## WebSocket `/ws/presence` (visitors see each other)

Optional decoration: every exhibition page appears in the hall as a translucent figure at the station
it is looking at. Same login rule as `/ws` (with `protect: site` a signed-in account), same-site
Origin; refused with 1008 when `presence.enabled` is off, 1013 when `presence.max_connections` are open
(the page retries with a growing delay, up to 30 s).

A connection is **invisible** until it first sends `at`: the presentation stage and the invitation
screen only watch (and count). Only changes travel.

Client → server (at most 40 messages per 10 s; others ignored):

- `{type:'at', at: string|null}` — the station this page looks at: an exhibit id, `"profile"`, or
  `null` for the entrance (`[A-Za-z0-9_.:-]{1,64}`). The first one makes the page visible.
- `{type:'busy', on: boolean}` — its guide is thinking / speaking / listening (ignored while invisible;
  the page sends `false` only after 1.5 s of quiet).
- `{type:'say', text: string}` — a comment (弾幕, `danmaku.enabled`). Ignored while invisible, when
  `text` is over 400 characters, or sooner than `danmaku.cooldown` seconds after this page's last one.
  The server drops control and format characters (bidi overrides too), collapses spaces and cuts it to
  `danmaku.max_chars`; a line containing one of `danmaku.blocked_words` (case-insensitive) is not sent.
  The sender is never echoed: its page shows its own line at once.

Server → client:

```ts
interface VisitorInfo { id: string; no: number; name: string; host: boolean; at: string | null; busy: boolean }
```

- `{type:'hello', you, peers: VisitorInfo[]}` — on connect: everyone visible (not you).
- `{type:'join', ...VisitorInfo}` / `{type:'move', id, at}` / `{type:'busy', id, on}` / `{type:'leave', id}`.
- `{type:'say', id, name, host, text}` — another visitor's comment, to every connection (the stage and
  pages still at the invitation too; they decide whether to show it).

`name` is the account's display name (`"ゲスト"` without a login; `""` when `presence.show_names` is
off); `host` = the admin's account. Neither comes from the page.

