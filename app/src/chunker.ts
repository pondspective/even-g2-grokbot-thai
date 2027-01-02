// Cuts the mic's PCM stream (16 kHz, s16le, mono, in events of any size) into whole chunks of a fixed
// number of samples, which is what the wake word model (1280) and the voice activity model (512) take.

export class Chunker {
  private readonly size: number
  private buf: Int16Array
  private filled = 0
  private oddByte = -1 // first byte of a sample split across two events

  constructor(size: number) {
    this.size = size
    this.buf = new Int16Array(size)
  }

  push(bytes: Uint8Array): Int16Array[] {
    const out: Int16Array[] = []
    let i = 0
    if (this.oddByte >= 0 && bytes.length > 0) {
      this.add(((bytes[0] << 8) | this.oddByte) << 16 >> 16, out)
      this.oddByte = -1
      i = 1
    }
    for (; i + 1 < bytes.length; i += 2) this.add(((bytes[i + 1] << 8) | bytes[i]) << 16 >> 16, out)
    if (i < bytes.length) this.oddByte = bytes[i]
    return out
  }

  clear(): void {
    this.filled = 0
    this.oddByte = -1
  }

  private add(sample: number, out: Int16Array[]): void {
    this.buf[this.filled++] = sample
    if (this.filled === this.size) {
      out.push(this.buf)
      this.buf = new Int16Array(this.size)
      this.filled = 0
    }
  }
}
