// Routes mic audio while the wake word is on. Not recording: audio with sound in it goes to the wake word
// spotter, 160 ms at a time (two 80 ms scores, whose embeddings run in parallel), and quiet audio is
// skipped (gate.ts). Recording that the wake word started: every 32 ms goes to voice activity, which
// decides when to send. Model calls run one at a time, in order. If the phone falls more than 3 s
// behind, the backlog is dropped rather than piling up. Time here is audio time (samples heard), not the phone's clock, so a
// slow phone working through a backlog still measures pauses and the wake-phrase tail correctly.
import { Chunker } from './chunker.ts'
import { Endpointer } from './endpoint.ts'
import { LoudnessGate } from './gate.ts'
import { VAD_CHUNK } from './vad.ts'
import { CHUNK, Trigger } from './wake.ts'

const MAX_BACKLOG_SAMPLES = 48_000 // 3 s at 16 kHz: room to work through the pre-roll the gate passes on
const SAMPLES_PER_MS = 16
const SPOT_BATCH = 2 // 80 ms chunks per spotter call
const SPOT_SAMPLES = CHUNK * SPOT_BATCH
const SPOT_MS = SPOT_SAMPLES / SAMPLES_PER_MS
// Loudness gate. A first guess, to tune on the glasses: takeStats() gives the loudest level heard.
export const GATE_RMS = 200
const GATE_PREROLL_MS = 1000
const GATE_HANGOVER_MS = 1500

export interface HandsFreeOptions {
  gateRms?: number // 0 scores all audio
}

export interface HandsFreeStats {
  scoredMs: number
  skippedMs: number // quiet, not scored
  maxRms: number
}

export interface HandsFreeDeps {
  score(chunk: Int16Array): Promise<number[]> // FeaturePipeline.pushMany: one score per 80 ms
  speech(chunk: Int16Array): Promise<number> // Vad.prob
  resetSpotter(): void // FeaturePipeline.reset
  resetSpeech(): void // Vad.reset
  onWake(): void
  onEnd(send: boolean): void
  onError(e: unknown): void // a model failed: hands-free stops for this session
}

interface Item { pcm: Uint8Array; recording: boolean }

export class HandsFree {
  private readonly deps: HandsFreeDeps
  private readonly spotChunks = new Chunker(SPOT_SAMPLES)
  private readonly gate: LoudnessGate
  private spotterDirty = false // scored since its last reset
  private stats: HandsFreeStats = { scoredMs: 0, skippedMs: 0, maxRms: 0 }
  private readonly vadChunks = new Chunker(VAD_CHUNK)
  private readonly trigger = new Trigger()
  private endpointer: Endpointer | undefined
  private queue: Item[] = []
  private queued = 0 // samples waiting in the queue
  private resetPending = false
  private running: Promise<void> | undefined
  private dead = false
  private audioMs = 0 // audio processed or dropped so far

  constructor(deps: HandsFreeDeps, opts: HandsFreeOptions = {}) {
    this.deps = deps
    this.gate = new LoudnessGate({
      threshold: opts.gateRms ?? GATE_RMS,
      prerollChunks: Math.round(GATE_PREROLL_MS / SPOT_MS),
      hangoverChunks: Math.round(GATE_HANGOVER_MS / SPOT_MS),
    })
  }

  /** Counters since the last call, for the log. */
  takeStats(): HandsFreeStats {
    const s = { ...this.stats, maxRms: this.gate.takeMaxRms() }
    this.stats = { scoredMs: 0, skippedMs: 0, maxRms: 0 }
    return s
  }

  /** Hand over one audio event. Never waits. */
  audio(pcm: Uint8Array, recording: boolean): void {
    if (this.dead) return
    const samples = pcm.length >> 1
    if (this.queued + samples > MAX_BACKLOG_SAMPLES) {
      this.audioMs += this.queued / SAMPLES_PER_MS // dropped, but it still happened
      this.queue = []
      this.queued = 0
      this.spotChunks.clear()
      this.vadChunks.clear()
      this.resetPending = true // done between model calls, never in the middle of one
    }
    this.queue.push({ pcm, recording })
    this.queued += samples
    this.running ??= this.loop().finally(() => { this.running = undefined })
  }

  recordingStarted(byWake: boolean): void {
    this.spotChunks.clear()
    this.gate.reset() // its pre-roll is from before the recording
    if (!byWake) return
    this.endpointer = new Endpointer(this.audioMs)
    this.vadChunks.clear()
    this.deps.resetSpeech()
  }

  recordingEnded(): void {
    this.endpointer = undefined
    this.vadChunks.clear()
  }

  /** Resolves once everything handed over so far has been processed. */
  async idle(): Promise<void> {
    while (this.running) await this.running
  }

  private async loop(): Promise<void> {
    while (this.queue.length && !this.dead) {
      const item = this.queue.shift()!
      this.queued -= item.pcm.length >> 1
      try {
        await this.process(item)
      } catch (e) {
        this.dead = true
        this.queue = []
        this.queued = 0
        this.deps.onError(e)
      }
    }
  }

  private async process(item: Item): Promise<void> {
    if (this.resetPending) { this.resetPending = false; this.resetSpotter(); this.gate.reset() }
    const start = this.audioMs
    this.audioMs += (item.pcm.length >> 1) / SAMPLES_PER_MS
    // No spotting during any recording, including audio queued before a wake recording began.
    if (!item.recording && !this.endpointer) await this.spot(item.pcm, start)
    if (!this.endpointer) return
    let frameEnd = start
    for (const c of this.vadChunks.push(item.pcm)) {
      frameEnd += VAD_CHUNK / SAMPLES_PER_MS
      const prob = await this.deps.speech(c)
      const d = this.endpointer?.push(prob, Math.min(frameEnd, this.audioMs))
      if (!d) continue
      this.recordingEnded()
      this.deps.onEnd(d === 'send')
      break
    }
  }

  private async spot(pcm: Uint8Array, start: number): Promise<void> {
    for (const big of this.spotChunks.push(pcm)) {
      const g = this.gate.push(big)
      if (g.resume && this.spotterDirty) this.resetSpotter() // what follows doesn't continue the last sound
      if (!g.chunks.length) { this.stats.skippedMs += SPOT_MS; continue }
      for (const c of g.chunks) {
        const scores = await this.deps.score(c)
        this.spotterDirty = true
        this.stats.scoredMs += SPOT_MS
        if (scores.some(s => this.trigger.check(s, start))) {
          this.spotChunks.clear()
          this.gate.reset()
          this.resetSpotter()
          this.deps.onWake()
          return
        }
      }
    }
  }

  private resetSpotter(): void {
    this.spotterDirty = false
    this.deps.resetSpotter()
  }
}
