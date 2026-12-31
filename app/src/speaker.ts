// Measures the speaker tag the Even app puts on each mic frame: the wearer ("self"), someone else
// ("other"), or "unknown". It only measures; muting is in mute.ts. The phone log shows how accurate the
// tags are (issue #18): how often "other" appears, when, for how long, and how loud those frames are.
// The phone mic and older Even apps always give "unknown".
//
// Pure state: no SDK, no DOM. Time comes from the amount of audio, not from a clock.

const BYTES_PER_MS = 32 // PCM16 LE, 16 kHz, mono
const SLOT_MS = 500 // one timeline character

class Loudness {
  private squares = 0
  private samples = 0

  add(pcm: Uint8Array): void {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
      this.squares += (view.getInt16(i, true) / 32768) ** 2
      this.samples++
    }
  }

  toString(): string {
    if (!this.samples) return 'none'
    return `${Math.round(10 * Math.log10(this.squares / this.samples + 1e-10))} dB` // silence is -100 dB
  }
}

export class SpeakerTags {
  private self = 0
  private other = 0
  private unknown = 0
  private ms = 0
  private stretch = 0 // ms of "other" in a row, up to now
  private longest = 0
  private slots: { ms: number; other: number }[] = []
  private selfLoudness = new Loudness()
  private otherLoudness = new Loudness()

  /** Measure one mic frame. */
  push(role: string | undefined, pcm: Uint8Array): void {
    const ms = pcm.byteLength / BYTES_PER_MS
    const slot = this.slots[Math.floor(this.ms / SLOT_MS)] ??= { ms: 0, other: 0 }
    slot.ms += ms
    this.ms += ms
    if (role === 'other') {
      this.other++
      slot.other += ms
      this.stretch += ms
      this.longest = Math.max(this.longest, this.stretch)
      this.otherLoudness.add(pcm)
      return
    }
    this.stretch = 0
    if (role === 'self') { this.self++; this.selfLoudness.add(pcm) } else this.unknown++
  }

  /** For the phone log, when the recording stops. */
  summary(): string {
    if (!(this.self + this.other + this.unknown)) return 'no audio'
    const counts = `self ${this.self}, other ${this.other}, unknown ${this.unknown}`
    if (!this.other) return counts
    // O: at least half of that half second was "other". o: some of it. -: none.
    const timeline = Array.from(this.slots, s => !s?.other ? '-' : s.other * 2 >= s.ms ? 'O' : 'o').join('')
    return [
      counts,
      `other per 0.5 s: ${timeline}`,
      `longest other ${Math.round(this.longest)} ms, loudness self ${this.selfLoudness}, other ${this.otherLoudness}`,
    ].join('\n')
  }
}
