// Run: npm test   (Node's built-in runner; no extra dependencies)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Conversation, LOST_WAIT_MS, MAX_REPLIES, replyBody, type Reply } from '../src/convo.ts'

const onePage = () => 1

/** Ask one question and get to the waiting state. */
function asked(c: Conversation, id = 'q1', text = 'สวัสดี', at = 0) {
  c.start(at)
  c.partial(text)
  c.stop(true, at + 2000)
  c.sent(id, text)
}

test('a reply that arrives while recording does not leave the recording screen', () => {
  const c = new Conversation()
  asked(c)
  c.start(5000)
  c.partial('คำถามใหม่')
  c.reply('q1', 'คำตอบ')
  assert.equal(c.mode, 'listening')
  assert.equal(c.transcript, 'คำถามใหม่')
  assert.match(c.statusLine(6000, { connected: true, pages: 1 }), /\+1 new/)
})

test('partial text keeps updating after a reply arrived mid-recording', () => {
  const c = new Conversation()
  asked(c)
  c.start(5000)
  c.reply('q1', 'คำตอบ')
  c.partial('ยังพูดอยู่')
  assert.equal(c.transcript, 'ยังพูดอยู่')
})

test('the awaited reply is shown from its first page', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'คำตอบ')
  assert.equal(c.mode, 'reply')
  assert.equal(c.shown?.text, 'คำตอบ')
  assert.equal(c.page, 0)
  assert.equal(c.awaiting, undefined)
})

test('a follow-up for the reply being read updates it and keeps the page', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'กำลังเช็กอีเมล')
  c.scroll(1, () => 3)
  assert.equal(c.page, 1)
  c.reply('q1', 'กำลังเช็กอีเมล\n\nมีอีเมลใหม่ 2 ฉบับ')
  assert.equal(c.page, 1)
  assert.equal(c.shown?.text, 'กำลังเช็กอีเมล\n\nมีอีเมลใหม่ 2 ฉบับ')
  assert.equal(c.replies.length, 1)
})

test('an older question\'s reply does not take over while waiting for a newer one', () => {
  const c = new Conversation()
  asked(c, 'q1', 'คำถาม 1')
  c.reply('q1', 'ack 1')
  asked(c, 'q2', 'คำถาม 2', 10_000)
  c.reply('q1', 'ack 1\n\nคำตอบจริง 1')
  assert.equal(c.mode, 'waiting')
  assert.equal(c.question, 'คำถาม 2')
  assert.match(c.statusLine(13_000, { connected: true, pages: 1 }), /\+1 new/)
})

test('an older reply does not take over while the newer question is still being transcribed', () => {
  const c = new Conversation()
  asked(c, 'q1')
  c.start(5000)
  c.stop(true, 7000)
  c.reply('q1', 'คำตอบ 1')
  assert.equal(c.mode, 'transcribing')
})

test('the newer reply shows once it arrives, and older replies stay reachable by swiping up', () => {
  const c = new Conversation()
  asked(c, 'q1')
  c.reply('q1', 'คำตอบ 1')
  asked(c, 'q2', 'คำถาม 2', 10_000)
  c.reply('q1', 'คำตอบ 1 ต่อ')
  c.reply('q2', 'คำตอบ 2')
  assert.equal(c.shown?.id, 'q2')
  c.scroll(-1, onePage)
  assert.equal(c.shown?.id, 'q1')
  assert.equal(c.shown?.text, 'คำตอบ 1 ต่อ')
  assert.doesNotMatch(c.statusLine(20_000, { connected: true, pages: 1 }), /new/)
})

test('swiping up from an older reply lands on its last page', () => {
  const c = new Conversation()
  asked(c, 'q1')
  c.reply('q1', 'ยาว')
  asked(c, 'q2', 'คำถาม 2', 10_000)
  c.reply('q2', 'สั้น')
  c.scroll(-1, (r: Reply) => (r.id === 'q1' ? 3 : 1))
  assert.equal(c.shown?.id, 'q1')
  assert.equal(c.page, 2)
})

test('cancelling a recording shows a reply that arrived during it', () => {
  const c = new Conversation()
  asked(c)
  c.start(5000)
  c.reply('q1', 'คำตอบ')
  c.stop(false, 6000)
  assert.equal(c.mode, 'reply')
  assert.equal(c.shown?.id, 'q1')
})

test('cancelling a recording while still waiting goes back to waiting', () => {
  const c = new Conversation()
  asked(c)
  c.start(5000)
  c.stop(false, 6000)
  assert.equal(c.mode, 'waiting')
})

test('cancelling a recording from the reply screen returns to the same page', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'คำตอบ')
  c.scroll(1, () => 2)
  c.start(5000)
  c.stop(false, 6000)
  assert.equal(c.mode, 'reply')
  assert.equal(c.page, 1)
})

test('an error right after starting stops the recording', () => {
  const c = new Conversation()
  c.start(0)
  assert.equal(c.error('STT unavailable', 500), true)
  assert.equal(c.mode, 'error')
})

test('a late error during a recording waits until the user lets go', () => {
  const c = new Conversation()
  asked(c)
  c.start(5000)
  assert.equal(c.error('Grok Bot chat error', 12_000), false)
  assert.equal(c.mode, 'listening')
  c.stop(true, 14_000)
  assert.equal(c.mode, 'error')
  assert.equal(c.errorText, 'Grok Bot chat error')
})

test('a relay status message while waiting ends the wait with that message', () => {
  const c = new Conversation()
  asked(c)
  c.status('finalizing')
  assert.equal(c.mode, 'waiting')
  c.status('Grok Bot ยังไม่ตอบ')
  assert.equal(c.mode, 'error')
  assert.equal(c.awaiting, undefined)
})

test('status line counts recording time and bot waiting time', () => {
  const c = new Conversation()
  c.start(1000)
  assert.equal(c.statusLine(8_500, { connected: true, pages: 1 }), '● REC 0:07')
  c.stop(true, 9000)
  assert.equal(c.statusLine(10_000, { connected: true, pages: 1 }), '▷ Transcribing 1s')
  c.sent('q1', 'x')
  assert.equal(c.statusLine(15_000, { connected: true, pages: 1 }), '▷ Bot thinking 6s')
})

test('the recording status shows the mic level next to the timer, and other screens do not', () => {
  const c = new Conversation()
  c.start(0)
  assert.equal(c.statusLine(7000, { connected: true, pages: 1, mic: '▁▃▅▂▁' }), '● REC 0:07 ▁▃▅▂▁')
  assert.equal(c.statusLine(7000, { connected: true, pages: 1, mic: '' }), '● REC 0:07')
  c.stop(true, 7000)
  assert.equal(c.statusLine(7000, { connected: true, pages: 1, mic: '▁▃▅▂▁' }), '▷ Transcribing 0s')
})

test('status line shows ready, offline, and reply position', () => {
  const c = new Conversation()
  assert.equal(c.statusLine(0, { connected: true, pages: 1 }), '○ Ready')
  assert.equal(c.statusLine(0, { connected: false, pages: 1 }), 'x Relay offline')
  asked(c)
  c.reply('q1', 'a')
  assert.equal(c.statusLine(0, { connected: true, pages: 2 }), '■ Reply · page 1/2')
})

test('keeps the newest replies and still shows one when the one being read is dropped', () => {
  const c = new Conversation()
  asked(c, 'q0')
  c.reply('q0', 'r0')
  c.scroll(-1, onePage) // reading the oldest reply
  for (let i = 1; i <= MAX_REPLIES; i++) c.reply(`old${i}`, `r${i}`)
  assert.equal(c.replies.length, MAX_REPLIES)
  assert.equal(c.mode, 'reply')
  assert.ok(c.shown)
})

test('back while waiting returns to Ready, and the late answer is kept but not shown', () => {
  const c = new Conversation()
  asked(c)
  c.back()
  assert.equal(c.mode, 'idle')
  assert.equal(c.awaiting, undefined)
  c.reply('q1', 'คำตอบช้า')
  assert.equal(c.mode, 'idle')
  assert.equal(c.replies.length, 1)
  assert.match(c.statusLine(0, { connected: true, pages: 1 }), /\+1 new/)
})

test('back while transcribing also drops the answer to that question from the screen', () => {
  const c = new Conversation()
  c.start(0)
  c.stop(true, 1000)
  c.back()
  assert.equal(c.mode, 'idle')
  c.sent('q1', 'x') // arrives after the user went back
  assert.equal(c.mode, 'idle')
  assert.equal(c.awaiting, undefined)
  c.reply('q1', 'a')
  assert.equal(c.mode, 'idle')
})

test('back while waiting returns to the reply that was on screen before asking', () => {
  const c = new Conversation()
  asked(c, 'q1')
  c.reply('q1', 'คำตอบ 1')
  asked(c, 'q2', 'คำถาม 2', 10_000)
  c.back()
  assert.equal(c.mode, 'reply')
  assert.equal(c.shown?.id, 'q1')
})

test('back from a reply or an error goes to Ready', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'a')
  assert.equal(c.back(), false)
  assert.equal(c.mode, 'idle')
  c.fail('oops')
  assert.equal(c.back(), false)
  assert.equal(c.mode, 'idle')
})

// Even Hub submission rule: a double tap on the app's main screen must exit.
test('back on the main screen (Ready) says to exit; anywhere else it steps back', () => {
  const c = new Conversation()
  assert.equal(c.back(), true)
  assert.equal(c.mode, 'idle')
  asked(c)
  assert.equal(c.back(), false) // waiting -> Ready
  assert.equal(c.back(), true) // Ready -> exit
})

// A double tap bound to a system shortcut (e.g. Even AI) never reaches the app, so every
// cancel/stop/back hint also names the menu item that does the same thing (issue #1).
test('hints name the gestures that work in each state; Ready offers exit', () => {
  const c = new Conversation()
  assert.equal(c.hint(1), 'tap: talk · double tap: exit')
  c.start(0)
  assert.equal(c.hint(1), 'tap: send · double tap/menu: cancel')
  c.stop(true, 1000)
  assert.equal(c.hint(1), 'tap: ask again · double tap/menu: stop')
  c.sent('q1', 'x')
  c.reply('q1', 'a')
  assert.equal(c.hint(1), 'tap: talk · double tap/menu: back')
  assert.equal(c.hint(2), 'swipe: read · tap: talk · double tap/menu: back')
})

// Sleep: a reply stays on screen for 60 s after it arrives or after your last touch, then the
// screen goes dark (black tiles: no light on the G2). main.ts calls wake() when a reply arrives
// and activity() on every input; tick() once a second.
test('a reply screen goes dark 60 s after the last activity, and only the reply screen does', () => {
  const c = new Conversation()
  c.activity(0)
  assert.equal(c.tick(120_000), false) // Ready never sleeps
  asked(c)
  assert.equal(c.tick(120_000), false) // nor does waiting for the Bot
  c.reply('q1', 'a')
  c.wake(10_000) // the reply arrived
  assert.equal(c.tick(69_999), false)
  c.activity(30_000) // a swipe to the next page
  assert.equal(c.tick(89_999), false)
  assert.equal(c.tick(90_000), true)
  assert.equal(c.asleep, true)
  assert.equal(c.tick(100_000), false) // already asleep: nothing to redraw
})

test('a touch while asleep only wakes: the same reply and page come back, and the timer restarts', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'a')
  c.wake(0)
  c.scroll(1, () => 3)
  c.tick(60_000)
  assert.equal(c.wake(200_000), true) // consumed: the caller does nothing else with this touch
  assert.equal(c.asleep, false)
  assert.equal(c.mode, 'reply')
  assert.equal(c.shown?.id, 'q1')
  assert.equal(c.page, 1)
  assert.equal(c.wake(200_500), false) // awake: the touch does its usual job
  assert.equal(c.tick(260_499), false)
  assert.equal(c.tick(260_500), true)
})

test('a follow-up or an error lights the screen again without a touch', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'กำลังเช็กอีเมลให้ครับ')
  c.wake(0)
  c.tick(60_000)
  c.reply('q1', 'กำลังเช็กอีเมลให้ครับ\nมีอีเมลใหม่ 2 ฉบับ') // the Bot's follow-up
  assert.equal(c.asleep, false)
  c.tick(200_000)
  c.fail('relay down')
  assert.equal(c.asleep, false)
  assert.equal(c.mode, 'error')
})

test('idle hint names the wake phrase when the wake word is on', () => {
  assert.equal(new Conversation().hint(1, 'Hey Jarvis'), 'say Hey Jarvis · tap: talk · double tap: exit')
  assert.equal(new Conversation().hint(1), 'tap: talk · double tap: exit')
  const c = new Conversation()
  c.restore([{ id: 'a', question: 'q', text: 'r' }])
  assert.equal(c.hint(1, 'Hey Jarvis'), 'say Hey Jarvis · tap: talk · swipe: history · double tap: exit')
})

// Issue #10: history survives leaving the app, and shows what you asked as well as the answer.
test('restored history opens by swiping from Ready, newest first, and is not counted as new', () => {
  const c = new Conversation()
  c.restore([
    { id: 'a', question: 'ถามหนึ่ง', text: 'ตอบหนึ่ง' },
    { id: 'b', question: 'ถามสอง', text: 'ตอบสอง' },
  ])
  assert.equal(c.mode, 'idle')
  assert.doesNotMatch(c.statusLine(0, { connected: true, pages: 1 }), /new/)
  c.scroll(1, onePage)
  assert.equal(c.shown?.id, 'b')
  c.scroll(-1, onePage)
  assert.equal(c.shown?.id, 'a')
})

test('a new reply after a restore is added to the restored history', () => {
  const c = new Conversation()
  c.restore([{ id: 'a', question: 'q', text: 'r' }])
  asked(c, 'b', 'ใหม่')
  c.reply('b', 'คำตอบใหม่')
  assert.equal(c.replies.length, 2)
  assert.equal(c.shown?.id, 'b')
})

test('restore keeps only the newest MAX_REPLIES', () => {
  const c = new Conversation()
  c.restore(Array.from({ length: MAX_REPLIES + 5 }, (_, i) => ({ id: `r${i}`, question: '', text: `t${i}` })))
  assert.equal(c.replies.length, MAX_REPLIES)
  assert.equal(c.replies[MAX_REPLIES - 1].id, `r${MAX_REPLIES + 4}`)
})

test('Ready says swipe opens history only when there is history', () => {
  const c = new Conversation()
  assert.equal(c.hint(1), 'tap: talk · double tap: exit')
  c.restore([{ id: 'a', question: 'q', text: 'r' }])
  assert.equal(c.hint(1), 'tap: talk · swipe: history · double tap: exit')
})

test('replyBody shows your question above the answer, and just the answer when there is none', () => {
  assert.equal(replyBody({ id: 'a', question: 'ถาม', text: 'ตอบ' }), 'คุณ: ถาม\n\nตอบ')
  assert.equal(replyBody({ id: 'a', question: '', text: 'ตอบ' }), 'ตอบ')
})

// Replies missed while offline: after a reconnect the relay sends its recent replies again.
test('a reply the app already has changes nothing: no "+1 new", no wake, same page and screen', () => {
  const c = new Conversation()
  c.restore([{ id: 'a', question: 'q', text: 'r' }])
  assert.equal(c.reply('a', 'r'), false)
  assert.equal(c.mode, 'idle')
  asked(c)
  assert.equal(c.reply('q1', 'x'), true)
  c.wake(0)
  c.scroll(1, () => 3)
  c.tick(60_000)
  assert.equal(c.reply('q1', 'x'), false)
  assert.equal(c.reply('a', 'r'), false)
  assert.equal(c.asleep, true)
  assert.equal(c.page, 1)
  assert.equal(c.shown?.id, 'q1')
  assert.doesNotMatch(c.statusLine(0, { connected: true, pages: 1 }), /new/)
})

test('missed replies are added in order, with the question the relay remembers', () => {
  const c = new Conversation()
  c.reply('m1', 'ตอบ 1', 'ถาม 1')
  c.reply('m2', 'ตอบ 2', 'ถาม 2')
  assert.deepEqual(c.replies, [
    { id: 'm1', question: 'ถาม 1', text: 'ตอบ 1' },
    { id: 'm2', question: 'ถาม 2', text: 'ตอบ 2' },
  ])
  assert.equal(c.shown?.id, 'm1')
  assert.match(c.statusLine(0, { connected: true, pages: 1 }), /\+1 new/)
})

// Losing the relay connection (relay.ts reports it).
test('losing the link while recording ends the recording with a message', () => {
  const c = new Conversation()
  c.start(0)
  assert.equal(c.linkLost('หลุด'), true)
  assert.equal(c.mode, 'error')
  assert.equal(c.errorText, 'หลุด')
  c.stop(true, 1000) // the mic closes a moment later
  assert.equal(c.mode, 'error')
})

test('losing the link changes nothing on Ready or while reading', () => {
  const c = new Conversation()
  assert.equal(c.linkLost('หลุด'), false)
  assert.equal(c.mode, 'idle')
  asked(c)
  c.reply('q1', 'a')
  assert.equal(c.linkLost('หลุด'), false)
  assert.equal(c.shown?.id, 'q1')
})

test('while waiting, a lost link is named on the status line and the reply still shows after the reconnect', () => {
  const c = new Conversation()
  asked(c)
  assert.equal(c.linkLost('หลุด'), false)
  assert.equal(c.mode, 'waiting')
  assert.equal(c.statusLine(12_000, { connected: false, pages: 1 }), 'x Relay offline · waiting 10s')
  c.reply('q0', 'คำตอบเก่า')
  assert.equal(c.mode, 'waiting')
  c.reply('q1', 'คำตอบ')
  assert.equal(c.shown?.id, 'q1')
})

test('after a lost link the wait ends if no reply comes, because the relay may have forgotten the question', () => {
  const c = new Conversation()
  asked(c) // asked at 2000
  assert.equal(c.giveUp(2000 + LOST_WAIT_MS, 'ไม่มีคำตอบ'), false) // link never lost: the relay reports its own timeout
  c.linkLost('หลุด')
  assert.equal(c.giveUp(1999 + LOST_WAIT_MS, 'ไม่มีคำตอบ'), false)
  assert.equal(c.giveUp(2000 + LOST_WAIT_MS, 'ไม่มีคำตอบ'), true)
  assert.equal(c.mode, 'error')
  assert.equal(c.giveUp(9000 + LOST_WAIT_MS, 'ไม่มีคำตอบ'), false)
  c.reply('q1', 'มาช้า')
  assert.equal(c.shown?.id, 'q1')
})

test('giving up never interrupts a recording or a newer question', () => {
  const c = new Conversation()
  asked(c)
  c.linkLost('หลุด')
  c.start(5000)
  assert.equal(c.giveUp(10 * LOST_WAIT_MS, 'x'), false)
  c.stop(true, 10 * LOST_WAIT_MS)
  assert.equal(c.giveUp(10 * LOST_WAIT_MS, 'x'), false)
  c.sent('q2', 'ใหม่')
  assert.equal(c.giveUp(20 * LOST_WAIT_MS, 'x'), false)
  assert.equal(c.mode, 'waiting')
})

test('losing the link while transcribing: the answer to that question still takes the screen', () => {
  const c = new Conversation()
  asked(c, 'q1')
  c.reply('q1', 'ack')
  c.start(5000)
  c.stop(true, 7000)
  assert.equal(c.linkLost('หลุด'), false)
  assert.equal(c.mode, 'error') // "sent" is lost with the link, so waiting for it would never end
  c.reply('q1', 'ack\n\nตอบ 1')
  c.reply('q2', 'ตอบ 2', 'ถาม 2') // an id this app never saw: the question that was cut off
  assert.equal(c.shown?.id, 'q2')
})

test('losing the link during a recording keeps the earlier awaited reply first in line', () => {
  const c = new Conversation()
  asked(c, 'q1')
  c.start(5000)
  c.linkLost('หลุด')
  c.reply('q0', 'เก่า')
  c.reply('q1', 'คำตอบ')
  assert.equal(c.shown?.id, 'q1')
})

test('a question backed out of before the link was lost does not swallow the next one', () => {
  const c = new Conversation()
  c.start(0)
  c.stop(true, 1000)
  c.back() // its "sent" will never come
  c.linkLost('หลุด')
  asked(c, 'q2', 'ใหม่', 5000)
  assert.equal(c.mode, 'waiting')
  assert.equal(c.awaiting, 'q2')
})

test('an answer keeps the time it first arrived, also after a follow-up', () => {
  const c = new Conversation()
  c.reply('m1', 'first', 'q', 1000)
  c.reply('m1', 'better', 'q', 9000)
  assert.deepEqual(c.replies, [{ id: 'm1', question: 'q', text: 'better', at: 1000 }])
})
