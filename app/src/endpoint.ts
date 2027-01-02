// When to end a recording that the wake word started: from a speech probability per 32 ms frame
// (Silero VAD) to "send", "cancel" or nothing yet. Tap and press-and-hold recordings never use this.
// Tune on hardware.
export const NO_SPEECH_MS = 6000 // nothing said this long after the wake word: cancel
export const SILENCE_MS = 1500 // quiet this long after speech: send
export const MAX_MS = 30_000 // a recording this long: send
export const WAKE_TAIL_MS = 300 // the end of "Jarvis" itself is not the start of the request
export const SPEECH_PROB = 0.5
export const SPEECH_START_FRAMES = 3 // ~100 ms of speech in a row, so a click or knock doesn't count

export type EndDecision = 'send' | 'cancel' | undefined

export class Endpointer {
  private readonly startedAt: number
  private run = 0
  private spoke = false
  private lastSpeechAt = 0
  private done = false

  constructor(startedAt: number) {
    this.startedAt = startedAt
  }

  push(prob: number, now: number): EndDecision {
    if (this.done) return undefined
    const elapsed = now - this.startedAt
    if (elapsed >= WAKE_TAIL_MS) {
      const speech = prob >= SPEECH_PROB
      this.run = speech ? this.run + 1 : 0
      if (this.run >= SPEECH_START_FRAMES) this.spoke = true
      if (speech && this.spoke) this.lastSpeechAt = now
    }
    let d: EndDecision
    if (elapsed >= MAX_MS) d = 'send'
    else if (!this.spoke && elapsed >= NO_SPEECH_MS) d = 'cancel'
    else if (this.spoke && now - this.lastSpeechAt >= SILENCE_MS) d = 'send'
    if (d) this.done = true
    return d
  }
}
