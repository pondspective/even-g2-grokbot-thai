// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BAR_MS, MicMeter } from '../src/meter.ts'

/** PCM16 LE, 16 kHz mono: a square wave, so its loudness is exactly 20*log10(amplitude / 32768). */
function tone(ms: number, dbfs: number): Uint8Array {
  const amplitude = Math.round(32768 * 10 ** (dbfs / 20))
  const pcm = new Uint8Array(ms * 16 * 2)
  const view = new DataView(pcm.buffer)
  for (let i = 0; i < ms * 16; i++) view.setInt16(i * 2, i % 2 ? amplitude : -amplitude, true)
  return pcm
}

test('no bars before the mic has sent anything', () => {
  assert.equal(new MicMeter().bars(0), '')
})

test('a silent mic shows five flat bars: it is on, but hears nothing', () => {
  const m = new MicMeter()
  m.push(new Uint8Array(BAR_MS * 32), 0)
  assert.equal(m.bars(0), '▁▁▁▁▁')
})

test('louder sound gives a taller bar, newest on the right', () => {
  const m = new MicMeter()
  for (const db of [-55, -45, -35, -25, -5]) m.push(tone(BAR_MS, db), 0)
  const heights = [...m.bars(0)].map(c => c.codePointAt(0)!)
  assert.equal(heights.length, 5)
  for (let i = 1; i < 5; i++) assert.ok(heights[i] > heights[i - 1], m.bars(0))
  assert.equal(m.bars(0).at(-1), '█')
})

test('only the last five bars are kept', () => {
  const m = new MicMeter()
  m.push(tone(BAR_MS, 0), 0)
  for (let i = 0; i < 5; i++) m.push(tone(BAR_MS, -90), 0)
  assert.equal(m.bars(0), '▁▁▁▁▁')
})

test('small packets add up to one bar, and push says when a bar is ready to draw', () => {
  const m = new MicMeter()
  const results = Array.from({ length: BAR_MS / 10 }, () => m.push(tone(10, -5), 0))
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(results.at(-1), true)
  assert.equal(m.bars(0), '▁▁▁▁█')
})

test('the bars disappear when audio stops arriving for a second', () => {
  const m = new MicMeter()
  m.push(tone(BAR_MS, -10), 1000)
  assert.notEqual(m.bars(1900), '')
  assert.equal(m.bars(2100), '')
})

test('a packet that is a view into a larger buffer, at an odd offset, is read correctly', () => {
  const big = new Uint8Array(BAR_MS * 32 + 3).fill(0x7f)
  big.set(new Uint8Array(BAR_MS * 32), 1)
  const m = new MicMeter()
  m.push(big.subarray(1, 1 + BAR_MS * 32), 0)
  assert.equal(m.bars(0), '▁▁▁▁▁')
})

test('the summary reports the quietest and loudest bar, for tuning on real glasses', () => {
  const m = new MicMeter()
  assert.equal(m.summary(), 'no audio')
  for (const db of [-50, -20, -30]) m.push(tone(BAR_MS, db), 0)
  assert.equal(m.summary(), 'quietest -50 dB, loudest -20 dB')
})
