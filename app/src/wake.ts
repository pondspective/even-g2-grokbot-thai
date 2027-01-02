// On-device wake word spotter: openWakeWord's three ONNX models (mel spectrogram → speech embedding →
// "hey jarvis" classifier), run with onnxruntime-web. Nothing leaves the phone.
// Pipeline values follow openWakeWord v0.5.1 (openwakeword/utils.py and model.py).
// To switch to a custom "Hey Grok" model: put its .onnx in scripts/wake-assets.mjs and change these two.
export const WAKE_LABEL = 'Hey Jarvis'
export const WAKE_MODEL_FILE = 'hey_jarvis_v0.1.onnx'

export const WAKE_THRESHOLD = 0.5
export const WAKE_COOLDOWN_MS = 2000
export const CHUNK = 1280 // samples per step (80 ms at 16 kHz)

const CONTEXT = 480 // samples of the previous chunk the mel model sees again (160 * 3)
const MEL_BINS = 32
const MEL_WINDOW = 76 // mel frames per embedding
const MEL_STEP = 8
const MEL_MAX = 970
const EMBED_DIM = 96
const FEATURES_MAX = 120
const SILENT_SCORES = 5 // openWakeWord reports 0 until it has made 5 predictions

type Ort = typeof import('onnxruntime-web')

export interface WakeModels {
  /** int16 values as float32 (not scaled) → mel frames, flat [frames * 32], already transformed. */
  mel(x: Float32Array): Promise<Float32Array>
  /** 76 mel frames, flat [76 * 32] → 96-value embedding. */
  embed(win: Float32Array): Promise<Float32Array>
  /** wakeFrames embeddings, flat [wakeFrames * 96] → score 0..1. */
  wake(feats: Float32Array): Promise<number>
  wakeFrames: number
  /** Several embeddings at once, e.g. spread over Web Workers. Without it, embed runs one at a time. */
  embedMany?(wins: Float32Array[]): Promise<Float32Array[]>
}

/** Streaming features and score, one 1280-sample chunk at a time. Calls must not overlap. */
export class FeaturePipeline {
  private readonly m: WakeModels
  private raw = new Float32Array(CONTEXT)
  private mel: Float32Array[] = []
  private features: Float32Array[] = []
  private seed: Float32Array[] | undefined
  private scores = 0

  constructor(m: WakeModels) {
    this.m = m
    this.resetMel()
  }

  async push(chunk: Int16Array): Promise<number> {
    return (await this.pushMany([chunk]))[0]
  }

  /**
   * Several chunks in a row, scored as push would score them one by one. Their embeddings are
   * independent of each other, so they go to embedMany together: on a slow phone that is the step
   * that has to run in parallel to keep up with the audio.
   */
  async pushMany(chunks: Int16Array[]): Promise<number[]> {
    if (!this.seed) await this.seedFeatures()
    const wins: Float32Array[] = []
    for (const chunk of chunks) {
      const x = new Float32Array(CONTEXT + chunk.length)
      x.set(this.raw)
      x.set(Float32Array.from(chunk), CONTEXT)
      this.raw = x.slice(x.length - CONTEXT)

      const frames = await this.m.mel(x)
      for (let i = 0; i + MEL_BINS <= frames.length; i += MEL_BINS) this.mel.push(frames.slice(i, i + MEL_BINS))
      if (this.mel.length > MEL_MAX) this.mel.splice(0, this.mel.length - MEL_MAX)
      wins.push(flat(this.mel.slice(-MEL_WINDOW)))
    }

    const scores: number[] = []
    for (const e of await this.embedAll(wins)) {
      this.features.push(e)
      if (this.features.length > FEATURES_MAX) this.features.splice(0, this.features.length - FEATURES_MAX)
      if (this.scores < SILENT_SCORES) { this.scores++; scores.push(0); continue }
      const n = this.m.wakeFrames
      const feats = new Float32Array(n * EMBED_DIM) // zero-padded on the left if there are fewer
      const last = this.features.slice(-n)
      feats.set(flat(last), (n - last.length) * EMBED_DIM)
      scores.push(await this.m.wake(feats))
    }
    return scores
  }

  private async embedAll(wins: Float32Array[]): Promise<Float32Array[]> {
    if (this.m.embedMany && wins.length > 1) return this.m.embedMany(wins)
    const out: Float32Array[] = []
    for (const w of wins) out.push(await this.m.embed(w))
    return out
  }

  /** Back to the state right after start-up, so one phrase can't fire twice. */
  reset(): void {
    this.raw = new Float32Array(CONTEXT)
    this.resetMel()
    this.features = this.seed ? [...this.seed] : []
    this.scores = 0
  }

  private resetMel(): void {
    this.mel = Array.from({ length: MEL_WINDOW }, () => new Float32Array(MEL_BINS).fill(1))
  }

  /** As openWakeWord does: 4 s of quiet random noise fills the embedding history before real audio. */
  private async seedFeatures(): Promise<void> {
    const noise = new Float32Array(16000 * 4)
    for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(Math.random() * 2000) - 1000
    const frames = await this.m.mel(noise)
    const n = Math.floor(frames.length / MEL_BINS)
    const wins: Float32Array[] = []
    for (let i = 0; i + MEL_WINDOW <= n; i += MEL_STEP) wins.push(frames.slice(i * MEL_BINS, (i + MEL_WINDOW) * MEL_BINS))
    const seed = await this.embedAll(wins)
    this.seed = seed.slice(-FEATURES_MAX)
    this.features = [...this.seed, ...this.features]
  }
}

/** Fires once the score reaches the threshold, then not again for the cooldown. */
export class Trigger {
  private readonly threshold: number
  private readonly cooldownMs: number
  private last = -Infinity

  constructor(threshold = WAKE_THRESHOLD, cooldownMs = WAKE_COOLDOWN_MS) {
    this.threshold = threshold
    this.cooldownMs = cooldownMs
  }

  check(score: number, now: number): boolean {
    if (score < this.threshold || now - this.last < this.cooldownMs) return false
    this.last = now
    return true
  }
}

/** One CPU thread: the WebView has no cross-origin isolation. Vite bundles the WASM file itself. */
export function configureOrt(ort: Ort): void {
  ort.env.wasm.numThreads = 1
}

function flat(rows: Float32Array[]): Float32Array {
  const out = new Float32Array(rows.reduce((n, r) => n + r.length, 0))
  let at = 0
  for (const r of rows) { out.set(r, at); at += r.length }
  return out
}

/** Load the three models from `base` (a folder URL in the app, a path in Node tests). */
export async function loadWakeModels(base: string, ort: Ort): Promise<WakeModels> {
  configureOrt(ort)
  const [mel, embed, wake] = await Promise.all(
    ['melspectrogram.onnx', 'embedding_model.onnx', WAKE_MODEL_FILE].map(f => ort.InferenceSession.create(base + f)))
  const run = async (s: typeof mel, data: Float32Array, dims: number[]) => {
    const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', data, dims) })
    return out[s.outputNames[0]].data as Float32Array
  }
  const meta = (wake as unknown as { inputMetadata?: Array<{ shape?: unknown[] }> }).inputMetadata
  const frames = Number(meta?.[0]?.shape?.[1])
  const wakeFrames = Number.isInteger(frames) && frames > 0 ? frames : 16
  return {
    wakeFrames,
    async mel(x) {
      const y = await run(mel, x, [1, x.length])
      return y.map(v => v / 10 + 2)
    },
    embed: win => run(embed, win, [1, MEL_WINDOW, MEL_BINS, 1]),
    async wake(feats) { return (await run(wake, feats, [1, wakeFrames, EMBED_DIM]))[0] },
  }
}
