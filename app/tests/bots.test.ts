import { test } from 'node:test'
import assert from 'node:assert/strict'
import { botName, botOptions, effectiveBot, startMessage } from '../src/bots.ts'

const BOTS = { grokchat: true, claude: true, grokbot: false, xai: true }

test('the picked bot is used when the relay has it, else the relay default', () => {
  assert.equal(effectiveBot('claude', BOTS, 'grokchat'), 'claude')
  assert.equal(effectiveBot('grokchat', BOTS, 'claude'), 'grokchat')
  assert.equal(effectiveBot('', BOTS, 'grokchat'), 'grokchat')
  assert.equal(effectiveBot('grokbot', BOTS, 'grokchat'), 'grokchat') // not set up on the relay
})

test('an older relay that does not list bots ignores the pick, so the default is shown', () => {
  assert.equal(effectiveBot('claude', undefined, 'grokchat'), 'grokchat')
})

test('options: the default names the relay bot, and bots the relay lacks are disabled', () => {
  const opts = botOptions(BOTS, 'grokchat')
  assert.deepEqual(opts.map(o => o.value), ['', 'grokchat', 'claude', 'grokbot', 'xai'])
  assert.equal(opts[0].label, 'Relay default (Grok Bot chat)')
  assert.equal(opts.find(o => o.value === 'grokbot')?.disabled, true)
  assert.match(opts.find(o => o.value === 'grokbot')?.label ?? '', /not set up/)
  assert.equal(opts.find(o => o.value === 'claude')?.disabled, false)
})

test('options before the relay says which bots it has: all enabled, plain labels', () => {
  const opts = botOptions(undefined, undefined)
  assert.equal(opts[0].label, 'Relay default')
  assert.ok(opts.every(o => !o.disabled))
})

test('the start message carries the engine and bot picks only when set', () => {
  assert.deepEqual(startMessage('', ''), { type: 'start' })
  assert.deepEqual(startMessage('mai', ''), { type: 'start', final_stt: 'mai' })
  assert.deepEqual(startMessage('', 'claude'), { type: 'start', bot: 'claude' })
  assert.deepEqual(startMessage('gpt', 'grokchat'), { type: 'start', final_stt: 'gpt', bot: 'grokchat' })
})

test('bot names', () => {
  assert.equal(botName('claude'), 'Claude')
  assert.equal(botName('xai'), 'Plain Grok')
  assert.equal(botName('other'), 'other')
  assert.equal(botName(undefined), '?')
})
