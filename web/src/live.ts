// Live add on the client: a repository becomes an exhibit while everyone watches.
//   exhibit.pending → exhibit.progress (meta / media / text / code) → exhibit.added | failed | removed
// The pending card object lives in gallery.exhibits like any other, so focus / info card /
// navigator just work; its fields fill in as the server streams them.
import type { Stage } from './scene/stage'
import type { ExhibitCard, GalleryPayload, LiveProgress, LiveStatus } from './types'
import type { Overlay } from './ui/overlay'

const LABEL = {
  start: 'リポジトリを読み込んでいます…',
  meta: 'README を読んでいます…',
  text: '展示カードを書いています…',
  done: 'できあがり！',
}

export class LiveExhibits {
  private statusTimer = 0

  constructor(
    private readonly g: GalleryPayload,
    private readonly stage: Stage,
    private readonly overlay: Overlay,
    private readonly onStatus: (s: LiveStatus | null) => void,
  ) {}

  private find(id: string): ExhibitCard | undefined {
    return this.g.exhibits.find(e => e.id === id)
  }

  pending(id: string, repo: string, title: string): void {
    let card = this.find(id)
    if (!card) {
      card = {
        id, repo, url: `https://github.com/${repo}`, title, tagline: '', summary: '', highlights: [], tech: [],
        stats: { stars: 0, language: null, updated_at: null }, cover: null, video: null, demo: null,
        ready: false, added: true,
      }
      this.g.exhibits.push(card)
    }
    const framed = this.stage.addPending(card)
    this.update(card, LABEL.start)
    if (!framed) {
      // no empty frame left in this page load: at least show the card being written
      this.overlay.toast('空いている額縁がありません（gallery.yaml の live_add.reserve_slots を増やせます）', 5000)
      this.overlay.showInfo(card)
    }
  }

  progress(id: string, p: LiveProgress): void {
    const card = this.find(id)
    if (!card || card.ready) return
    switch (p.stage) {
      case 'meta':
        card.stats = { ...card.stats, ...p.stats }
        this.update(card, LABEL.meta)
        break
      case 'media':
        if (p.cover) card.cover = p.cover
        if (p.video) card.video = p.video
        this.update(card, null)
        break
      case 'text':
        if (p.title) card.title = p.title
        if (p.tagline !== undefined) card.tagline = p.tagline
        if (p.summary !== undefined) card.summary = p.summary
        if (p.highlights) card.highlights = p.highlights
        if (p.tech) card.tech = p.tech
        this.update(card, LABEL.text)
        break
      case 'code':
        card.code = true
        break
    }
  }

  added(next: ExhibitCard): void {
    let card = this.find(next.id)
    if (card) Object.assign(card, next)
    else this.g.exhibits.push(card = next)
    this.overlay.setLiveLabel(card.id, null)
    this.stage.revealExhibit(card)
    this.overlay.refreshInfo(card)
    this.overlay.upsertNavChip(card)
    this.status({ id: card.id, repo: card.repo, label: LABEL.done, state: 'done' }, 8000)
  }

  failed(id: string, message: string): void {
    const card = this.find(id)
    const repo = card?.repo ?? id
    if (!card || card.added) {
      this.drop(id)
    }
    else { // a gallery.yaml exhibit that failed to ingest stays where it is
      this.labels.delete(id)
      this.overlay.setLiveLabel(id, null)
      this.overlay.refreshInfo(card)
    }
    this.overlay.toast(`展示を作れませんでした（${message}）`, 5000)
    this.status({ id, repo, label: `失敗：${message}`, state: 'failed' }, 12000)
  }

  removed(id: string): void {
    this.drop(id)
    this.status(null, 0)
  }

  /** After a reconnect: catch up with adds / failures / resets broadcast while we were away. */
  resync(fresh: GalleryPayload): void {
    const pending = fresh.live_add?.pending ?? null
    for (const card of fresh.exhibits) {
      const local = this.find(card.id)
      if (!local || (!local.ready && card.ready)) this.added(card)
    }
    for (const local of [...this.g.exhibits]) {
      if (local.added && local.id !== pending && !fresh.exhibits.some(e => e.id === local.id)) this.removed(local.id)
    }
  }

  private drop(id: string): void {
    this.overlay.setLiveLabel(id, null)
    const i = this.g.exhibits.findIndex(e => e.id === id)
    if (i >= 0) this.g.exhibits.splice(i, 1)
    this.stage.removeExhibit(id)
    this.overlay.removeNavChip(id)
  }

  /** `label` null = keep the current label (e.g. a cover arrived). */
  private labels = new Map<string, string>()
  private update(card: ExhibitCard, label: string | null): void {
    const text = label ?? this.labels.get(card.id) ?? LABEL.start
    this.labels.set(card.id, text)
    this.overlay.setLiveLabel(card.id, text)
    this.stage.updateLive(card, text)
    this.overlay.refreshInfo(card)
    this.overlay.upsertNavChip(card)
    this.status({ id: card.id, repo: card.repo, label: text, state: 'working' }, 0)
  }

  private status(s: LiveStatus | null, clearAfterMs: number): void {
    clearTimeout(this.statusTimer)
    this.onStatus(s)
    if (s && clearAfterMs > 0) this.statusTimer = window.setTimeout(() => this.onStatus(null), clearAfterMs)
  }
}
