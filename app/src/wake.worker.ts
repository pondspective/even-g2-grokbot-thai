/// <reference lib="webworker" />
// Runs the wake word and voice-activity models off the page's main thread (see engine.ts).
import * as ort from 'onnxruntime-web/wasm'
import { type WorkerLike, createEngine, serveEngine, startHelpers } from './engine.ts'

const HELPER_LOAD_MS = 20_000

const scope = self as unknown as DedicatedWorkerGlobalScope
// A helper is this same script, started by the main worker with helpers = 0 (so it starts none itself).
const spawn = () => new Worker(scope.location.href, { type: 'module' }) as unknown as WorkerLike
const handle = serveEngine(r => scope.postMessage(r), async (base, n) => {
  const helpers = n > 0 && typeof Worker === 'function'
    ? await startHelpers(n, spawn, base, HELPER_LOAD_MS)
    : { engines: [], ...(n > 0 ? { error: 'no Worker inside a worker' } : {}) }
  return createEngine(base, ort, helpers)
})
scope.onmessage = ev => handle(ev.data)
