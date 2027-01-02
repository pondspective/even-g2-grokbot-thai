import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_REPLIES } from '../src/convo.ts'
import { clock, groupByDay, parseHistory, serializeHistory } from '../src/history.ts'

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

test('the time of an answer is saved; a value that is not a time is dropped', () => {
  const at = new Date(2027, 0, 3, 14, 2).getTime()
  assert.deepEqual(parseHistory(serializeHistory([{ ...r('a'), at }])), [{ ...r('a'), at }])
  for (const bad of ['"x"', 'null', '-5', '1e99', '{}']) {
    const raw = `[{"id":"a","question":"qa","text":"ta","at":${bad}}]`
    assert.deepEqual(parseHistory(raw), [r('a')], bad)
  }
})

test('chats are grouped by local day, undated ones first', () => {
  const day = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime()
  const now = day(2027, 1, 3, 0, 30)
  const groups = groupByDay([
    r('old'),
    { ...r('a'), at: day(2026, 12, 31) },
    { ...r('b'), at: day(2027, 1, 1) },
    { ...r('c'), at: day(2027, 1, 2, 0, 0) },
    { ...r('d'), at: day(2027, 1, 2, 23, 59) },
    { ...r('e'), at: day(2027, 1, 3, 0, 0) },
  ], now)
  assert.deepEqual(groups.map(g => [g.label, g.replies.map(x => x.id)]), [
    ['Earlier', ['old']],
    ['Thu 31 Dec 2026', ['a']],
    ['Fri 1 Jan', ['b']],
    ['Yesterday', ['c', 'd']],
    ['Today', ['e']],
  ])
})

test('no chats, no groups', () => {
  assert.deepEqual(groupByDay([], Date.now()), [])
})

test('the clock is 24-hour', () => {
  assert.equal(clock(new Date(2027, 0, 3, 14, 2).getTime()), '14:02')
  assert.equal(clock(new Date(2027, 0, 3, 0, 5).getTime()), '00:05')
})
