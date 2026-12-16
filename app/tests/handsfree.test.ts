// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HandsFree, type HandsFreeDeps } from '../src/handsfree.ts'

/** 80 ms of audio (1280 samples) as s16le bytes. */
const chunk80 = () => new Uint8Array(2560)

function setup(over: Partial<HandsFreeDeps> = {}) {
  const log = { wake: 0, end: [] as boolean[], resetSpotter: 0, resetSpeech: 0, score: 0, speech: 0, errors: [] as unknown[] }
  let score = 0
  let speech = 0
  const deps: HandsFreeDeps = {
    async score() { log.score++; return score },
    async speech() { log.speech++; return speech },
    resetSpotter() { log.resetSpotter++ },
    resetSpeech() { log.resetSpeech++ },
    onWake() { log.wake++ },
    onEnd(send) { log.end.push(send) },
    onError(e) { log.errors.push(e) },
    ...over,
  }
  const hf = new HandsFree(deps)
  return {
    hf, log,
    setScore(v: number) { score = v },
    setSpeech(v: number) { speech = v },
    /** Push `ms` of audio in 80 ms events, and wait until processed. */
    async feed(ms: number, recording: boolean) {
      for (let t = 0; t < ms; t += 80) hf.audio(chunk80(), recording)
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

test('drops backlog over 1 s', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  let calls = 0
  const s = setup({ async score() { if (calls++ === 0) await gate; return 0 } })
  s.hf.audio(chunk80(), false) // the loop takes this one and hangs in score()
  for (let i = 0; i < 16; i++) s.hf.audio(chunk80(), false) // 16 x 1280 = 20,480 samples queued
  release()
  await s.hf.idle()
  // The reset waits for the model call in flight, so it never runs in the middle of one.
  assert.equal(s.log.resetSpotter, 1)
  assert.ok(calls < 1 + 16, `score calls ${calls}`) // part of the backlog was dropped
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
