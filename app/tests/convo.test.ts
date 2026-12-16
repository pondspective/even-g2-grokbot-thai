// Run: npm test   (Node's built-in runner; no extra dependencies)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Conversation, MAX_REPLIES, replyBody, type Reply } from '../src/convo.ts'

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

// A message can arrive with a msg_id the app never asked about (e.g. the Duet side pushing a
// note). It has no question, so it is shown or kept without disturbing the screen.
test('an unasked message on Ready is shown straight away with no question', () => {
  const c = new Conversation()
  c.reply('duet-abc', '[Duet] ประชุมบ่ายสาม')
  assert.equal(c.mode, 'reply')
  assert.equal(c.shown?.id, 'duet-abc')
  assert.equal(c.shown?.question, '')
  assert.equal(c.shown?.text, '[Duet] ประชุมบ่ายสาม')
})

test('an unasked message on a dark reply screen lights it and keeps the reply being read', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'คำตอบ')
  c.wake(0)
  c.tick(60_000)
  assert.equal(c.asleep, true)
  c.reply('duet-abc', '[Duet] ประชุมบ่ายสาม')
  assert.equal(c.asleep, false)
  assert.equal(c.mode, 'reply')
  assert.equal(c.shown?.id, 'q1')
  assert.match(c.statusLine(60_000, { connected: true, pages: 1 }), /\+1 new/)
})

test('an unasked message while recording keeps the recording and counts as +1 new', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'คำตอบ')
  c.start(5000)
  c.partial('กำลังพูด')
  c.reply('duet-abc', '[Duet] ประชุมบ่ายสาม')
  assert.equal(c.mode, 'listening')
  assert.equal(c.transcript, 'กำลังพูด')
  assert.match(c.statusLine(6000, { connected: true, pages: 1 }), /\+1 new/)
})

test('an unasked message while waiting does not take the screen, and the awaited answer still does', () => {
  const c = new Conversation()
  asked(c, 'q1')
  c.reply('duet-abc', '[Duet] ประชุมบ่ายสาม')
  assert.equal(c.mode, 'waiting')
  assert.equal(c.shown, undefined)
  assert.match(c.statusLine(3000, { connected: true, pages: 1 }), /\+1 new/)
  c.reply('q1', 'คำตอบ')
  assert.equal(c.mode, 'reply')
  assert.equal(c.shown?.id, 'q1')
  assert.equal(c.shown?.text, 'คำตอบ')
})

test('an unasked message while reading another reply does not change the screen', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'คำตอบ')
  c.reply('duet-abc', '[Duet] ประชุมบ่ายสาม')
  assert.equal(c.mode, 'reply')
  assert.equal(c.shown?.id, 'q1')
  assert.match(c.statusLine(0, { connected: true, pages: 1 }), /\+1 new/)
})

test('an unasked message is reachable by swiping, and the +1 new goes away once shown', () => {
  const c = new Conversation()
  asked(c)
  c.reply('q1', 'คำตอบ')
  c.reply('duet-abc', '[Duet] ประชุมบ่ายสาม')
  c.scroll(1, onePage)
  assert.equal(c.shown?.id, 'duet-abc')
  assert.equal(c.shown?.text, '[Duet] ประชุมบ่ายสาม')
  assert.doesNotMatch(c.statusLine(0, { connected: true, pages: 1 }), /new/)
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
