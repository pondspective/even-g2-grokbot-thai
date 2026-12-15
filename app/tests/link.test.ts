// Run: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TimeoutError, createLink, withTimeout } from '../src/link.ts'

const later = <T>(ms: number, value: T) => new Promise<T>(r => setTimeout(() => r(value), ms))

test('calls run one at a time, in the order they were queued', async () => {
  const link = createLink()
  const events: string[] = []
  const task = (name: string, ms: number) => link(name, 1000, async () => {
    events.push(`${name} start`)
    await later(ms, null)
    events.push(`${name} end`)
    return name
  })
  const results = await Promise.all([task('a', 30), task('b', 1), task('c', 10)])
  assert.deepEqual(results, ['a', 'b', 'c'])
  assert.deepEqual(events, ['a start', 'a end', 'b start', 'b end', 'c start', 'c end'])
})

test('a failed call does not block the ones after it', async () => {
  const link = createLink()
  const failed = link('bad', 1000, async () => { throw new Error('boom') })
  const next = link('good', 1000, async () => 'ok')
  await assert.rejects(failed, /boom/)
  assert.equal(await next, 'ok')
})

test('a call that throws synchronously is a rejection, not a crash', async () => {
  const link = createLink()
  await assert.rejects(link('sync', 1000, () => { throw new Error('sync boom') }), /sync boom/)
  assert.equal(await link('after', 1000, async () => 1), 1)
})

test('a hung call times out and frees the queue', async () => {
  const link = createLink()
  const hung = link('image tile', 20, () => new Promise(() => {}))
  const next = link('text', 1000, async () => 'drawn')
  await assert.rejects(hung, (e: unknown) => e instanceof TimeoutError && /image tile/.test(e.message))
  assert.equal(await next, 'drawn')
})

test('withTimeout passes the result through when the call is fast enough', async () => {
  assert.equal(await withTimeout(later(1, 'fast'), 100, 'x'), 'fast')
})
