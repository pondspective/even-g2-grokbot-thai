// Run: npm test
// The worker protocol, with the client and the worker side joined by an in-memory channel.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as ort from 'onnxruntime-web'
import { chunks, readWav } from './wav.ts'
import { type Engine, type WorkerLike, connectWorkerEngine, createEngine, serveEngine, startHelpers } from '../src/engine.ts'

test('real models: the engine scores audio, and the probe times each model', async () => {
  const e = await createEngine('public/wake/', ort)
  const scores = await e.score(new Int16Array(2560))
  assert.equal(scores.length, 2) // one per 80 ms
  const r = await e.probe()
  assert.equal(r.where, 'page')
  assert.equal(r.simd, true)
  assert.equal(r.helpers, 0)
  for (const k of ['jsLoopMs', 'melMs', 'embedMs', 'wakeMs', 'embedPairMs', 'vadMs'] as const) assert.ok(r[k] > 0, `${k} = ${r[k]}`)
})

test('real models: with a helper, embeddings are split between it and this engine, and scores do not change', async () => {
  const plain = await createEngine('public/wake/', ort)
  const helperCalls: number[] = []
  const helperEngine = await createEngine('public/wake/', ort)
  const helper: Engine = { ...helperEngine, embed: w => { helperCalls.push(w.length); return helperEngine.embed(w) } }
  const split = await createEngine('public/wake/', ort, { engines: [helper] })
  // Each engine seeds itself with its own random noise (as openWakeWord does), so scores match closely, not exactly.
  let maxSplit = 0
  for (const c of chunks(readWav('tests/fixtures/hey_jarvis.wav', 1000), 2560)) {
    const [a, b] = [await split.score(c), await plain.score(c)]
    a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 0.05, `split ${v} vs plain ${b[i]}`))
    maxSplit = Math.max(maxSplit, ...a)
  }
  assert.ok(maxSplit >= 0.5, `"hey jarvis" max score with a helper ${maxSplit}`)
  assert.ok(helperCalls.length > 4, `helper embeds ${helperCalls.length}`)
  assert.equal((await split.probe()).helpers, 1)
})

/** A fake engine that records the order it was called in. */
function fakeEngine(calls: string[], over: Partial<Engine> = {}): Engine {
  return {
    async score(c) { calls.push(`score ${c.length}`); return [0.25, 0.5] },
    async speech(c) { calls.push(`speech ${c.length}`); return 0.75 },
    resetSpotter() { calls.push('resetSpotter') },
    resetSpeech() { calls.push('resetSpeech') },
    async embed(w) { calls.push(`embed ${w.length}`); return new Float32Array(96).fill(w[0]) },
    async probe() { return { where: 'test', cores: 1, helpers: 0, jsLoopMs: 1, simd: true, melMs: 1, embedMs: 1, wakeMs: 1, embedPairMs: 1, vadMs: 1 } },
    ...over,
  }
}

/** A worker whose other end is served by serveEngine, through structuredClone like the real thing. */
function channel(make: (base: string, helpers: number) => Promise<Engine>): WorkerLike & { fail(msg: string): void } {
  const w: WorkerLike & { fail(msg: string): void } = {
    onmessage: null,
    onerror: null,
    postMessage(m) { queueMicrotask(() => toWorker(structuredClone(m))) },
    terminate() {},
    fail(msg) { w.onerror?.({ message: msg } as ErrorEvent) },
  }
  const toWorker = serveEngine(m => queueMicrotask(() => w.onmessage?.({ data: structuredClone(m) } as MessageEvent)), make)
  return w
}

test('score and speech values come back from the worker', async () => {
  const calls: string[] = []
  const e = await connectWorkerEngine(channel(async () => fakeEngine(calls)), './wake/', 1000)
  assert.deepEqual(await e.score(new Int16Array(2560)), [0.25, 0.5])
  assert.equal(await e.speech(new Int16Array(512)), 0.75)
  assert.deepEqual(await e.embed(new Float32Array(76 * 32).fill(3)), new Float32Array(96).fill(3))
  assert.deepEqual(calls, ['score 2560', 'speech 512', `embed ${76 * 32}`])
})

test('resets run in order with the model calls around them', async () => {
  const calls: string[] = []
  const e = await connectWorkerEngine(channel(async () => fakeEngine(calls)), './wake/', 1000)
  const a = e.score(new Int16Array(2560))
  e.resetSpotter()
  const b = e.speech(new Int16Array(512))
  e.resetSpeech()
  await Promise.all([a, b])
  await e.probe() // a round trip, so the last reset has run
  assert.deepEqual(calls, ['score 2560', 'resetSpotter', 'speech 512', 'resetSpeech'])
})

test('the engine is created with the base URL and helper count given', async () => {
  let got = ''
  await connectWorkerEngine(channel(async (base, helpers) => { got = `${base} ${helpers}`; return fakeEngine([]) }), 'http://x/wake/', 1000, 1)
  assert.equal(got, 'http://x/wake/ 1')
})

test('startHelpers: each helper is a worker engine asked for no helpers of its own', async () => {
  const asked: number[] = []
  const h = await startHelpers(2, () => channel(async (_, n) => { asked.push(n); return fakeEngine([]) }), './wake/', 1000)
  assert.equal(h.engines.length, 2)
  assert.equal(h.error, undefined)
  assert.deepEqual(asked, [0, 0])
})

test('startHelpers: a helper that fails to load is reported, not thrown', async () => {
  const h = await startHelpers(1, () => channel(async () => { throw new Error('no wasm') }), './wake/', 1000)
  assert.equal(h.engines.length, 0)
  assert.match(h.error ?? '', /no wasm/)
})

test('a model error rejects that call only', async () => {
  const e = await connectWorkerEngine(channel(async () => fakeEngine([], {
    async score() { throw new Error('boom') },
  })), './wake/', 1000)
  await assert.rejects(e.score(new Int16Array(1280)), /boom/)
  assert.equal(await e.speech(new Int16Array(512)), 0.75)
})

test('a failed load rejects the connect', async () => {
  await assert.rejects(
    connectWorkerEngine(channel(async () => { throw new Error('no wasm') }), './wake/', 1000), /no wasm/)
})

test('a load that never answers times out', async () => {
  await assert.rejects(
    connectWorkerEngine(channel(() => new Promise(() => {})), './wake/', 50), /timed out/)
})

test('a worker error rejects the calls still waiting, and later ones', async () => {
  const w = channel(async () => fakeEngine([], { score: () => new Promise(() => {}) }))
  const e = await connectWorkerEngine(w, './wake/', 1000)
  const pending = e.score(new Int16Array(1280))
  w.fail('worker died')
  await assert.rejects(pending, /worker died/)
  await assert.rejects(e.speech(new Int16Array(512)), /worker died/)
})
