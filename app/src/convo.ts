// What the glasses are doing, and which Bot reply is on screen.
//
// Rules:
// - While you are recording, the screen is yours. Replies that arrive are kept and counted ("+1 new").
// - Replies are matched to their question by msg_id. A follow-up for the same msg_id updates that
//   reply in place and keeps the page you are on.
// - A reply to an older question never takes over while a newer question is in flight.
// - The status line always says what the app is doing, with a timer while you wait.
// - Swiping on the Ready screen opens the history (replies, with the question above each). The
//   history is saved on the phone by main.ts and restored at startup.
// - A reply screen goes dark 60 s after the reply arrived or you last touched the glasses. A touch
//   while dark only brings the reply back. A new reply, a follow-up or an error lights it too.
// - After a reconnect the relay sends its recent replies again. The ones already here change nothing.
// - Losing the relay ends a recording (its audio is gone) but not a wait: the answer can still come.
// - With "swipe to stop" on, the relay holds the final transcript and the app shows it for two seconds
//   ('confirm'). Only our "confirm" message sends it to the Bot, so anything that goes wrong (link lost,
//   phone asleep, app left) means it is not sent ('stopped').
//
// Pure state: no SDK, no DOM. Times are passed in so tests can control them.

export type Mode = 'idle' | 'listening' | 'transcribing' | 'confirm' | 'waiting' | 'reply' | 'error' | 'stopped'
export interface Reply { id: string; question: string; text: string; at?: number } // at: when it first arrived (ms); not known for old ones

/** What a history entry shows: your question, then the Bot's answer. */
export function replyBody(r: Reply): string {
  return r.question ? `คุณ: ${r.question}\n\n${r.text}` : r.text
}

export const MAX_REPLIES = 50 // chat history kept (and saved) for scrolling back
const START_ERROR_MS = 3000 // an error this soon after "start" means the live STT could not open
export const SLEEP_AFTER_MS = 60_000 // a reply stays lit this long after it arrives or after your last touch
// After a lost link, stop waiting this long after the question. The relay itself allows 120 s for the Bot
// plus 60 s for plain Grok, but its "no answer" message went to the old connection, or it restarted and forgot.
export const LOST_WAIT_MS = 180_000

export const WINDOW_MS = 2000 // how long a question can be stopped, from when its text is on the glasses
export const SHOW_MAX_MS = 3000 // if the glasses do not report the text as drawn by now, start the window anyway
export const LATE_MS = 1500 // a timer this late means the phone slept: do not send
// A held question is given up after this, also with the menu open. Shorter than CONFIRM_LIMIT_S in the relay.
export const HOLD_MAX_MS = 15_000
export const STOP_GUARD_MS = 800 // the rest of the swipe that stopped a question should not open the history

/** What the app tells the relay to do with a held question. */
export interface HeldAnswer { type: 'confirm' | 'drop'; msg_id: string }
interface Held { id: string; since: number; drawFrom: number; shownAt?: number }

export class Conversation {
  mode: Mode = 'idle'
  transcript = '' // live words while recording
  question = '' // the question in flight (transcribing / waiting)
  awaiting: string | undefined // msg_id whose reply we are waiting for
  replies: Reply[] = [] // oldest first
  page = 0
  errorText = '' // also says why a question was not sent ('stopped')
  utterance = 0 // number of the newest recording; the relay repeats it with the held transcript

  private view = -1 // index into replies shown in 'reply' mode
  private before: Mode = 'idle' // where a cancelled recording returns to
  private deferredError = ''
  private unseen = new Set<string>()
  private questions = new Map<string, string>()
  private listenSince = 0
  private askedAt = 0
  private dropped = new Set<string>() // questions the user backed out of: answers are kept, never pushed on screen
  private dropNextSent = false // backed out before the relay said which msg_id the question got
  private lostAwaiting: string | undefined // the link dropped while we waited for this msg_id
  private cutOff = false // the link dropped before the relay said which msg_id the question got
  private sleeping = false
  private lastActivity = 0
  private transcribing: number | undefined // the recording whose transcript may still get the window
  private held: Held | undefined // set exactly while mode is 'confirm'
  private stoppedAt = 0
  // Who has the screen since the last recording was sent. The glasses send the same two events for the
  // system menu (enter, then exit) and for leaving the app (exit, then enter), so only the order tells.
  private screen: 'ours' | 'menu' | 'away' = 'ours'

  /** msg_id of the question that can still be stopped. */
  get heldId(): string | undefined {
    return this.held?.id
  }

  get shown(): Reply | undefined {
    return this.mode === 'reply' ? this.replies[this.view] : undefined
  }

  /** The screen should be dark. Only a reply screen sleeps, so any other mode lights it again. */
  get asleep(): boolean {
    return this.sleeping && this.mode === 'reply'
  }

  /** Any touch on the glasses: restarts the 60 s before a reply screen goes dark. */
  activity(now: number): void {
    this.lastActivity = now
  }

  /** Once a second. Returns true when the screen just went dark (redraw it black). */
  tick(now: number): boolean {
    if (this.mode !== 'reply' || this.sleeping || now - this.lastActivity < SLEEP_AFTER_MS) return false
    this.sleeping = true
    return true
  }

  /**
   * A touch or a new reply. Returns true when the screen was dark: the reply comes back, and a
   * touch should do nothing else (so a tap to look again does not start a recording).
   */
  wake(now: number): boolean {
    const was = this.asleep
    this.sleeping = false
    this.lastActivity = now
    return was
  }

  /** Load saved history at startup. Quiet: nothing is "new", and the screen stays on Ready. */
  restore(saved: Reply[]): void {
    this.replies = saved.slice(-MAX_REPLIES)
  }

  start(now: number): void {
    if (this.mode !== 'listening') this.before = this.mode
    this.mode = 'listening'
    this.transcript = ''
    this.deferredError = ''
    this.cutOff = false
    this.utterance++
    this.listenSince = now
  }

  partial(text: string): void {
    if (this.mode === 'listening') this.transcript = text
    else if (this.mode === 'transcribing') this.question = text // the live STT's last words after release
  }

  stop(send: boolean, now: number): void {
    if (this.mode !== 'listening') return
    if (this.deferredError) return this.fail(this.deferredError)
    if (send) {
      this.mode = 'transcribing'
      this.question = this.transcript
      this.askedAt = now
      this.transcribing = this.utterance
      this.screen = 'ours' // you just tapped here
      return
    }
    const awaited = this.awaiting === undefined ? -1 : this.indexOf(this.awaiting)
    if (awaited >= 0) return this.show(awaited, 0)
    if (this.before === 'waiting' || this.before === 'transcribing') { this.mode = this.before; return }
    const newest = this.newestUnseen()
    if (newest >= 0) return this.show(newest, 0)
    if (this.before === 'reply' && this.replies[this.view]) return this.show(this.view, this.page)
    this.mode = this.before === 'stopped' ? 'stopped' : 'idle'
  }

  /**
   * The relay holds a final transcript. Returns false when it should be dropped: you backed out of
   * it, or you are already recording or waiting for a newer one.
   */
  hold(id: string, text: string, utterance: number, now: number): boolean {
    this.dropNextSent = false // this is that question
    if (utterance !== this.transcribing) return false
    this.transcribing = undefined
    if (this.mode === 'listening') {
      // Nothing is left to go back to, except an even older question that is still with the Bot.
      if (this.before === 'transcribing') {
        this.before = this.awaiting === undefined ? 'idle' : 'waiting'
        this.question = this.questions.get(this.awaiting ?? '') ?? ''
      }
      return false
    }
    this.questions.set(id, text)
    this.question = text
    this.held = { id, since: now, drawFrom: now }
    this.mode = 'confirm'
    return true
  }

  /** The glasses finished drawing the held question: the two seconds start now. */
  confirmShown(id: string, now: number): void {
    if (this.held?.id === id) this.held.shownAt ??= now
  }

  /** Several times a second while a question is held. Returns what to tell the relay, once. */
  confirmTick(now: number, lateText = ''): HeldAnswer | undefined {
    const h = this.held
    if (!h) return undefined
    if (now - h.since > HOLD_MAX_MS) return this.stopHeld(lateText, now)
    const due = (h.shownAt ?? h.drawFrom + SHOW_MAX_MS) + WINDOW_MS
    if (this.screen !== 'ours' || now < due) return undefined
    if (now > due + LATE_MS) return this.stopHeld(lateText, now)
    this.held = undefined
    this.awaiting = h.id
    this.askedAt = now
    this.mode = 'waiting'
    return { type: 'confirm', msg_id: h.id }
  }

  /** Swipe, double tap or "Cancel / back" in the window. Returns undefined when there is nothing to stop. */
  stopHeld(text: string, now: number): HeldAnswer | undefined {
    const h = this.held
    if (!h) return undefined
    this.notSent(text)
    this.stoppedAt = now
    return { type: 'drop', msg_id: h.id }
  }

  /** FOREGROUND_ENTER: the system menu opened over us, or you came back to the app. */
  screenEntered(now: number): void {
    const back = this.screen === 'away'
    this.screen = back ? 'ours' : 'menu'
    // Back in the app: the text is drawn again, and the two seconds start when that is done.
    if (this.held && back) { this.held.drawFrom = now; this.held.shownAt = undefined }
  }

  /** FOREGROUND_EXIT: the menu closed (the two seconds start again), or you left the app (not sent). */
  screenExited(now: number, text = ''): HeldAnswer | undefined {
    const menuClosed = this.screen === 'menu'
    this.screen = menuClosed ? 'ours' : 'away'
    if (!menuClosed) return this.stopHeld(text, now)
    if (this.held) this.held.shownAt = now
    return undefined
  }

  /** The app was closed. */
  closed(now: number, text = ''): HeldAnswer | undefined {
    this.screen = 'away'
    return this.stopHeld(text, now)
  }

  /** The relay did not send the question we confirmed: too late, or it no longer has it. */
  expired(id: string, text: string): void {
    if (this.awaiting !== id) return
    this.awaiting = undefined
    if (this.mode === 'listening') {
      if (this.before !== 'transcribing') { this.before = 'stopped'; this.errorText = text }
    } else if (this.mode !== 'transcribing' && this.mode !== 'confirm') this.notSent(text)
  }

  private notSent(text: string): void {
    this.held = undefined
    this.mode = 'stopped'
    this.errorText = text
  }

  sent(id: string, text: string): void {
    this.questions.set(id, text)
    if (this.dropNextSent) {
      this.dropNextSent = false
      this.dropped.add(id)
      return
    }
    this.awaiting = id
    this.question = text
    if (this.mode === 'transcribing') this.mode = 'waiting'
    else if (this.mode === 'listening') this.before = 'waiting'
  }

  /** Returns false when we already have exactly this reply: nothing changed, so leave the screen alone. */
  reply(id: string, text: string, question = '', at?: number): boolean {
    let index = this.indexOf(id)
    if (this.replies[index]?.text === text) return false
    this.sleeping = false // news, even a follow-up in place or a "+1 new": light the screen
    const isAwaited = id === this.awaiting || (this.cutOff && index < 0 && !this.questions.has(id))
    if (index >= 0) this.replies[index] = { ...this.replies[index], text }
    else {
      this.replies.push({ id, question: this.questions.get(id) ?? question, text, ...(at === undefined ? {} : { at }) })
      if (this.replies.length > MAX_REPLIES) {
        const dropped = this.replies.shift()!
        this.unseen.delete(dropped.id)
        this.view--
        if (this.view < 0 && this.mode === 'reply') { this.view = 0; this.page = 0 }
      }
      index = this.replies.length - 1
    }

    const reading = this.mode === 'reply' && this.view === index
    if (reading) return true // updated in place; keep the page
    const busy = this.dropped.has(id) || this.mode === 'listening' || this.mode === 'transcribing'
      || this.mode === 'confirm' || (this.mode === 'waiting' && !isAwaited)
      || (this.mode === 'reply' && !isAwaited)
    if (busy) {
      this.unseen.add(id)
      return true
    }
    if (isAwaited) { this.awaiting = undefined; this.cutOff = false }
    this.show(index, 0)
    return true
  }

  /**
   * Double tap (or the menu's "Cancel / back") when not recording: step back.
   * Waiting/transcribing -> stop waiting, back to the reply you were reading or Ready.
   * Reply/error/not sent -> Ready. (A held question is stopped with stopHeld, not here.)
   * Ready -> returns true: this is the main screen, and the caller should exit (Even Hub rule:
   * a double tap on the main screen exits). The menu item ignores that and never exits.
   */
  back(): boolean {
    if (this.mode === 'idle') return true
    this.cutOff = false
    if (this.mode === 'transcribing') { this.dropNextSent = true; this.transcribing = undefined }
    if (this.mode === 'waiting' && this.awaiting) this.dropped.add(this.awaiting)
    if (this.mode === 'transcribing' || this.mode === 'waiting') {
      this.awaiting = undefined
      if (this.before === 'reply' && this.replies[this.view]) { this.show(this.view, this.page); return false }
    }
    if (this.mode !== 'listening') this.mode = 'idle'
    return false
  }

  /** A relay "status" message. "listening"/"finalizing" are progress; anything else ends the turn. */
  status(text: string): void {
    if (text === 'listening' || text === 'finalizing') return
    if (this.mode === 'listening') { this.deferredError = text; return }
    if (this.mode === 'confirm') { this.awaiting = undefined; return } // about an older question
    this.fail(text)
  }

  /** A relay "error". Returns true when the recording should be stopped. */
  error(message: string, now: number): boolean {
    if (this.mode === 'listening') {
      if (now - this.listenSince < START_ERROR_MS) { this.fail(message); return true }
      this.deferredError = message
      return false
    }
    if (this.mode === 'confirm') { this.awaiting = undefined; return false } // about an older question
    this.fail(message)
    return false
  }

  fail(text: string): void {
    this.mode = 'error'
    this.errorText = text
    this.awaiting = undefined
    this.deferredError = ''
  }

  /**
   * The relay connection dropped (also called for every failed retry). Returns true when the
   * recording should be stopped: the relay drops a half-sent utterance. It also drops a held question;
   * heldText says so.
   */
  linkLost(text: string, heldText = text): boolean {
    this.transcribing = undefined // its transcript goes only to the connection that asked
    this.dropNextSent = false // a "sent" goes only to the connection that asked, so it will not come now
    if (this.awaiting !== undefined && this.indexOf(this.awaiting) >= 0) this.awaiting = undefined // already here
    this.lostAwaiting = this.awaiting
    if (this.held) { this.notSent(heldText); return false }
    const recording = this.mode === 'listening'
    if (this.mode === 'transcribing' || (recording && this.before === 'transcribing')) this.cutOff = true
    if (!recording && this.mode !== 'transcribing') return false
    this.fail(text)
    this.awaiting = this.lostAwaiting // an earlier question's answer can still come, and should show
    return recording
  }

  /** Once a second. Ends a wait that a lost link may have made endless; returns true when it did. */
  giveUp(now: number, text: string): boolean {
    if (this.awaiting === undefined || this.awaiting !== this.lostAwaiting) return false
    if (this.mode === 'listening' || this.mode === 'transcribing' || now - this.askedAt < LOST_WAIT_MS) return false
    if (this.mode === 'waiting') this.fail(text)
    this.awaiting = undefined
    return true
  }

  /** Swipe: dir 1 = down/forward, -1 = up/back. Pages first, then neighbouring replies. */
  scroll(dir: number, pagesOf: (r: Reply) => number, now = Infinity): void {
    if (this.mode === 'stopped' && now - this.stoppedAt < STOP_GUARD_MS) return
    if (this.mode === 'listening' || this.mode === 'confirm' || this.replies.length === 0) return
    if (this.mode !== 'reply') return this.show(this.replies.length - 1, 0)
    const pages = pagesOf(this.replies[this.view])
    if (dir > 0 && this.page < pages - 1) this.page++
    else if (dir < 0 && this.page > 0) this.page--
    else if (dir > 0 && this.view < this.replies.length - 1) this.show(this.view + 1, 0)
    else if (dir < 0 && this.view > 0) this.show(this.view - 1, pagesOf(this.replies[this.view - 1]) - 1)
  }

  /** mic: the level bars (meter.ts), shown only while recording. */
  statusLine(now: number, o: { connected: boolean; pages: number; mic?: string }): string {
    const secs = (from: number) => Math.max(0, Math.floor((now - from) / 1000))
    let line: string
    switch (this.mode) {
      case 'listening': {
        const s = secs(this.listenSince)
        line = `● REC ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
        if (o.mic) line += ` ${o.mic}`
        break
      }
      case 'transcribing': line = `▷ Transcribing ${secs(this.askedAt)}s`; break
      case 'confirm': line = '▷ Sending · swipe to stop'; break
      case 'waiting':
        line = o.connected ? `▷ Bot thinking ${secs(this.askedAt)}s` : `x Relay offline · waiting ${secs(this.askedAt)}s`
        break
      case 'reply': {
        line = '■ Reply'
        if (this.replies.length > 1) line += ` ${this.view + 1}/${this.replies.length}`
        if (o.pages > 1) line += ` · page ${this.page + 1}/${o.pages}`
        if (this.awaiting) line += ` · Bot ${secs(this.askedAt)}s`
        break
      }
      case 'error': line = '! Error'; break
      case 'stopped': line = 'x Not sent'; break
      default: line = o.connected ? '○ Ready' : 'x Relay offline'
    }
    if (this.unseen.size) line += ` · +${this.unseen.size} new`
    return line
  }

  /** `wake` is the wake phrase while the wake word is on; the Ready screen mentions it. */
  hint(pages: number, wake?: string): string {
    switch (this.mode) {
      case 'listening': return 'tap: send · double tap/menu: cancel'
      case 'transcribing':
      case 'waiting': return 'tap: ask again · double tap/menu: stop'
      case 'confirm': return 'swipe or double tap/menu: stop'
      case 'reply': return pages > 1 || this.replies.length > 1 ? 'swipe: read · tap: talk · double tap/menu: back' : 'tap: talk · double tap/menu: back'
      case 'stopped':
      case 'error': return 'tap: talk · double tap/menu: back'
      default: return `${wake ? `say ${wake} · ` : ''}tap: talk${this.replies.length ? ' · swipe: history' : ''} · double tap: exit`
    }
  }

  private show(index: number, page: number): void {
    this.mode = 'reply'
    this.view = index
    this.page = Math.max(0, page)
    this.unseen.delete(this.replies[index].id)
  }

  private indexOf(id: string): number {
    return this.replies.findIndex(r => r.id === id)
  }

  private newestUnseen(): number {
    for (let i = this.replies.length - 1; i >= 0; i--) if (this.unseen.has(this.replies[i].id)) return i
    return -1
  }
}
