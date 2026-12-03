// Code panel: the source the guide is reading (code.show) or her search hits (code.search),
// shown where the info card sits. Repository code is untrusted text: it is only ever put
// into the DOM through textContent, never innerHTML.
import type { CodeSearch, CodeShow } from '../types'
import { h } from './dom'

type Family = 'c' | 'hash' | 'dash' | 'plain'

const EXT_FAMILY: Record<string, Family> = {}
for (const e of ['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'go', 'rs', 'swift', 'dart', 'php', 'css', 'scss', 'less', 'glsl', 'vert',
  'frag', 'hlsl', 'wgsl', 'shader', 'zs', 'json', 'jsonc', 'json5', 'proto', 'm', 'mm'])
  EXT_FAMILY[e] = 'c'
for (const e of ['py', 'pyi', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'yaml', 'yml', 'toml', 'rb', 'r', 'pl', 'ini',
  'cfg', 'conf', 'properties', 'mcfunction', 'cmake', 'nix', 'ex', 'exs', 'jl'])
  EXT_FAMILY[e] = 'hash'
for (const e of ['lua', 'sql', 'hs'])
  EXT_FAMILY[e] = 'dash'

const STRINGS = String.raw`"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|\x60(?:[^\x60\\]|\\.)*\x60?`
const WORDS = String.raw`@[A-Za-z_][\w.]*|\b\d[\w.]*\b|[A-Za-z_$][\w$]*`
const TOKEN: Record<Family, RegExp> = {
  c: new RegExp(String.raw`(\/\/.*$|\/\*.*?(?:\*\/|$)|${STRINGS}|${WORDS})`, 'g'),
  hash: new RegExp(String.raw`(#.*$|${STRINGS}|${WORDS})`, 'g'),
  dash: new RegExp(String.raw`(--.*$|${STRINGS}|${WORDS})`, 'g'),
  plain: new RegExp(String.raw`(${STRINGS})`, 'g'),
}

const KEYWORDS = new Set(('abstract and as assert async await break case catch class const continue def default del do elif else '
  + 'enum except export extends false final finally fn for from func function global if impl import in instanceof interface is '
  + 'lambda let local match mod module new nil none not null of or override package pass private protected pub public raise '
  + 'record return self static struct super switch synchronized this throw throws trait true try type typeof use val var void '
  + 'volatile when where while with yield fun object companion data sealed suspend inline internal open crate mut ref loop '
  + 'then end None True False nullptr auto using namespace template typename go chan defer select range unsafe extern '
  + 'readonly declare keyof satisfies get set').split(' '))

function familyOf(path: string): Family {
  const name = path.split('/').pop()?.toLowerCase() ?? ''
  if (name === 'dockerfile' || name === 'makefile') return 'hash'
  return EXT_FAMILY[name.split('.').pop() ?? ''] ?? 'plain'
}

function span(cls: string | null, text: string): Node {
  if (!cls) return document.createTextNode(text)
  const s = document.createElement('span')
  s.className = cls
  s.textContent = text
  return s
}

function classify(tok: string, line: string, end: number): string | null {
  const c = tok[0]
  if (tok.startsWith('//') || tok.startsWith('/*') || c === '#' || tok.startsWith('--')) return 'tk-com'
  if (c === '"' || c === '\'' || c === '`') return 'tk-str'
  if (c === '@') return 'tk-ann'
  if (/^\d/.test(tok)) return 'tk-num'
  if (KEYWORDS.has(tok)) return 'tk-kw'
  if (/^\s*\(/.test(line.slice(end))) return 'tk-fn'
  if (/^[A-Z][A-Za-z0-9_]*[a-z]/.test(tok)) return 'tk-type'
  return null
}

/** Syntax-highlight lines (C-like / # / -- comment families; good enough for a projector). */
export function highlightLines(lines: string[], path: string): HTMLElement[] {
  const fam = familyOf(path)
  const rx = TOKEN[fam]
  let inBlock = false
  return lines.map((line) => {
    const row = document.createElement('span')
    row.className = 'src'
    let rest = line
    if (inBlock) {
      const close = rest.indexOf('*/')
      if (close === -1) {
        row.append(span('tk-com', rest))
        return row
      }
      row.append(span('tk-com', rest.slice(0, close + 2)))
      rest = rest.slice(close + 2)
      inBlock = false
    }
    rx.lastIndex = 0
    let last = 0
    let m: RegExpExecArray | null
    while ((m = rx.exec(rest)) !== null) {
      const tok = m[0]
      if (!tok) {
        rx.lastIndex++
        continue
      }
      if (m.index > last) row.append(span(null, rest.slice(last, m.index)))
      row.append(span(classify(tok, rest, rx.lastIndex), tok))
      if (fam === 'c' && tok.startsWith('/*') && !tok.endsWith('*/')) inBlock = true
      last = rx.lastIndex
    }
    if (last < rest.length) row.append(span(null, rest.slice(last)))
    return row
  })
}

/** Plain line with the search terms marked. */
function markTerms(text: string, terms: RegExp | null): HTMLElement {
  const row = document.createElement('span')
  row.className = 'src'
  if (!terms) {
    row.textContent = text
    return row
  }
  let last = 0
  for (const m of text.matchAll(terms)) {
    if (m.index! > last) row.append(text.slice(last, m.index))
    const mark = document.createElement('mark')
    mark.textContent = m[0]
    row.append(mark)
    last = m.index! + m[0].length
  }
  row.append(text.slice(last))
  return row
}

export class CodePanel {
  readonly el: HTMLElement
  private title: HTMLElement
  private meta: HTMLElement
  private body: HTMLElement
  private raf = 0
  private userScrolled = false

  constructor(closable: boolean, private onVisible: (open: boolean) => void) {
    this.title = h('div', { class: 'code-title' })
    this.meta = h('div', { class: 'code-meta' })
    this.body = h('div', { class: 'code-body' })
    const close = closable ? h('button', { class: 'code-close', title: '閉じる', onclick: () => this.hide() }, '✕') : null
    this.el = h('aside', { class: 'code' },
      h('div', { class: 'code-head' },
        h('span', { class: 'code-dots' }, h('i'), h('i'), h('i')),
        h('div', { class: 'code-heading' }, this.title, this.meta),
        close,
      ),
      this.body,
    )
    const stop = () => { this.userScrolled = true }
    this.body.addEventListener('wheel', stop, { passive: true })
    this.body.addEventListener('pointerdown', stop)
  }

  get visible(): boolean { return this.el.classList.contains('visible') }

  showFile(cmd: CodeShow): void {
    this.title.textContent = cmd.path
    this.meta.textContent = `${cmd.repo}　L${cmd.start}–${cmd.end} / ${cmd.total}`
    const rows = highlightLines(cmd.lines, cmd.path).map((src, i) =>
      h('div', { class: 'code-line' }, h('span', { class: 'ln', text: String(cmd.start + i) }), src))
    this.body.replaceChildren(...rows)
    this.open(Math.min(32, Math.max(8, cmd.lines.length * 0.16)))
  }

  showSearch(cmd: CodeSearch): void {
    const terms = cmd.query.split('|').map(t => t.trim()).filter(Boolean)
      .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    const rx = terms.length ? new RegExp(terms.join('|'), 'gi') : null
    this.title.textContent = `検索：${cmd.query}`
    this.meta.textContent = `${cmd.repo}　${cmd.files} ファイル・${cmd.lines} 行`
    const rows: HTMLElement[] = []
    let last = ''
    for (const hit of cmd.hits) {
      if (hit.path !== last) {
        rows.push(h('div', { class: 'code-file', text: hit.path }))
        last = hit.path
      }
      if (hit.line) rows.push(h('div', { class: 'code-line' }, h('span', { class: 'ln', text: String(hit.line) }), markTerms(hit.text, rx)))
    }
    if (!rows.length) rows.push(h('div', { class: 'code-empty', text: '見つかりませんでした' }))
    this.body.replaceChildren(...rows)
    this.open(0)
  }

  hide(): void {
    cancelAnimationFrame(this.raf)
    if (!this.visible) return
    this.el.classList.remove('visible')
    this.onVisible(false)
  }

  /** Show, then drift down through a long file while she talks about it. */
  private open(scrollSeconds: number): void {
    cancelAnimationFrame(this.raf)
    this.userScrolled = false
    this.body.scrollTop = 0
    this.el.classList.remove('visible')
    void this.el.offsetWidth
    this.el.classList.add('visible')
    this.onVisible(true)
    if (scrollSeconds <= 0) return
    const t0 = performance.now() + 1800
    const step = (now: number) => {
      if (this.userScrolled || !this.visible) return
      const max = this.body.scrollHeight - this.body.clientHeight
      if (max <= 0) return
      const k = Math.min(1, Math.max(0, (now - t0) / (scrollSeconds * 1000)))
      this.body.scrollTop = max * (k * k * (3 - 2 * k))
      if (k < 1) this.raf = requestAnimationFrame(step)
    }
    this.raf = requestAnimationFrame(step)
  }
}
