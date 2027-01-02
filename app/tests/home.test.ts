import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { HOME_START, hintText, notices, statusText, type HomeState } from '../src/home.ts'

const on = (s: Partial<HomeState> = {}): HomeState => ({ ...HOME_START, link: 'on', relayMatches: true, wakeLabel: 'Hey Jarvis', ...s })
const opens = (s: HomeState) => notices(s).map(n => n.opens)

test('all well: connected, and nothing to report', () => {
  assert.equal(statusText(on()), 'Connected')
  assert.deepEqual(notices(on()), [])
})

test('the first connection attempt is not reported as a problem, a lost link is', () => {
  assert.equal(statusText(HOME_START), 'Connecting…')
  assert.deepEqual(notices(HOME_START), [])
  assert.equal(statusText(on({ link: 'off' })), 'Not connected')
  assert.deepEqual(opens(on({ link: 'off', relayMatches: undefined })), ['set-connection'])
})

test('without a relay it asks for one, and does not also say the link is down', () => {
  const s = on({ setUp: false, link: 'off' })
  assert.equal(statusText(s), 'Not set up')
  assert.deepEqual(opens(s), ['set-connection'])
})

test('the hint offers only what works now', () => {
  assert.equal(hintText(on()), 'Tap to talk')
  assert.equal(hintText(on({ wake: 'listening' })), 'Say “Hey Jarvis” or tap')
  assert.equal(hintText(on({ wake: 'problem' })), 'Tap to talk')
  assert.equal(hintText(on({ wake: 'listening', link: 'off' })), '')
})

test('each hidden problem gets a notice that opens the right group', () => {
  assert.deepEqual(opens(on({ fellBack: true })), ['set-stt'])
  assert.deepEqual(opens(on({ noFinal: true })), ['set-stt'])
  assert.deepEqual(opens(on({ glassesFailed: true })), ['set-glasses'])
  assert.deepEqual(opens(on({ unsaved: true })), ['set-glasses'])
  assert.deepEqual(opens(on({ wake: 'problem' })), ['set-diagnostics'])
  assert.deepEqual(opens(on({ fatal: 'boom' })), ['set-diagnostics'])
})

test('"Only my voice" says what it lacks: a sample, or a relay that can match', () => {
  assert.deepEqual(notices(on({ onlyMe: false, voiceprint: false })), [])
  assert.deepEqual(notices(on({ onlyMe: true, voiceprint: true })), [])
  assert.match(notices(on({ onlyMe: true }))[0].text, /Record a voice sample/)
  const cannot = notices(on({ onlyMe: true, relayMatches: false }))
  assert.equal(cannot.length, 1) // a sample can't be recorded there, so it is not asked for
  assert.match(cannot[0].text, /cannot match voices/)
})

test('every group a notice can open exists on the page', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  const all = on({ setUp: false, unsaved: true, noFinal: true, onlyMe: true, wake: 'problem' })
  for (const id of opens(all)) assert.ok(html.includes(`id="${id}"`), id)
})
