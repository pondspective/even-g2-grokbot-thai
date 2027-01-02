// Test helper: read a 16 kHz mono s16le WAV (as made by `afconvert -d LEI16@16000 -c 1`) into samples,
// with optional silence before and after.
import { readFileSync } from 'node:fs'

export function readWav(path: string, padMs = 0): Int16Array {
  const buf = readFileSync(path)
  let at = 12 // skip RIFF....WAVE
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4)
    const len = buf.readUInt32LE(at + 4)
    if (id === 'data') {
      const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset + at + 8, buf.byteOffset + at + 8 + len))
      const pad = Math.round(16 * padMs)
      const out = new Int16Array(pad + pcm.length + pad)
      out.set(pcm, pad)
      return out
    }
    at += 8 + len + (len & 1)
  }
  throw new Error(`${path}: no data chunk`)
}

/** Cut samples into whole chunks of `size` (the remainder is dropped). */
export function chunks(samples: Int16Array, size: number): Int16Array[] {
  const out: Int16Array[] = []
  for (let i = 0; i + size <= samples.length; i += size) out.push(samples.slice(i, i + size))
  return out
}
