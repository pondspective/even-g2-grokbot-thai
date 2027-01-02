// Run: npm test   (needs public/wake/silero_vad.onnx, fetched by `npm run wake:assets` before tests)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as ort from 'onnxruntime-web'
import { VAD_CHUNK, Vad } from '../src/vad.ts'
import { chunks, readWav } from './wav.ts'

test('silero: speech has frames over 0.5, the silence before it stays under 0.5', async () => {
  const vad = await Vad.load('public/wake/silero_vad.onnx', ort)
  const probs: number[] = []
  for (const c of chunks(readWav('tests/fixtures/other_speech.wav', 1000), VAD_CHUNK)) probs.push(await vad.prob(c))
  const lead = probs.slice(0, 25) // first ~800 ms is padding silence
  assert.ok(Math.max(...lead) < 0.5, `silence max ${Math.max(...lead)}`)
  assert.ok(probs.filter(p => p >= 0.5).length >= 20, `speech frames ${probs.filter(p => p >= 0.5).length}`)
})

test('reset clears the carried state', async () => {
  const vad = await Vad.load('public/wake/silero_vad.onnx', ort)
  const silence = new Int16Array(VAD_CHUNK)
  const fresh = await vad.prob(silence)
  for (const c of chunks(readWav('tests/fixtures/other_speech.wav'), VAD_CHUNK)) await vad.prob(c)
  vad.reset()
  assert.ok(Math.abs((await vad.prob(silence)) - fresh) < 1e-6)
})
