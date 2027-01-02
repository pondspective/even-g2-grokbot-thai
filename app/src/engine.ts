// The wake word and voice-activity models behind one small interface, so they can run either on the
// page or in a Web Worker. On the phone they run in a worker: model calls are slower there than the
// audio they check, and on the page they starved every call to the glasses until it timed out.
// The worker can start helper workers of its own (the same script) to run embeddings in parallel:
// on the phone one embedding takes longer than the 80 ms of audio it covers.
import type { HandsFreeDeps } from './handsfree.ts'
import { Vad } from './vad.ts'
import { CHUNK, FeaturePipeline, loadWakeModels } from './wake.ts'

type Ort = typeof import('onnxruntime-web')

/** How fast this phone runs the models, measured once after they load. Times are medians in ms. */
export interface SpeedReport {
  where: string // 'worker' or 'page'
  cores: number
  helpers: number // helper workers running embeddings alongside this one
  helperError?: string // why a helper could not start
  jsLoopMs: number // a plain JS loop: tens of ms with a JIT, many times that without
  simd: boolean // WebAssembly SIMD, which onnxruntime-web's WASM build needs to be fast
  melMs: number // per 80 ms chunk
  embedMs: number // per 80 ms chunk
  wakeMs: number // per 80 ms chunk
  embedPairMs: number // two embeddings at once (one 160 ms spotter call), spread over the helpers
  vadMs: number // per 32 ms frame
}

export type Engine = Pick<HandsFreeDeps, 'score' | 'speech' | 'resetSpotter' | 'resetSpeech'> & {
  embed(win: Float32Array): Promise<Float32Array>
  probe(): Promise<SpeedReport>
}

export interface Helpers {
  engines: Engine[] // run the embedding model for this engine
  error?: string // why fewer started than asked for
}

/**
 * Load the models from `base` (a folder URL) and run them here, on whichever thread calls this.
 * With helpers, embeddings in a batch are spread over them and this thread.
 */
export async function createEngine(base: string, ort: Ort, helpers: Helpers = { engines: [] }): Promise<Engine> {
  const [models, vad] = await Promise.all([loadWakeModels(base, ort), Vad.load(base + 'silero_vad.onnx', ort)])
  const local = models.embed
  const embedders = [...helpers.engines.map(h => (w: Float32Array) => h.embed(w)), local] // helpers first: their work is posted before this thread gets busy
  if (helpers.engines.length) models.embedMany = wins => Promise.all(wins.map((w, i) => embedders[i % embedders.length](w)))
  const spot = new FeaturePipeline(models)
  return {
    score: c => spot.pushMany(chunksOf(c, CHUNK)),
    speech: c => vad.prob(c),
    embed: w => local(w),
    resetSpotter: () => spot.reset(),
    resetSpeech: () => vad.reset(),
    async probe() {
      const report: SpeedReport = {
        where: typeof (globalThis as { importScripts?: unknown }).importScripts === 'function' ? 'worker' : 'page',
        cores: navigator.hardwareConcurrency ?? 0,
        helpers: helpers.engines.length,
        ...(helpers.error ? { helperError: helpers.error } : {}),
        jsLoopMs: jsLoop(),
        simd: simdSupported(),
        melMs: await median(() => models.mel(new Float32Array(1760))),
        embedMs: await median(() => models.embed(new Float32Array(76 * 32))),
        wakeMs: await median(() => models.wake(new Float32Array(models.wakeFrames * 96))),
        embedPairMs: await median(() => (models.embedMany ?? (ws => Promise.all(ws.map(local))))([new Float32Array(76 * 32), new Float32Array(76 * 32)])),
        vadMs: await median(() => vad.prob(new Int16Array(512))),
      }
      vad.reset()
      return report
    },
  }
}

function chunksOf(c: Int16Array, size: number): Int16Array[] {
  const out: Int16Array[] = []
  for (let i = 0; i + size <= c.length; i += size) out.push(c.subarray(i, i + size))
  return out
}

/** Start `n` helper workers with `spawn` (in a worker: the same script again). Never throws. */
export async function startHelpers(n: number, spawn: () => WorkerLike, base: string, loadTimeoutMs: number): Promise<Helpers> {
  const engines: Engine[] = []
  try {
    for (let i = 0; i < n; i++) engines.push(await connectWorkerEngine(spawn(), base, loadTimeoutMs, 0))
    return { engines }
  } catch (e) {
    return { engines, error: e instanceof Error ? e.message : String(e) }
  }
}

function jsLoop(): number {
  const t0 = performance.now()
  let x = 0
  for (let i = 0; i < 5_000_000; i++) x = (x * 31 + i) | 0
  const ms = performance.now() - t0
  if (x === 42) console.log('') // keeps the loop from being optimised away
  return round(ms)
}

/** A minimal module using a v128 instruction (as in wasm-feature-detect). */
function simdSupported(): boolean {
  try {
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]))
  } catch { return false }
}

async function median(run: () => Promise<unknown>, n = 5): Promise<number> {
  const t: number[] = []
  for (let i = 0; i < n; i++) {
    const t0 = performance.now()
    await run()
    t.push(performance.now() - t0)
  }
  return round(t.sort((a, b) => a - b)[n >> 1])
}

const round = (ms: number) => Math.round(ms * 10) / 10

// ---------------------------------------------------------------- the worker protocol

type Request =
  | { op: 'init'; id: number; base: string; helpers: number }
  | { op: 'score' | 'speech'; id: number; pcm: Int16Array }
  | { op: 'embed'; id: number; win: Float32Array }
  | { op: 'resetSpotter' | 'resetSpeech' }
  | { op: 'probe'; id: number }
type Reply = { id: number; ok: true; value?: unknown } | { id: number; ok: false; error: string }

/** What connectWorkerEngine needs from a Worker (a real one, or a fake in tests). */
export interface WorkerLike {
  postMessage(m: Request): void
  onmessage: ((ev: MessageEvent) => void) | null
  onerror: ((ev: ErrorEvent) => void) | null
  terminate(): void
}

/**
 * The worker side: returns the handler for each incoming message. Messages run one at a time, in the
 * order they arrived, so a reset never lands in the middle of a model call.
 */
export function serveEngine(post: (r: Reply) => void, make: (base: string, helpers: number) => Promise<Engine>): (m: Request) => void {
  let engine: Promise<Engine> | undefined
  let chain: Promise<unknown> = Promise.resolve()
  return m => {
    chain = chain.then(async () => {
      const id = 'id' in m ? m.id : undefined
      try {
        let value: unknown
        if (m.op === 'init') {
          engine = make(m.base, m.helpers)
          await engine
        } else {
          if (!engine) throw new Error('wake engine: not initialised')
          const e = await engine
          if (m.op === 'score') value = await e.score(m.pcm)
          else if (m.op === 'speech') value = await e.speech(m.pcm)
          else if (m.op === 'embed') value = await e.embed(m.win)
          else if (m.op === 'resetSpotter') e.resetSpotter()
          else if (m.op === 'resetSpeech') e.resetSpeech()
          else value = await e.probe()
        }
        if (id !== undefined) post({ id, ok: true, value })
      } catch (err) {
        if (id !== undefined) post({ id, ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    })
  }
}

/** The page side: load the models in `worker` (which starts `helpers` of its own), and get an Engine whose calls go to it. */
export function connectWorkerEngine(worker: WorkerLike, base: string, loadTimeoutMs: number, helpers = 0): Promise<Engine> {
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>()
  let nextId = 0
  let dead: Error | undefined

  const die = (e: Error) => {
    dead ??= e
    for (const p of pending.values()) p.reject(dead)
    pending.clear()
  }
  worker.onerror = ev => die(new Error(ev.message || 'wake worker failed'))
  worker.onmessage = ev => {
    const r = ev.data as Reply
    const p = pending.get(r.id)
    if (!p) return
    pending.delete(r.id)
    if (r.ok) p.resolve(r.value)
    else p.reject(new Error(r.error))
  }

  const call = <T>(m: Request & { id: number }): Promise<T> => {
    if (dead) return Promise.reject(dead)
    return new Promise<T>((resolve, reject) => {
      pending.set(m.id, { resolve: resolve as (v: unknown) => void, reject })
      worker.postMessage(m)
    })
  }

  const engine: Engine = {
    score: pcm => call({ op: 'score', id: ++nextId, pcm }),
    speech: pcm => call({ op: 'speech', id: ++nextId, pcm }),
    embed: win => call({ op: 'embed', id: ++nextId, win }),
    resetSpotter: () => { if (!dead) worker.postMessage({ op: 'resetSpotter' }) },
    resetSpeech: () => { if (!dead) worker.postMessage({ op: 'resetSpeech' }) },
    probe: () => call({ op: 'probe', id: ++nextId }),
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`wake worker: loading timed out after ${loadTimeoutMs} ms`)), loadTimeoutMs)
  })
  return Promise.race([call({ op: 'init', id: ++nextId, base, helpers }), timeout])
    .then(() => engine, e => { die(e); worker.terminate(); throw e })
    .finally(() => clearTimeout(timer))
}
