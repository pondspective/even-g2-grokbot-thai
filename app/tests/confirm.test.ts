// The "swipe to stop" window (issue #19): a transcript is shown before it goes to the Bot.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  Conversation, HOLD_MAX_MS, LATE_MS, SHOW_MAX_MS, STOP_GUARD_MS, WINDOW_MS,
} from '../src/convo.ts'

const onePage = () => 1
const T0 = 10_000 // when the relay's "hold" arrives

/** Record a question and get to the window, with its text on the glasses at T0. */
function held(c = new Conversation(), id = 'q1', text = 'ส่งอีเมลหาแม่'): Conversation {
  c.start(T0 - 3000)
  c.stop(true, T0 - 1000)
  assert.equal(c.hold(id, text, c.utterance, T0), true)
  c.confirmShown(id, T0)
  return c
}
const status = (c: Conversation, now = T0) => c.statusLine(now, { connected: true, pages: 1 })

test('the transcript shows with the way to stop it, before anything is sent', () => {
  const c = held()
  assert.equal(c.mode, 'confirm')
  assert.equal(c.question, 'ส่งอีเมลหาแม่')
  assert.match(status(c), /Sending.*swipe to stop/)
  assert.match(c.hint(1), /swipe/)
  assert.equal(c.confirmTick(T0 + WINDOW_MS - 1), undefined)
})

test('with no input it is sent once, and then waits for the answer', () => {
  const c = held()
  assert.deepEqual(c.confirmTick(T0 + WINDOW_MS), { type: 'confirm', msg_id: 'q1' })
  assert.equal(c.mode, 'waiting')
  assert.match(status(c), /Bot thinking/)
  assert.equal(c.confirmTick(T0 + WINDOW_MS + 200), undefined)
  c.reply('q1', 'ส่งแล้ว')
  assert.deepEqual(c.shown, { id: 'q1', question: 'ส่งอีเมลหาแม่', text: 'ส่งแล้ว' })
})

test('stopping drops it, says so, and nothing is sent later', () => {
  const c = held()
  assert.deepEqual(c.stopHeld('หยุดแล้ว', T0 + 500), { type: 'drop', msg_id: 'q1' })
  assert.equal(c.mode, 'stopped')
  assert.equal(c.errorText, 'หยุดแล้ว')
  assert.equal(c.question, 'ส่งอีเมลหาแม่')
  assert.match(status(c), /Not sent/)
  assert.equal(c.confirmTick(T0 + WINDOW_MS), undefined)
  assert.equal(c.stopHeld('หยุดแล้ว', T0 + 600), undefined)
})

test('outside the window there is nothing to stop', () => {
  const c = new Conversation()
  assert.equal(c.stopHeld('x', 0), undefined)
  assert.equal(c.mode, 'idle')
})

test('the two seconds start when the text is on the glasses, not when it arrives', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 1000)
  c.hold('q1', 'a', c.utterance, T0)
  assert.equal(c.confirmTick(T0 + WINDOW_MS), undefined)
  c.confirmShown('other', T0 + 100) // a frame drawn for something else does not count
  c.confirmShown('q1', T0 + 900)
  c.confirmShown('q1', T0 + 1500) // drawn again: does not restart it
  assert.equal(c.confirmTick(T0 + 900 + WINDOW_MS - 1), undefined)
  assert.equal(c.confirmTick(T0 + 900 + WINDOW_MS)?.type, 'confirm')
})

test('if the glasses never confirm the drawing, the window starts by itself', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 1000)
  c.hold('q1', 'a', c.utterance, T0)
  assert.equal(c.confirmTick(T0 + SHOW_MAX_MS + WINDOW_MS - 1), undefined)
  assert.equal(c.confirmTick(T0 + SHOW_MAX_MS + WINDOW_MS)?.type, 'confirm')
})

test('a phone that slept through the window does not send late', () => {
  const c = held()
  assert.deepEqual(c.confirmTick(T0 + WINDOW_MS + LATE_MS + 1, 'ช้าไป'), { type: 'drop', msg_id: 'q1' })
  assert.equal(c.mode, 'stopped')
  assert.equal(c.errorText, 'ช้าไป')
})

test('a phone that slept while the text was being drawn does not send late either', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 1000)
  c.hold('q1', 'a', c.utterance, T0)
  c.confirmShown('q1', T0 + 60_000)
  assert.equal(c.confirmTick(T0 + 60_000 + WINDOW_MS)?.type, 'drop')
})

test('opening the menu pauses the window, and closing it gives the two seconds again', () => {
  const c = held()
  c.screenEntered(T0 + 100)
  assert.equal(c.confirmTick(T0 + 6000), undefined)
  assert.equal(c.screenExited(T0 + 6000), undefined)
  assert.equal(c.confirmTick(T0 + 6000 + WINDOW_MS - 1), undefined)
  assert.equal(c.confirmTick(T0 + 6000 + WINDOW_MS)?.type, 'confirm')
})

test('"Cancel / back" in the open menu stops it', () => {
  const c = held()
  c.screenEntered(T0 + 100)
  assert.equal(c.stopHeld('x', T0 + 6000)?.type, 'drop')
})

test('a menu left open too long ends as not sent', () => {
  const c = held()
  c.screenEntered(T0 + 100)
  assert.equal(c.confirmTick(T0 + HOLD_MAX_MS), undefined)
  assert.equal(c.confirmTick(T0 + HOLD_MAX_MS + 1)?.type, 'drop')
  assert.equal(c.mode, 'stopped')
})

test('leaving the app during the window means not sent, because nobody can see it', () => {
  const c = held()
  assert.deepEqual(c.screenExited(T0 + 500, 'ออก'), { type: 'drop', msg_id: 'q1' })
  assert.equal(c.mode, 'stopped')
})

test('losing the link during the window means not sent, and a reconnect does not send it', () => {
  const c = held()
  assert.equal(c.linkLost('หลุด', 'หลุด ไม่ได้ส่ง'), false)
  assert.equal(c.mode, 'stopped')
  assert.equal(c.errorText, 'หลุด ไม่ได้ส่ง')
  assert.equal(c.confirmTick(T0 + WINDOW_MS), undefined)
  c.linkLost('หลุด') // a failed retry changes nothing
  assert.equal(c.mode, 'stopped')
})

test('the relay refusing a late confirm shows as not sent', () => {
  const c = held()
  c.confirmTick(T0 + WINDOW_MS)
  c.expired('other', 'ช้าไป')
  assert.equal(c.mode, 'waiting')
  c.expired('q1', 'ช้าไป')
  assert.equal(c.mode, 'stopped')
  assert.equal(c.awaiting, undefined)
})

test('a refusal that arrives during the next recording does not leave a wait behind', () => {
  const c = held()
  c.confirmTick(T0 + WINDOW_MS)
  c.start(T0 + 3000)
  c.expired('q1', 'ช้าไป')
  assert.equal(c.mode, 'listening')
  c.stop(false, T0 + 4000)
  assert.equal(c.mode, 'stopped')
})

test('backing out while transcribing drops the question when it turns up', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 1000)
  const utt = c.utterance
  c.back()
  assert.equal(c.hold('q1', 'a', utt, T0), false)
  assert.equal(c.mode, 'idle')
  // ... and does not swallow the next question, with the window on or off.
  c.start(T0); c.stop(true, T0 + 1000)
  c.sent('q2', 'b')
  assert.equal(c.mode, 'waiting')
})

test('a question whose transcript arrives during a newer recording is dropped, not shown', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 1000)
  const first = c.utterance
  c.start(2000)
  assert.equal(c.hold('q1', 'a', first, 2500), false)
  assert.equal(c.mode, 'listening')
  c.stop(false, 3000) // cancelled: there is nothing left to go back to
  assert.equal(c.mode, 'idle')
})

test('an older transcript is not shown in the window of a newer question', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 1000)
  const first = c.utterance
  c.start(2000); c.stop(true, 3000)
  assert.equal(c.hold('q1', 'เก่า', first, 3500), false)
  assert.equal(c.mode, 'transcribing')
  assert.equal(c.hold('q2', 'ใหม่', c.utterance, 4000), true)
  assert.equal(c.question, 'ใหม่')
})

test('cancelling a second recording lets the first question still get its window', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 1000)
  const first = c.utterance
  c.start(2000); c.stop(false, 2500)
  assert.equal(c.mode, 'transcribing')
  assert.equal(c.hold('q1', 'a', first, 3000), true)
})

test('the window takes the screen from the history', () => {
  const c = new Conversation()
  c.restore([{ id: 'old', question: '', text: 'เก่า' }])
  c.start(0); c.stop(true, 1000)
  c.scroll(1, onePage)
  assert.equal(c.mode, 'reply')
  assert.equal(c.hold('q1', 'a', c.utterance, T0), true)
  assert.equal(c.mode, 'confirm')
})

test('an older answer or error does not take the screen during the window', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 100); c.sent('q0', 'ก่อน')
  held(c)
  c.reply('q0', 'คำตอบก่อน')
  assert.equal(c.mode, 'confirm')
  assert.match(status(c), /\+1 new/)
  c.error('Bot error', T0 + 100)
  c.status('ยังไม่ตอบ')
  assert.equal(c.mode, 'confirm')
  assert.equal(c.confirmTick(T0 + WINDOW_MS)?.type, 'confirm')
})

test('an older answer still shows after a newer question was stopped', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 100); c.sent('q0', 'ก่อน')
  held(c).stopHeld('x', T0 + 100)
  c.reply('q0', 'คำตอบก่อน')
  assert.equal(c.shown?.text, 'คำตอบก่อน')
})

test('the rest of a swipe does not hide the "not sent" screen', () => {
  const c = new Conversation()
  c.restore([{ id: 'old', question: '', text: 'เก่า' }])
  held(c).stopHeld('x', T0 + 500)
  c.scroll(1, onePage, T0 + 500 + STOP_GUARD_MS - 1)
  assert.equal(c.mode, 'stopped')
  c.scroll(1, onePage, T0 + 500 + STOP_GUARD_MS)
  assert.equal(c.mode, 'reply')
})

test('back from "not sent" goes to Ready', () => {
  const c = held()
  c.stopHeld('x', T0 + 500)
  assert.equal(c.back(), false)
  assert.equal(c.mode, 'idle')
})

test('the question being drawn is known only while it can still be stopped', () => {
  const c = held()
  assert.equal(c.heldId, 'q1')
  c.stopHeld('x', T0 + 100)
  assert.equal(c.heldId, undefined)
})

test('a refusal shows even if you opened the history while waiting', () => {
  const c = new Conversation()
  c.restore([{ id: 'old', question: '', text: 'เก่า' }])
  held(c).confirmTick(T0 + WINDOW_MS)
  c.scroll(1, onePage)
  assert.equal(c.mode, 'reply')
  c.expired('q1', 'ช้าไป')
  assert.equal(c.mode, 'stopped')
})

test('cancelling a recording that outlived a dropped transcript goes back to the older wait', () => {
  const c = new Conversation()
  c.start(0); c.stop(true, 100); c.sent('q0', 'ก่อน')
  c.start(1000); c.stop(true, 2000)
  const second = c.utterance
  c.start(3000)
  assert.equal(c.hold('q1', 'a', second, 3500), false)
  c.stop(false, 4000)
  assert.equal(c.mode, 'waiting')
  assert.equal(c.question, 'ก่อน')
})

test('the app gives up on a held question before the relay does', () => {
  assert.ok(HOLD_MAX_MS < 20_000) // CONFIRM_LIMIT_S in relay/relay/main.py
  assert.ok(SHOW_MAX_MS + WINDOW_MS + LATE_MS < HOLD_MAX_MS)
})

/** A recording that was sent at 1000 and is still being transcribed. */
function transcribing(): Conversation {
  const c = new Conversation()
  c.start(0); c.stop(true, 1000)
  return c
}

test('a transcript that arrives under the open menu waits until the menu closes', () => {
  const c = transcribing()
  c.screenEntered(T0 - 500)
  assert.equal(c.hold('q1', 'a', c.utterance, T0), true)
  c.confirmShown('q1', T0)
  assert.equal(c.confirmTick(T0 + 5000), undefined)
  assert.equal(c.screenExited(T0 + 5000), undefined)
  assert.equal(c.confirmTick(T0 + 5000 + WINDOW_MS - 1), undefined)
  assert.equal(c.confirmTick(T0 + 5000 + WINDOW_MS)?.type, 'confirm')
})

test('a transcript that arrives while you are out of the app waits until you are back and can see it', () => {
  const c = transcribing()
  assert.equal(c.screenExited(T0 - 500), undefined)
  c.hold('q1', 'a', c.utterance, T0)
  c.confirmShown('q1', T0) // drawn where nobody sees it
  assert.equal(c.confirmTick(T0 + 5000), undefined)
  c.screenEntered(T0 + 5000)
  c.confirmShown('q1', T0 + 5800)
  assert.equal(c.confirmTick(T0 + 5800 + WINDOW_MS - 1), undefined)
  assert.equal(c.confirmTick(T0 + 5800 + WINDOW_MS)?.type, 'confirm')
})

test('a transcript is not sent if you do not come back to the app', () => {
  const c = transcribing()
  c.screenExited(T0 - 500)
  c.hold('q1', 'a', c.utterance, T0)
  assert.equal(c.confirmTick(T0 + HOLD_MAX_MS + 1)?.type, 'drop')
})

test('leaving and coming back before the transcript arrives changes nothing', () => {
  const c = transcribing()
  c.screenExited(2000); c.screenEntered(3000)
  c.hold('q1', 'a', c.utterance, T0)
  c.confirmShown('q1', T0)
  assert.equal(c.confirmTick(T0 + WINDOW_MS)?.type, 'confirm')
})

test('closing the app from the menu stops the question, now or when its transcript arrives', () => {
  const c = held()
  c.screenEntered(T0 + 100); c.screenExited(T0 + 900)
  assert.equal(c.closed(T0 + 900, 'ออก')?.type, 'drop')
  const d = transcribing()
  d.screenEntered(2000); d.screenExited(3000)
  assert.equal(d.closed(3000), undefined)
  d.hold('q1', 'a', d.utterance, T0)
  assert.equal(d.confirmTick(T0 + 6000), undefined)
})
