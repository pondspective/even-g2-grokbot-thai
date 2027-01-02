// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MicPolicy } from '../src/micpolicy.ts'

// OsEventTypeList values from the SDK (kept as numbers so this test doesn't load the SDK)
const ENTER = 4
const EXIT = 5
const ABNORMAL = 6
const SYSTEM = 7
const CLICK = 0

test('menu open and close keeps the mic open', () => {
  const p = new MicPolicy()
  assert.equal(p.event(ENTER, 0), 'open')
  assert.equal(p.event(EXIT, 1200), undefined)
})

test('picking a menu item and closing the menu keeps the mic open', () => {
  const p = new MicPolicy()
  p.event(ENTER, 0)
  p.menuClicked(4000)
  assert.equal(p.event(EXIT, 8000), undefined) // 4 s after the click
})

test('leaving the app closes the mic', () => {
  const p = new MicPolicy()
  p.event(ENTER, 0)
  assert.equal(p.event(EXIT, 60_000), 'close')
})

test('system and abnormal exits always close', () => {
  const p = new MicPolicy()
  p.event(ENTER, 0)
  assert.equal(p.event(SYSTEM, 100), 'close')
  assert.equal(p.event(ABNORMAL, 200), 'close')
})

test('other events leave the mic alone', () => {
  assert.equal(new MicPolicy().event(CLICK, 0), undefined)
})
