// Fake backend for ?mock=1: no audio, scripted replies, enough to exercise the UI.
import type { ClientMessage, GalleryPayload, ServerMessage, ShowState } from '../types'
import type { MockServer } from './session'

export function createMockServer(gallery: GalleryPayload): MockServer {
  const show = gallery.modes.presentation.show
  let index = 0
  let isPresentation = false
  let timers: number[] = []

  const stateOf = (running: boolean): ShowState => {
    const beats = show?.beats ?? []
    return { index, total: beats.length, beat: beats[index] ?? null, next: beats[index + 1] ?? null, running }
  }
  const later = (ms: number, fn: () => void) => { timers.push(window.setTimeout(fn, ms)) }
  const cancel = () => { timers.forEach(clearTimeout); timers = [] }

  const speak = (emit: (m: ServerMessage) => void, lines: string[], before?: ServerMessage[], after?: ServerMessage[], done?: () => void) => {
    cancel()
    emit({ type: 'status', state: 'thinking' })
    later(500, () => {
      before?.forEach(emit)
      emit({ type: 'status', state: 'speaking' })
      lines.forEach((text, i) => later(i * 2200, () => {
        emit({ type: 'message.delta', text: `[relaxed]${text}` })
        emit({ type: 'sentence', seq: i, text, emotion: i === 0 ? 'happy' : 'relaxed' })
      }))
      later(lines.length * 2200, () => {
        after?.forEach(emit)
        emit({ type: 'message.end', text: lines.join('') })
        emit({ type: 'audio.end' })
        emit({ type: 'status', state: 'idle' })
        done?.()
      })
    })
  }

  return {
    handle(msg: ClientMessage | ArrayBuffer, emit) {
      if (msg instanceof ArrayBuffer) return
      const title = (id: string | null) => gallery.exhibits.find(e => e.id === id)?.title ?? ''
      switch (msg.type) {
        case 'hello':
          isPresentation = msg.mode === 'presentation'
          emit({ type: 'ready', mode: msg.mode, guide_name: gallery.guide.name })
          if (msg.mode === 'presentation') emit({ type: 'show.state', ...stateOf(false) })
          break
        case 'greet':
          speak(emit, ['ふぁ…いらっしゃい。', 'ここはリポジトリの展覧会だよ。気になる作品、えらんでね。'])
          break
        case 'visit':
          emit({ type: 'ui.command', action: 'focus', exhibit_id: msg.exhibit_id })
          speak(emit, [`これは${title(msg.exhibit_id)}。`, 'モックだから、中身はまだないけど…いい作品だよ。'])
          break
        case 'text':
        case 'audio.end': {
          if (isPresentation && show && index < show.beats.length) {
            runBeat(emit)
            break
          }
          emit({ type: 'transcript.user', text: msg.type === 'text' ? msg.text : '（音声）' })
          speak(emit, ['うん…なるほどね。', 'モックだから、ちゃんとは答えられないんだ。'])
          break
        }
        case 'interrupt':
          cancel()
          emit({ type: 'status', state: 'idle' })
          if (isPresentation) emit({ type: 'show.state', ...stateOf(false) })
          break
        case 'cue':
          if (!show) break
          if (msg.action === 'go') { runBeat(emit); break }
          if (msg.action === 'next') index = Math.min(show.beats.length, index + 1)
          if (msg.action === 'prev') index = Math.max(0, index - 1)
          if (msg.action === 'goto' && msg.index !== undefined) index = Math.max(0, Math.min(show.beats.length, msg.index))
          emit({ type: 'show.state', ...stateOf(false) })
          break
        case 'demo.closed':
          break
      }
    },
  }

  function runBeat(emit: (m: ServerMessage) => void): void {
    const beat = show?.beats[index]
    if (!beat) return
    emit({ type: 'show.state', ...stateOf(true) })
    const before: ServerMessage[] = [{ type: 'ui.command', action: 'focus', exhibit_id: beat.focus }]
    const after: ServerMessage[] = beat.demo ? [{ type: 'ui.command', action: 'demo.open', exhibit_id: beat.demo, kind: 'native', title: 'デモ' }] : []
    speak(emit, [`「${beat.title}」の番だね。`, `${beat.goal}…って感じで話すよ。`], before, after, () => {
      index++
      emit({ type: 'show.state', ...stateOf(false) })
    })
  }
}
