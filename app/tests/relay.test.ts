// Run: npm test
// A fake WebSocket and Node's mock timers stand in for the network and the clock, so nothing sleeps.
import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { CONNECT_TIMEOUT_MS, MAX_UNANSWERED_PINGS, PING_MS, RelayClient, type RelayMessage } from '../src/relay.ts'

class FakeSocket {
  static OPEN = 1
  static all: FakeSocket[] = []
  readyState = 0
  binaryType = ''
  sent: string[] = []
  closeCalls = 0
  onopen?: () => void
  onmessage?: (ev: { data: unknown }) => void
  onclose?: (ev: { code: number }) => void
  onerror?: () => void
  constructor() { FakeSocket.all.push(this) }
  send(data: string) { this.sent.push(data) }
  close() { this.closeCalls++; this.readyState = 2 } // a dead link never gets as far as onclose
  // What the network does:
  open() { this.readyState = 1; this.onopen?.() }
  message(m: object) { this.onmessage?.({ data: JSON.stringify(m) }) }
  closed(code = 1006) { this.readyState = 3; this.onclose?.({ code }) }
  get pings() { return this.sent.filter(s => s === '{"type":"ping"}').length }
}

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const real = globalThis.WebSocket
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  t.after(() => { globalThis.WebSocket = real })
  FakeSocket.all = []
  const messages: RelayMessage[] = []
  const states: boolean[] = []
  const client = new RelayClient('ws://relay/ws', 'tok', m => messages.push(m), ok => states.push(ok))
  client.connect()
  return { client, messages, states, sockets: FakeSocket.all, tick: (ms: number) => t.mock.timers.tick(ms) }
}

/** Long enough for every allowed ping to go unanswered. */
const SILENCE = PING_MS * (MAX_UNANSWERED_PINGS + 1)

test('a relay that stops answering is dropped without waiting for onclose, then reconnected', t => {
  const { client, states, sockets, tick } = setup(t)
  sockets[0].open()
  tick(SILENCE - 1)
  assert.deepEqual(states, [true])
  assert.equal(sockets[0].pings, MAX_UNANSWERED_PINGS)
  tick(1)
  assert.deepEqual(states, [true, false])
  assert.equal(client.connected, false)
  assert.equal(sockets[0].closeCalls, 1)
  tick(1000)
  assert.equal(sockets.length, 2)
  sockets[1].open()
  assert.deepEqual(states, [true, false, true])
})

test('any frame from the relay counts as an answer, not only a pong', t => {
  const { states, sockets, tick } = setup(t)
  sockets[0].open()
  for (let i = 0; i < 5; i++) {
    tick(PING_MS * MAX_UNANSWERED_PINGS)
    sockets[0].message({ type: 'partial', text: 'ก' })
  }
  assert.deepEqual(states, [true])
  tick(SILENCE)
  assert.deepEqual(states, [true, false])
})

// 40 s: SttSession.finish() at its worst (15 s ready + 15 s done + 10 s close), see relay.ts.
test('the longest legitimate silence, a slow "stop" on the relay, does not drop the link', t => {
  for (const pingSentBefore of [1, PING_MS / 2, PING_MS - 1]) {
    t.mock.timers.reset()
    const { states, sockets, tick } = setup(t)
    sockets[0].open()
    tick(pingSentBefore) // the silence can start at any point between two pings
    tick(40_000)
    tick(5_000) // slow network on top
    sockets[0].message({ type: 'pong' })
    tick(PING_MS)
    assert.deepEqual(states, [true])
  }
})

test('a socket stuck in CONNECTING is dropped and retried', t => {
  const { states, sockets, tick } = setup(t)
  tick(CONNECT_TIMEOUT_MS - 1)
  assert.equal(sockets[0].closeCalls, 0)
  tick(1)
  assert.equal(sockets[0].closeCalls, 1)
  assert.deepEqual(states, [false])
  tick(1000)
  assert.equal(sockets.length, 2)
  sockets[1].open()
  tick(CONNECT_TIMEOUT_MS) // the timeout does not outlive the connect
  assert.deepEqual(states, [false, true])
})

// Node's WebSocket does this when a connecting socket is closed; calling close() again from onerror never ended.
test('a socket that reports an error from inside close() is still dropped only once', t => {
  const { states, sockets, tick } = setup(t)
  sockets[0].close = () => sockets[0].onerror?.()
  tick(CONNECT_TIMEOUT_MS)
  assert.deepEqual(states, [false])
  tick(1000)
  assert.equal(sockets.length, 2)
  sockets[1].onerror?.() // a refused connection
  sockets[1].closed()
  assert.deepEqual(states, [false, false])
  tick(2000)
  assert.equal(sockets.length, 3)
})

test('late events from a discarded socket are ignored', t => {
  const { client, messages, states, sockets, tick } = setup(t)
  tick(CONNECT_TIMEOUT_MS)
  tick(1000)
  const [old, current] = sockets
  old.open() // the stuck handshake finishes after all
  assert.deepEqual(states, [false])
  assert.equal(client.connected, false)
  current.open()
  old.message({ type: 'reply', msg_id: 'q1', text: 'a', via: 'x' })
  old.onerror?.()
  old.closed()
  assert.deepEqual(messages, [])
  assert.deepEqual(states, [false, true])
  tick(15_000)
  assert.equal(sockets.length, 2)
  assert.equal(old.pings, 0)
})

test('an ordinary close still reconnects, with the wait doubling up to 15 s', t => {
  const { sockets, tick } = setup(t)
  for (const wait of [1000, 2000, 4000, 8000, 15_000, 15_000]) {
    const n = sockets.length
    sockets[n - 1].closed()
    tick(wait - 1)
    assert.equal(sockets.length, n)
    tick(1)
    assert.equal(sockets.length, n + 1)
  }
})

test('a rejected token (4401) is reported and never retried', t => {
  const { messages, states, sockets, tick } = setup(t)
  sockets[0].open()
  sockets[0].closed(4401)
  assert.deepEqual(states, [true, false])
  assert.deepEqual(messages, [{ type: 'error', message: 'Relay rejected the token' }])
  tick(600_000)
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].pings, 0)
})

test('close() stops everything, also while waiting to reconnect', t => {
  const { client, sockets, tick } = setup(t)
  sockets[0].open()
  sockets[0].closed()
  client.close()
  tick(600_000)
  assert.equal(sockets.length, 1)
})
