// "Only my voice": replaces mic frames the Even app tags as someone else with silence (issue #18).
// The fallback when there is no voice sample or the relay cannot match voices (issue #23, relay/relay/voice.py).
//
// - Silence, not a gap, so timing stays right for speech-to-text and for the saved clip.
// - "other" must hold for HOLD_MS before muting starts, because the tag also slips to "other" for
//   short moments while the wearer talks. The price: that much of the other person gets through.
// - Anything else ("self", "unknown", no tag) is heard at once and starts the hold again.
//
// Pure state: no SDK, no DOM. Time comes from the amount of audio, not from a clock.

const BYTES_PER_MS = 32 // PCM16 LE, 16 kHz, mono

// A starting point to tune. On a G2 (2026-12-30, one recording each) the wearer's own voice was
// tagged "other" for up to 800 ms in a row, another person for up to 4500 ms.
export const HOLD_MS = 500

export class OthersMute {
  private heldMs = 0 // "other" in a row, up to now
  mutedMs = 0

  /** The frame to send: the same one, or silence of the same length. Never changes the original. */
  filter(role: string | undefined, pcm: Uint8Array): Uint8Array {
    if (role !== 'other') { this.heldMs = 0; return pcm }
    const mute = this.heldMs >= HOLD_MS
    const ms = pcm.byteLength / BYTES_PER_MS
    this.heldMs += ms
    if (!mute) return pcm
    this.mutedMs += ms
    return new Uint8Array(pcm.byteLength)
  }
}
