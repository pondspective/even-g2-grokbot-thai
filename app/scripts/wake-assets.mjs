// Puts the wake word models, the voice activity model and the ONNX runtime's WASM files into
// public/wake/, so Vite serves them in dev and copies them into dist/ (and the .ehpk) on build.
// Runs before dev, build and test. Files already present with the right size are not fetched again.
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'public', 'wake')
const OWW = 'https://github.com/dscripka/openWakeWord/releases/download/v0.5.1'

const MODELS = [
  // openWakeWord v0.5.1 (code Apache-2.0, pre-trained models CC BY-NC-SA 4.0)
  { name: 'melspectrogram.onnx', url: `${OWW}/melspectrogram.onnx`, bytes: 1_087_958 },
  { name: 'embedding_model.onnx', url: `${OWW}/embedding_model.onnx`, bytes: 1_326_578 },
  { name: 'hey_jarvis_v0.1.onnx', url: `${OWW}/hey_jarvis_v0.1.onnx`, bytes: 1_271_370 },
  // Silero VAD v5 (MIT)
  {
    name: 'silero_vad.onnx',
    url: 'https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx',
    bytes: 2_204_103,
  },
]

// The plain (non-JSEP) WASM build: CPU only, which is all the WebView needs.
const ORT_FILES = ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs']

async function size(path) {
  try { return (await stat(path)).size } catch { return -1 }
}

async function fetchModel({ name, url, bytes }) {
  const dest = join(out, name)
  if ((await size(dest)) === bytes) return
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status} from ${url}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length !== bytes) throw new Error(`${name}: got ${buf.length} bytes, expected ${bytes}`)
  await writeFile(dest, buf)
  console.log(`wake-assets: fetched ${name} (${bytes} B)`)
}

async function copyOrt() {
  const src = join(root, 'node_modules', 'onnxruntime-web', 'dist')
  await mkdir(join(out, 'ort'), { recursive: true })
  for (const f of ORT_FILES) {
    const from = join(src, f)
    const to = join(out, 'ort', f)
    if ((await size(to)) === (await size(from))) continue
    await copyFile(from, to)
    console.log(`wake-assets: copied ${f}`)
  }
}

await mkdir(out, { recursive: true })
await Promise.all(MODELS.map(fetchModel))
await copyOrt()
