// Voice activity: Silero VAD v5 (MIT) through onnxruntime-web. One probability per 512 samples (32 ms).
// v5 needs the last 64 samples of the previous frame prepended, and carries a [2, 1, 128] state.
import { configureOrt } from './wake.ts'

export const VAD_CHUNK = 512
const CONTEXT = 64
const SAMPLE_RATE = 16000

type Ort = typeof import('onnxruntime-web')
type Session = Awaited<ReturnType<Ort['InferenceSession']['create']>>

export class Vad {
  private readonly ort: Ort
  private readonly session: Session
  private state = new Float32Array(2 * 128)
  private context = new Float32Array(CONTEXT)

  private constructor(ort: Ort, session: Session) {
    this.ort = ort
    this.session = session
  }

  static async load(url: string, ort: Ort): Promise<Vad> {
    configureOrt(ort)
    return new Vad(ort, await ort.InferenceSession.create(url))
  }

  /** Speech probability 0..1 for one 512-sample frame. Calls must not overlap. */
  async prob(chunk: Int16Array): Promise<number> {
    const x = new Float32Array(CONTEXT + chunk.length)
    x.set(this.context)
    for (let i = 0; i < chunk.length; i++) x[CONTEXT + i] = chunk[i] / 32768
    this.context = x.slice(x.length - CONTEXT)
    const T = this.ort.Tensor
    const out = await this.session.run({
      input: new T('float32', x, [1, x.length]),
      state: new T('float32', this.state, [2, 1, 128]),
      sr: new T('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []),
    })
    const [probName, stateName] = this.session.outputNames
    this.state = Float32Array.from(out[stateName].data as Float32Array)
    return (out[probName].data as Float32Array)[0]
  }

  reset(): void {
    this.state = new Float32Array(2 * 128)
    this.context = new Float32Array(CONTEXT)
  }
}
