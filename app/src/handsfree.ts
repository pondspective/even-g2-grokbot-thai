// Routes mic audio while the wake word is on. Not recording: every 80 ms goes to the wake word spotter.
// Recording that the wake word started: every 32 ms goes to voice activity, which decides when to send.
// Model calls run one at a time, in order. If the phone falls more than 1 s behind, the backlog is
// dropped rather than piling up. Time here is audio time (samples heard), not the phone's clock, so a
// slow phone working through a backlog still measures pauses and the wake-phrase tail correctly.
import { Chunker } from './chunker.ts'
import { Endpointer } from './endpoint.ts'
import { VAD_CHUNK } from './vad.ts'
import { CHUNK, Trigger } from './wake.ts'

const MAX_BACKLOG_SAMPLES = 16_000 // 1 s at 16 kHz
const SAMPLES_PER_MS = 16

export interface HandsFreeDeps {
  score(chunk: Int16Array): Promise<number> // FeaturePipeline.push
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
  private readonly spotChunks = new Chunker(CHUNK)
  private readonly vadChunks = new Chunker(VAD_CHUNK)
  private readonly trigger = new Trigger()
  private endpointer: Endpointer | undefined
  private queue: Item[] = []
  private queued = 0 // samples waiting in the queue
  private resetPending = false
  private running: Promise<void> | undefined
  private dead = false
  private audioMs = 0 // audio processed or dropped so far

  constructor(deps: HandsFreeDeps) {
    this.deps = deps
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
    if (this.resetPending) { this.resetPending = false; this.deps.resetSpotter() }
    const start = this.audioMs
    this.audioMs += (item.pcm.length >> 1) / SAMPLES_PER_MS
    // No spotting during any recording, including audio queued before a wake recording began.
    if (!item.recording && !this.endpointer) {
      for (const c of this.spotChunks.push(item.pcm)) {
        const score = await this.deps.score(c)
        if (this.trigger.check(score, start)) {
          this.spotChunks.clear()
          this.deps.resetSpotter()
          this.deps.onWake()
          break
        }
      }
    }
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
}
