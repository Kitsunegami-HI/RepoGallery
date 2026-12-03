// PCM helpers for the recorder (encodeWAV ported from site/templates/voice.html).

/** Float32 mono PCM -> 16-bit PCM WAV bytes. */
export function encodeWAV(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const bytesPerSample = 2
  const dataSize = samples.length * bytesPerSample
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)
  const writeString = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  writeString(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeString(8, 'WAVE')
  writeString(12, 'fmt ')
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * bytesPerSample, true)
  view.setUint16(32, bytesPerSample, true)
  view.setUint16(34, 16, true)
  writeString(36, 'data')
  view.setUint32(40, dataSize, true)
  let offset = 44
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true)
  }
  return buffer
}

export function concatFloat32(parts: Float32Array[]): Float32Array<ArrayBuffer> {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

/** Resample to `toRate` with OfflineAudioContext (proper filtering); box-filter fallback. */
export async function resample(input: Float32Array<ArrayBuffer>, fromRate: number, toRate: number): Promise<Float32Array> {
  if (fromRate === toRate || input.length === 0)
    return input
  const outLen = Math.max(1, Math.round(input.length * toRate / fromRate))
  try {
    const off = new OfflineAudioContext(1, outLen, toRate)
    const buf = off.createBuffer(1, input.length, fromRate)
    buf.copyToChannel(input, 0)
    const src = off.createBufferSource()
    src.buffer = buf
    src.connect(off.destination)
    src.start()
    const rendered = await off.startRendering()
    return rendered.getChannelData(0).slice()
  }
  catch {
    const out = new Float32Array(outLen)
    const ratio = fromRate / toRate
    for (let i = 0; i < outLen; i++) {
      const a = Math.floor(i * ratio)
      const b = Math.min(input.length, Math.max(a + 1, Math.floor((i + 1) * ratio)))
      let sum = 0
      for (let j = a; j < b; j++) sum += input[j]
      out[i] = sum / (b - a)
    }
    return out
  }
}
