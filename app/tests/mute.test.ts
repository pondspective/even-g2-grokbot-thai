// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HOLD_MS, OthersMute } from '../src/mute.ts'

const FRAME_MS = 50 // what the G2 sent on 2026-12-30
const HOLD_FRAMES = HOLD_MS / FRAME_MS
const frame = (bytes = FRAME_MS * 32) => new Uint8Array(bytes).fill(7)
const isSilent = (pcm: Uint8Array) => pcm.every(b => b === 0)

/** Which frames came out silent: '.' heard, 'M' muted. */
function run(mute: OthersMute, roles: (string | undefined)[]): string {
  return roles.map(r => (isSilent(mute.filter(r, frame())) ? 'M' : '.')).join('')
}
const times = (n: number, role: string) => Array<string>(n).fill(role)

test('self and unknown frames, and frames with no tag, pass as the very same bytes', () => {
  const mute = new OthersMute()
  for (const role of ['self', 'unknown', undefined]) {
    for (let i = 0; i < HOLD_FRAMES * 3; i++) {
      const pcm = frame()
      assert.equal(mute.filter(role, pcm), pcm)
      assert.ok(pcm.every(b => b === 7))
    }
  }
  assert.equal(mute.mutedMs, 0)
})

test('other is muted only after it has held for the hold time', () => {
  assert.equal(run(new OthersMute(), times(HOLD_FRAMES + 3, 'other')), '.'.repeat(HOLD_FRAMES) + 'MMM')
})

test('a flickering tag never mutes: every self or unknown frame starts the hold again', () => {
  for (const other of ['self', 'unknown']) {
    const roles = Array.from({ length: 5 }, () => [...times(HOLD_FRAMES, 'other'), other]).flat()
    assert.equal(run(new OthersMute(), roles), '.'.repeat(roles.length))
  }
})

test('going back to self is heard at once, and muting again needs a full new hold', () => {
  const roles = [...times(HOLD_FRAMES + 1, 'other'), 'self', ...times(HOLD_FRAMES + 1, 'other')]
  assert.equal(run(new OthersMute(), roles), '.'.repeat(HOLD_FRAMES) + 'M.' + '.'.repeat(HOLD_FRAMES) + 'M')
})

test('a muted frame is silence of the same byte length, and the original is not changed', () => {
  const mute = new OthersMute()
  run(mute, times(HOLD_FRAMES, 'other'))
  for (const bytes of [2, 320, 1601, 3200]) {
    const pcm = frame(bytes)
    const out = mute.filter('other', pcm)
    assert.equal(out.byteLength, bytes)
    assert.ok(isSilent(out))
    assert.ok(pcm.every(b => b === 7))
  }
})

test('the hold is measured in audio time, not in frames', () => {
  const mute = new OthersMute()
  assert.ok(!isSilent(mute.filter('other', frame(HOLD_MS * 32))))
  assert.ok(isSilent(mute.filter('other', frame(320))))
})

test('it reports how much was muted, for tuning', () => {
  const mute = new OthersMute()
  run(mute, times(HOLD_FRAMES + 4, 'other'))
  assert.equal(mute.mutedMs, 4 * FRAME_MS)
})
