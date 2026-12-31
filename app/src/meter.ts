// Mic level bars for the status line while recording: "● REC 0:07 ▁▃▅▂▁".
//
// They answer "can the mic hear me?", which nothing else on the lens does when live text is off.
// - Five bars, newest on the right. Each is the loudness of 250 ms of sound.
// - Flat bars: the mic is on but hears nothing. No bars: no audio is reaching the app.
// - The glasses' font has ▁ to █, all the same width, so this is a quick text update, not an image.
//
// Pure state: no SDK, no DOM. Times are passed in so tests can control them.

export const BAR_MS = 250 // sound per bar, so at most 4 text updates a second over Bluetooth
const BAR_BYTES = BAR_MS * 16 * 2 // PCM16 LE, 16 kHz, mono
const BARS = 5
const GLYPHS = '▁▂▃▄▅▆▇█'
const STALE_MS = 1000 // no audio for this long: show no bars

// The loudness that maps to the lowest and the full bar. Guesses, not measured on a G2: compare with
// the "mic level" line in the phone log after a recording.
const QUIET_DB = -60
const LOUD_DB = -20

export class MicMeter {
  private levels: number[] = [] // newest last, in dB below full scale
  private squares = 0
  private bytes = 0
  private lastAudio = 0
  private quietest = Infinity
  private loudest = -Infinity

  /** Add one mic packet. Returns true when a new bar is ready to draw. */
  push(pcm: Uint8Array, now: number): boolean {
    this.lastAudio = now
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    let ready = false
    for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
      const sample = view.getInt16(i, true) / 32768
      this.squares += sample * sample
      this.bytes += 2
      if (this.bytes < BAR_BYTES) continue
      this.addBar(10 * Math.log10(this.squares / (BAR_BYTES / 2) + 1e-10)) // silence is -100 dB, not -Infinity
      this.squares = 0
      this.bytes = 0
      ready = true
    }
    return ready
  }

  /** Five bars, or '' when no audio is arriving. */
  bars(now: number): string {
    if (!this.levels.length || now - this.lastAudio > STALE_MS) return ''
    return this.levels.map(glyph).join('').padStart(BARS, GLYPHS[0])
  }

  /** For the phone log, to tune QUIET_DB and LOUD_DB on real glasses. */
  summary(): string {
    if (!this.levels.length) return 'no audio'
    return `quietest ${Math.round(this.quietest)} dB, loudest ${Math.round(this.loudest)} dB`
  }

  private addBar(db: number): void {
    this.levels = [...this.levels, db].slice(-BARS)
    this.quietest = Math.min(this.quietest, db)
    this.loudest = Math.max(this.loudest, db)
  }
}

function glyph(db: number): string {
  const share = (db - QUIET_DB) / (LOUD_DB - QUIET_DB)
  return GLYPHS[Math.max(0, Math.min(GLYPHS.length - 1, Math.round(share * (GLYPHS.length - 1))))]
}
