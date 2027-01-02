import test from 'node:test'
import assert from 'node:assert/strict'
import { buildReport } from '../src/report.ts'
import type { Settings } from '../src/settings.ts'

const settings: Settings = {
  relayUrl: 'wss://relay.example/ws', token: 'secret/token+123', display: 'image', mic: 'glasses', wakeWord: true,
  stt: '', live: 'mai', onlyMe: true, voiceprint: 'VOICEPRINTDATA', voiceMin: 0.27, confirm: false,
}
const report = (lines: string[], s: Settings | undefined = settings) =>
  buildReport({ version: '0.1.2', at: new Date(0), agent: 'iPhone', state: ['Connected', ''], settings: s, lines })

test('says version, state, settings and every log line', () => {
  const r = report(['2 second', '1 first'])
  for (const part of ['0.1.2', 'iPhone', 'Connected', 'live mai', 'final default', 'voice sample yes', '2 second\n1 first']) {
    assert.ok(r.includes(part), part)
  }
})

test('never contains the token or the voiceprint, even when an error quotes them', () => {
  const r = report([
    'uncaught: bad URL wss://relay.example/ws?token=secret%2Ftoken%2B123',
    'token secret/token+123 and VOICEPRINTDATA',
  ])
  assert.doesNotMatch(r, /secret|VOICEPRINTDATA/)
  assert.match(r, /token=\[removed\]/)
})

test('a token in the relay URL itself is left out too', () => {
  assert.doesNotMatch(report([], { ...settings, relayUrl: 'wss://relay.example/ws?token=other', token: '' }), /other,/)
})

test('works before the settings were read', () => {
  const r = buildReport({ version: '1', at: new Date(0), agent: '', state: [], settings: undefined, lines: ['fatal: x'] })
  assert.match(r, /not read yet/)
  assert.match(r, /fatal: x/)
})
