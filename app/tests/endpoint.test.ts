// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Endpointer, type EndDecision } from '../src/endpoint.ts'

const FRAME_MS = 32 // one 512-sample VAD frame

/** Feed probabilities frame by frame from t=0; returns the first decision and when it came. */
function run(prob: (t: number) => number, untilMs = 40_000): { decision: EndDecision; at: number } {
  const e = new Endpointer(0)
  for (let t = 0; t <= untilMs; t += FRAME_MS) {
    const d = e.push(prob(t), t)
    if (d) return { decision: d, at: t }
  }
  return { decision: undefined, at: -1 }
}

test('no speech within 6 s cancels', () => {
  const r = run(() => 0)
  assert.equal(r.decision, 'cancel')
  assert.ok(r.at >= 6000 && r.at < 6000 + FRAME_MS, `at ${r.at}`)
})

test('ignores wake tail', () => {
  const r = run(t => (t < 300 ? 0.9 : 0))
  assert.equal(r.decision, 'cancel')
  assert.ok(r.at >= 6000, `at ${r.at}`)
})

test('1.5 s silence after speech sends', () => {
  const r = run(t => (t >= 500 && t < 2000 ? 0.9 : 0))
  assert.equal(r.decision, 'send')
  assert.ok(r.at >= 3468 && r.at < 3468 + 2 * FRAME_MS, `at ${r.at}`) // last speech frame ~1984 ms + 1500
})

test('short pause mid-sentence does not send', () => {
  const r = run(t => (t >= 500 && t < 2000) || (t >= 3200 && t < 5000) ? 0.9 : 0, 6000)
  assert.equal(r.decision, undefined)
})

test('a single loud frame does not count as speech', () => {
  const r = run(t => (t === 1024 ? 0.9 : 0))
  assert.equal(r.decision, 'cancel')
})

test('30 s cap sends', () => {
  const r = run(() => 0.9)
  assert.equal(r.decision, 'send')
  assert.ok(r.at >= 30_000 && r.at < 30_000 + FRAME_MS, `at ${r.at}`)
})

test('one decision only', () => {
  const e = new Endpointer(0)
  let first: EndDecision
  let t = 0
  for (; !first; t += FRAME_MS) first = e.push(0, t)
  assert.equal(e.push(0, t + 10_000), undefined)
  assert.equal(e.push(0.9, t + 40_000), undefined)
})
