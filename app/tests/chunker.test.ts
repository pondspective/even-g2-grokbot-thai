// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Chunker } from '../src/chunker.ts'

test('1280-sample chunks from uneven events', () => {
  const c = new Chunker(1280)
  assert.equal(c.push(new Uint8Array(2000)).length, 0) // 1000 samples: not enough yet
  const out = c.push(new Uint8Array(2000)) // 2000 samples so far
  assert.equal(out.length, 1)
  assert.equal(out[0].length, 1280)
  assert.equal(c.push(new Uint8Array(1120)).length, 1) // 720 left + 560 = 1280
})

test('odd byte split across events', () => {
  const c = new Chunker(2)
  // samples 1 and -2 as s16le: 01 00 FE FF, split 3 + 1 bytes
  assert.deepEqual(c.push(Uint8Array.of(1, 0, 0xfe)), [])
  assert.deepEqual([...c.push(Uint8Array.of(0xff))[0]], [1, -2])
})

test('several chunks from one big event, in order', () => {
  const c = new Chunker(2)
  const out = c.push(Uint8Array.of(1, 0, 2, 0, 3, 0, 4, 0, 5, 0))
  assert.deepEqual(out.map(x => [...x]), [[1, 2], [3, 4]])
  assert.deepEqual([...c.push(Uint8Array.of(6, 0))[0]], [5, 6])
})

test('clear drops the remainder', () => {
  const c = new Chunker(2)
  c.push(new Uint8Array(3))
  c.clear()
  assert.equal(c.push(new Uint8Array(1)).length, 0)
  assert.equal(c.push(new Uint8Array(3)).length, 1) // exactly 4 bytes since the clear
})
