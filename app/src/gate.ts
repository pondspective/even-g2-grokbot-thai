// Skips the wake word models while the mic hears nothing much. They cost the phone more than the audio
// they check, so they only run on sound. The last stretch of quiet before a sound is held back and
// passed on with it, so the start of "Hey Jarvis" is not lost, and the gate stays open through short
// pauses (the hangover) so it doesn't close between "Hey" and "Jarvis".

export interface GateOptions {
  threshold: number // RMS of int16 samples at or above which a chunk counts as sound; 0 passes everything
  prerollChunks: number // chunks of quiet passed on ahead of a sound
  hangoverChunks: number // quiet chunks still passed on after the last sound
}

export interface GateResult {
  resume: boolean // the gate just opened: what follows does not continue the audio passed on before
  chunks: Int16Array[] // to score now, in order
}

export function rms(c: Int16Array): number {
  if (c.length === 0) return 0
  let sum = 0
  for (let i = 0; i < c.length; i++) sum += c[i] * c[i]
  return Math.sqrt(sum / c.length)
}

export class LoudnessGate {
  private readonly o: GateOptions
  private open = false
  private quietRun = 0
  private preroll: Int16Array[] = []
  private maxRms = 0

  constructor(o: GateOptions) {
    this.o = o
  }

  push(c: Int16Array): GateResult {
    const level = rms(c)
    this.maxRms = Math.max(this.maxRms, level)
    const sound = level >= this.o.threshold
    if (!this.open) {
      if (!sound) {
        this.preroll.push(c)
        if (this.preroll.length > this.o.prerollChunks) this.preroll.shift()
        return { resume: false, chunks: [] }
      }
      this.open = true
      this.quietRun = 0
      const chunks = [...this.preroll, c]
      this.preroll = []
      return { resume: true, chunks }
    }
    this.quietRun = sound ? 0 : this.quietRun + 1
    if (this.quietRun > this.o.hangoverChunks) {
      this.open = false
      this.preroll = [c]
      return { resume: false, chunks: [] }
    }
    return { resume: false, chunks: [c] }
  }

  reset(): void {
    this.open = false
    this.quietRun = 0
    this.preroll = []
  }

  /** The loudest chunk since the last call (for the log, to tune the threshold). */
  takeMaxRms(): number {
    const m = this.maxRms
    this.maxRms = 0
    return m
  }
}
