import assert from 'node:assert/strict'
import { test } from 'node:test'
import { asFinal, asLive, asOnlyMe, startMessage } from '../src/settings.ts'

test('start message omits engines left on the relay default', () => {
  assert.deepEqual(startMessage({ stt: '', live: '' }), { type: 'start' })
})

test('start message sends the chosen streaming model and final pass', () => {
  assert.deepEqual(startMessage({ stt: 'mai', live: 'grok' }), {
    type: 'start', final_stt: 'mai', live_stt: 'grok',
  })
  assert.deepEqual(startMessage({ stt: '', live: 'mai' }), { type: 'start', live_stt: 'mai' })
})

test('off turns streaming off and still lets the final pass be chosen', () => {
  assert.deepEqual(startMessage({ stt: '', live: 'off' }), { type: 'start', live_stt: 'off' })
  assert.deepEqual(startMessage({ stt: 'paxa', live: 'off' }), {
    type: 'start', final_stt: 'paxa', live_stt: 'off',
  })
})

test('unknown stored values fall back to the relay default instead of being sent', () => {
  assert.equal(asLive('nope'), '')
  assert.equal(asLive('OFF'), '')
  assert.equal(asLive('off'), 'off')
  assert.equal(asFinal('gpt'), 'gpt')
  assert.equal(asFinal(1), '')
  assert.deepEqual(startMessage({ stt: 'nope' as 'mai', live: 'stream' as 'off' }), { type: 'start' })
})

test('only my voice is off unless it was saved as on', () => {
  assert.equal(asOnlyMe(true), true)
  for (const v of [undefined, null, false, 'true', 1]) assert.equal(asOnlyMe(v), false)
})
