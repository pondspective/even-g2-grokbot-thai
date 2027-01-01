import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  VOICE_MIN, asConfirm, asFinal, asLive, asOnlyMe, asVoiceMin, asVoiceprint, matchesVoice, startMessage,
} from '../src/settings.ts'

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

const me = { stt: '', live: '', onlyMe: true, voiceprint: 'AACAPw==', voiceMin: 0.3 } as const

test('the voice sample is sent only when "Only my voice" is on and the relay can match voices', () => {
  assert.deepEqual(startMessage(me, true), { type: 'start', voiceprint: 'AACAPw==', voice_min: 0.3 })
  assert.deepEqual(startMessage(me, false), { type: 'start' })
  assert.deepEqual(startMessage({ ...me, onlyMe: false }, true), { type: 'start' })
  assert.deepEqual(startMessage({ ...me, voiceprint: '' }, true), { type: 'start' })
})

test('without a sample or a relay that can match, "Only my voice" keeps using the speaker tags', () => {
  assert.equal(matchesVoice(me, true), true)
  assert.equal(matchesVoice(me, false), false)
  assert.equal(matchesVoice({ ...me, voiceprint: '' }, true), false)
})

test('a stored strictness out of range or not a number falls back to the default', () => {
  assert.equal(asVoiceMin(0.4), 0.4)
  for (const v of [undefined, null, '0.4', 0, 1, NaN]) assert.equal(asVoiceMin(v), VOICE_MIN)
})

test('a stored voice sample that is not text counts as none', () => {
  assert.equal(asVoiceprint('AACAPw=='), 'AACAPw==')
  for (const v of [undefined, null, 3, {}]) assert.equal(asVoiceprint(v), '')
})

test('the "swipe to stop" window is off unless it was saved as on', () => {
  assert.equal(asConfirm(true), true)
  for (const v of [undefined, null, false, 'true', 1]) assert.equal(asConfirm(v), false)
})

test('the window is asked for only when it is on and the relay can hold a question', () => {
  const on = { stt: '', live: '', confirm: true } as const
  assert.deepEqual(startMessage(on, false, { utt: 4, relayHolds: true }), { type: 'start', confirm: true, utt: 4 })
  assert.deepEqual(startMessage(on, false, { utt: 4, relayHolds: false }), { type: 'start' })
  assert.deepEqual(startMessage({ ...on, confirm: false }, false, { utt: 4, relayHolds: true }), { type: 'start' })
})
