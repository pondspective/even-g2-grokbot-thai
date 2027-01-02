// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LoudnessGate, rms } from '../src/gate.ts'

const quiet = (tag = 0) => new Int16Array(4).fill(tag) // rms = tag, below the threshold of 100 when small
const loud = () => new Int16Array(4).fill(1000)
const gate = () => new LoudnessGate({ threshold: 100, prerollChunks: 3, hangoverChunks: 2 })

test('rms of a chunk', () => {
  assert.equal(rms(new Int16Array([3, -3, 3, -3])), 3)
  assert.equal(rms(new Int16Array(0)), 0)
})

test('quiet audio is held back, not passed on', () => {
  const g = gate()
  for (let i = 0; i < 10; i++) assert.deepEqual(g.push(quiet()), { resume: false, chunks: [] })
})

test('sound resumes with the last chunks of quiet before it, oldest first', () => {
  const g = gate()
  for (let i = 1; i <= 5; i++) g.push(quiet(i))
  const l = loud()
  const r = g.push(l)
  assert.equal(r.resume, true)
  assert.deepEqual(r.chunks.map(c => c[0]), [3, 4, 5, 1000])
  assert.equal(r.chunks[3], l)
})

test('once open, every chunk passes, through quiet up to the hangover', () => {
  const g = gate()
  g.push(loud())
  assert.deepEqual(g.push(quiet(1)), { resume: false, chunks: [quiet(1)] })
  assert.deepEqual(g.push(quiet(2)), { resume: false, chunks: [quiet(2)] })
  assert.deepEqual(g.push(quiet(3)), { resume: false, chunks: [] }) // past the 2-chunk hangover: closed
  const r = g.push(loud()) // the closing chunk is kept for the next pre-roll
  assert.deepEqual(r.chunks.map(c => c[0]), [3, 1000])
  assert.equal(r.resume, true)
})

test('loud audio keeps the hangover from running out', () => {
  const g = gate()
  g.push(loud())
  for (let i = 0; i < 6; i++) {
    assert.equal(g.push(quiet(1)).chunks.length, 1)
    assert.equal(g.push(loud()).chunks.length, 1)
  }
})

test('reset closes it and forgets the pre-roll', () => {
  const g = gate()
  g.push(quiet(1))
  g.push(loud())
  g.reset()
  g.push(quiet(7))
  assert.deepEqual(g.push(loud()).chunks.map(c => c[0]), [7, 1000])
})

test('threshold 0 passes everything', () => {
  const g = new LoudnessGate({ threshold: 0, prerollChunks: 3, hangoverChunks: 2 })
  for (let i = 0; i < 5; i++) assert.equal(g.push(quiet()).chunks.length, 1)
})

test('loudest rms seen, until read', () => {
  const g = gate()
  g.push(quiet(5))
  g.push(quiet(50))
  g.push(quiet(20))
  assert.equal(g.takeMaxRms(), 50)
  assert.equal(g.takeMaxRms(), 0)
})
