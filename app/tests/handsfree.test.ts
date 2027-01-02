// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HandsFree, type HandsFreeDeps, type HandsFreeOptions } from '../src/handsfree.ts'

/** 80 ms of audio (1280 samples) as s16le bytes: silence, or a steady level (as int16) if given. */
const chunk80 = (level = 0) => {
  const b = new Uint8Array(2560)
  for (let i = 0; i < b.length; i += 2) { b[i] = level & 0xff; b[i + 1] = (level >> 8) & 0xff }
  return b
}

/** Most tests switch the loudness gate off (threshold 0), so silence is scored like any audio. */
function setup(over: Partial<HandsFreeDeps> = {}, opts: HandsFreeOptions = { gateRms: 0 }) {
  const log = { wake: 0, end: [] as boolean[], resetSpotter: 0, resetSpeech: 0, score: 0, speech: 0, errors: [] as unknown[] }
  let score = 0
  let speech = 0
  const deps: HandsFreeDeps = {
    async score(c) { log.score++; return Array.from({ length: c.length / 1280 }, () => score) }, // one per 80 ms
    async speech() { log.speech++; return speech },
    resetSpotter() { log.resetSpotter++ },
    resetSpeech() { log.resetSpeech++ },
    onWake() { log.wake++ },
    onEnd(send) { log.end.push(send) },
    onError(e) { log.errors.push(e) },
    ...over,
  }
  const hf = new HandsFree(deps, opts)
  return {
    hf, log,
    setScore(v: number) { score = v },
    setSpeech(v: number) { speech = v },
    /** Push `ms` of audio in 80 ms events, and wait until processed. */
    async feed(ms: number, recording: boolean, level = 0) {
      for (let t = 0; t < ms; t += 80) hf.audio(chunk80(level), recording)
      await hf.idle()
    },
  }
}

test('wake starts recording from any non-recording state', async () => {
  const s = setup()
  s.setScore(0.9)
  await s.feed(400, false)
  assert.equal(s.log.wake, 1) // the 2 s cooldown stops the next chunks firing again
  assert.ok(s.log.resetSpotter >= 1)
})

test('no spotting while recording', async () => {
  const s = setup()
  s.setScore(0.9)
  await s.feed(400, true)
  assert.equal(s.log.wake, 0)
  assert.equal(s.log.score, 0)
})

test('wake-started recording ends itself', async () => {
  const s = setup()
  s.hf.recordingStarted(true)
  assert.equal(s.log.resetSpeech, 1)
  s.setSpeech(0.9)
  await s.feed(2000, true)
  s.setSpeech(0)
  await s.feed(2000, true)
  assert.deepEqual(s.log.end, [true])
})

test('tap-started recording never auto-ends', async () => {
  const s = setup()
  s.hf.recordingStarted(false)
  await s.feed(8000, true)
  assert.equal(s.log.speech, 0)
  assert.deepEqual(s.log.end, [])
})

test('manual stop clears endpointer', async () => {
  const s = setup()
  s.hf.recordingStarted(true)
  s.hf.recordingEnded()
  await s.feed(8000, false)
  assert.deepEqual(s.log.end, [])
  assert.equal(s.log.speech, 0)
})

test('scores 160 ms at a time, one score per 80 ms', async () => {
  const sizes: number[] = []
  const s = setup({ async score(c) { sizes.push(c.length); return [0, 0] } })
  await s.feed(800, false)
  assert.deepEqual(sizes, [2560, 2560, 2560, 2560, 2560])
})

test('the second score of a batch can fire too', async () => {
  const s = setup({ async score() { return [0.1, 0.9] } })
  await s.feed(160, false)
  assert.equal(s.log.wake, 1)
})

test('drops backlog over 3 s', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  let calls = 0
  const s = setup({ async score() { if (calls++ === 0) await gate; return [0, 0] } })
  s.hf.audio(chunk80(), false)
  s.hf.audio(chunk80(), false) // the loop takes these two and hangs in score()
  for (let i = 0; i < 40; i++) s.hf.audio(chunk80(), false) // 40 x 1280 = 51,200 samples queued
  release()
  await s.hf.idle()
  // The reset waits for the model call in flight, so it never runs in the middle of one.
  assert.equal(s.log.resetSpotter, 1)
  assert.ok(calls < 1 + 20, `score calls ${calls}`) // part of the backlog was dropped
})

test('a backlog under 3 s is worked through, not dropped', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  let calls = 0
  const s = setup({ async score() { if (calls++ === 0) await gate; return [0, 0] } })
  for (let i = 0; i < 30; i++) s.hf.audio(chunk80(), false) // 2.4 s
  release()
  await s.hf.idle()
  assert.equal(s.log.resetSpotter, 0)
  assert.equal(calls, 15)
})

test('gate on: silence is not scored', async () => {
  const s = setup({}, { gateRms: 200 })
  for (let i = 0; i < 4; i++) await s.feed(2000, false) // in steps: all at once would overflow the 3 s backlog
  assert.equal(s.log.score, 0)
})

test('gate on: sound is scored along with the second of quiet before it', async () => {
  const s = setup({}, { gateRms: 200 })
  await s.feed(2000, false)
  await s.feed(2000, false)
  await s.feed(160, false, 1000)
  // ~1 s of pre-roll in 160 ms batches, then the loud batch
  assert.ok(s.log.score >= 6 && s.log.score <= 8, `score calls ${s.log.score}`)
})

test('gate on: reopening after spotting resets the spotter first', async () => {
  const s = setup({}, { gateRms: 200 })
  await s.feed(480, false, 1000)
  await s.feed(2000, false) // the gate closes after its hangover
  await s.feed(2000, false)
  const before = s.log.resetSpotter
  await s.feed(160, false, 1000)
  assert.equal(s.log.resetSpotter, before + 1)
})

test('stats count scored and skipped audio, and the loudest level', async () => {
  const s = setup({}, { gateRms: 200 })
  await s.feed(2400, false) // silence: closed
  await s.feed(160, false, 1000)
  const st = s.hf.takeStats()
  assert.ok(st.skippedMs > 0)
  assert.ok(st.scoredMs >= 160)
  assert.equal(Math.round(st.maxRms), 1000)
  assert.deepEqual(s.hf.takeStats(), { scoredMs: 0, skippedMs: 0, maxRms: 0 })
})

test('an inference error is reported once and stops spotting', async () => {
  let calls = 0
  const s = setup({ async score() { calls++; throw new Error('boom') } })
  await s.feed(800, false)
  assert.equal(s.log.errors.length, 1)
  assert.equal(calls, 1)
})

test('end of speech is timed by audio, not by the processing clock', async () => {
  const s = setup()
  s.hf.recordingStarted(true)
  for (let i = 0; i < 100; i++) s.hf.audio(chunk80(), true) // 8 s of silence pushed at once: the phone's clock plays no part
  await s.hf.idle()
  assert.deepEqual(s.log.end, [false]) // nothing said within 6 s of audio: cancel
})

test('no spotting once a wake recording has started, even for audio queued before it', async () => {
  const s = setup()
  s.setScore(0.9)
  s.hf.recordingStarted(true)
  await s.feed(800, false)
  assert.equal(s.log.wake, 0)
})
