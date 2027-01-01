// Run: npm test   (the real-model test needs public/wake/, fetched by `npm run wake:assets` before tests)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as ort from 'onnxruntime-web'
import { CHUNK, FeaturePipeline, Trigger, type WakeModels, loadWakeModels } from '../src/wake.ts'
import { chunks, readWav } from './wav.ts'

/** Fake models that record the size of what they were given. */
function fakes(score = 0.9) {
  const calls = { mel: [] as number[], embed: [] as number[], wake: [] as number[] }
  const m: WakeModels = {
    wakeFrames: 16,
    async mel(x) { calls.mel.push(x.length); return new Float32Array(8 * 32).fill(1) },
    async embed(win) { calls.embed.push(win.length); return new Float32Array(96).fill(0.5) },
    async wake(feats) { calls.wake.push(feats.length); return score },
  }
  return { m, calls }
}

test('mel gets 1760 samples per chunk, embed the last 76 frames, wake the last 16 embeddings', async () => {
  const { m, calls } = fakes()
  const p = new FeaturePipeline(m)
  for (let i = 0; i < 6; i++) await p.push(new Int16Array(CHUNK)) // the wake model runs from the 6th chunk
  assert.equal(calls.mel.at(-1), 1760)
  assert.equal(calls.embed.at(-1), 76 * 32)
  assert.equal(calls.wake.at(-1), 16 * 96)
})

test('first 5 scores are 0, then the model score comes through', async () => {
  const p = new FeaturePipeline(fakes(0.9).m)
  const scores: number[] = []
  for (let i = 0; i < 6; i++) scores.push(await p.push(new Int16Array(CHUNK)))
  assert.deepEqual(scores, [0, 0, 0, 0, 0, 0.9])
})

test('reset brings back the 5 silent scores', async () => {
  const p = new FeaturePipeline(fakes(0.9).m)
  for (let i = 0; i < 6; i++) await p.push(new Int16Array(CHUNK))
  p.reset()
  assert.equal(await p.push(new Int16Array(CHUNK)), 0)
})

test('pushMany gives the same scores as one push per chunk', async () => {
  // Scores that depend on what the wake model is given, so any difference in features shows.
  const model = () => {
    let n = 0
    const m: WakeModels = {
      wakeFrames: 16,
      async mel(x) { return new Float32Array(8 * 32).map((_, i) => (x[(i * 7) % x.length] + n++) % 13) },
      async embed(win) { return new Float32Array(96).map((_, i) => win[(i * 5) % win.length]) },
      async wake(feats) { return feats.reduce((a, b) => a + b, 0) % 1 },
    }
    return m
  }
  const audio = Array.from({ length: 10 }, (_, k) => new Int16Array(CHUNK).map((_, i) => (i * k) % 97))
  const one = new FeaturePipeline(model())
  const a: number[] = []
  for (const c of audio) a.push(await one.push(c))
  const many = new FeaturePipeline(model())
  const b: number[] = []
  for (let i = 0; i < audio.length; i += 2) b.push(...await many.pushMany(audio.slice(i, i + 2)))
  assert.deepEqual(b, a)
})

test('pushMany hands all its embedding windows to embedMany at once', async () => {
  const batches: number[] = []
  const { m } = fakes()
  m.mel = async x => new Float32Array(Math.floor(x.length / 160) * 32) // 4 s of seed noise gives 400 frames
  m.embedMany = async wins => { batches.push(wins.length); return wins.map(() => new Float32Array(96)) }
  const p = new FeaturePipeline(m)
  await p.pushMany([new Int16Array(CHUNK), new Int16Array(CHUNK)])
  assert.equal(batches.at(-1), 2)
  assert.ok(batches[0] > 2, 'the noise seed goes through embedMany too')
})

test('trigger fires at 0.5 and then waits 2 s', () => {
  const t = new Trigger()
  assert.equal(t.check(0.49, 0), false)
  assert.equal(t.check(0.5, 100), true)
  assert.equal(t.check(0.9, 2000), false)
  assert.equal(t.check(0.9, 2100), true)
})

async function maxScore(file: string): Promise<number> {
  const p = new FeaturePipeline(await loadWakeModels('public/wake/', ort))
  let max = 0
  for (const c of chunks(readWav(file, 1000), CHUNK)) max = Math.max(max, await p.push(c))
  return max
}

test('real models: "hey jarvis" fires', async () => {
  const s = await maxScore('tests/fixtures/hey_jarvis.wav')
  assert.ok(s >= 0.5, `max score ${s}`)
})

test('real models: other speech does not fire', async () => {
  const s = await maxScore('tests/fixtures/other_speech.wav')
  assert.ok(s < 0.5, `max score ${s}`)
})
