import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_REPLIES } from '../src/convo.ts'
import { parseHistory, serializeHistory } from '../src/history.ts'

const r = (id: string) => ({ id, question: `q${id}`, text: `t${id}` })

test('history round-trips through storage', () => {
  const list = [r('a'), r('b')]
  assert.deepEqual(parseHistory(serializeHistory(list)), list)
})

test('missing, empty or corrupt storage gives an empty history', () => {
  assert.deepEqual(parseHistory(undefined), [])
  assert.deepEqual(parseHistory(''), [])
  assert.deepEqual(parseHistory('{not json'), [])
  assert.deepEqual(parseHistory('{"a":1}'), [])
})

test('entries with the wrong shape are skipped, the rest are kept', () => {
  const raw = JSON.stringify([r('a'), { id: 1 }, null, { id: 'x', text: 'no question' }, r('b')])
  assert.deepEqual(parseHistory(raw).map(x => x.id), ['a', 'x', 'b'])
  assert.equal(parseHistory(raw)[1].question, '')
})

test('only the newest MAX_REPLIES are saved', () => {
  const list = Array.from({ length: MAX_REPLIES + 3 }, (_, i) => r(`${i}`))
  const back = parseHistory(serializeHistory(list))
  assert.equal(back.length, MAX_REPLIES)
  assert.equal(back[back.length - 1].id, `${MAX_REPLIES + 2}`)
})
