// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SpeakerTags } from '../src/speaker.ts'

/** PCM16 LE, 16 kHz mono: a square wave, so its loudness is exactly 20*log10(amplitude / 32768). */
function sound(ms: number, dbfs = -20): Uint8Array {
  const amplitude = Math.round(32768 * 10 ** (dbfs / 20))
  const pcm = new Uint8Array(ms * 32)
  const view = new DataView(pcm.buffer)
  for (let i = 0; i < ms * 16; i++) view.setInt16(i * 2, i % 2 ? amplitude : -amplitude, true)
  return pcm
}

const lines = (t: SpeakerTags) => t.summary().split('\n')

test('the first line counts how many audio frames carried each speaker tag', () => {
  const tags = new SpeakerTags()
  for (const role of ['self', 'other', 'self', 'unknown', 'self', 'other']) tags.push(role, sound(100))
  assert.equal(lines(tags)[0], 'self 3, other 2, unknown 1')
})

test('without any "other" frame there is only the count line, with other shown as 0', () => {
  const tags = new SpeakerTags()
  tags.push('unknown', sound(100))
  assert.equal(tags.summary(), 'self 0, other 0, unknown 1')
})

test('a missing or unrecognised tag counts as unknown', () => {
  const tags = new SpeakerTags()
  tags.push(undefined, sound(100))
  tags.push('wearer', sound(100))
  assert.equal(tags.summary(), 'self 0, other 0, unknown 2')
})

test('a recording with no audio says so instead of showing zeros', () => {
  assert.equal(new SpeakerTags().summary(), 'no audio')
})

test('the timeline shows when "other" happened: O at least half, o some, - none, per half second', () => {
  const tags = new SpeakerTags()
  for (let i = 0; i < 5; i++) tags.push('other', sound(100))
  for (let i = 0; i < 5; i++) tags.push('self', sound(100))
  tags.push('other', sound(100))
  for (let i = 0; i < 4; i++) tags.push('self', sound(100))
  assert.equal(lines(tags)[1], 'other per 0.5 s: O-o')
})

test('the longest unbroken stretch of "other" is measured in time, and any other tag breaks it', () => {
  const tags = new SpeakerTags()
  for (const role of ['other', 'other', 'self', 'other', 'other', 'other', 'unknown', 'other']) tags.push(role, sound(40))
  assert.match(lines(tags)[2], /^longest other 120 ms,/)
})

test('loudness is averaged separately for self and other', () => {
  const tags = new SpeakerTags()
  tags.push('self', sound(100, -20))
  tags.push('other', sound(100, -50))
  tags.push('self', sound(100, -20))
  assert.match(lines(tags)[2], /loudness self -20 dB, other -50 dB$/)
})

test('loudness says none for self when every frame was tagged other', () => {
  const tags = new SpeakerTags()
  tags.push('other', sound(100, -30))
  assert.match(lines(tags)[2], /loudness self none, other -30 dB$/)
})

test('a frame that is a view at an odd offset in a larger buffer is read correctly and not changed', () => {
  const big = new Uint8Array(3203).fill(0x7f)
  big.set(sound(100, -40), 1)
  const before = big.slice()
  const tags = new SpeakerTags()
  tags.push('other', big.subarray(1, 3201))
  assert.match(lines(tags)[2], /other -40 dB$/)
  assert.deepEqual(big, before)
})
