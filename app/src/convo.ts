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
//
// Pure state: no SDK, no DOM. Times are passed in so tests can control them.

export type Mode = 'idle' | 'listening' | 'transcribing' | 'waiting' | 'reply' | 'error'
export interface Reply { id: string; question: string; text: string }

/** What a history entry shows: your question, then the Bot's answer. */
export function replyBody(r: Reply): string {
  return r.question ? `คุณ: ${r.question}\n\n${r.text}` : r.text
}

export const MAX_REPLIES = 50 // chat history kept (and saved) for scrolling back
const START_ERROR_MS = 3000 // an error this soon after "start" means the live STT could not open
export const SLEEP_AFTER_MS = 60_000 // a reply stays lit this long after it arrives or after your last touch

export class Conversation {
  mode: Mode = 'idle'
  transcript = '' // live words while recording
  question = '' // the question in flight (transcribing / waiting)
  awaiting: string | undefined // msg_id whose reply we are waiting for
  replies: Reply[] = [] // oldest first
  page = 0
  errorText = ''

  private view = -1 // index into replies shown in 'reply' mode
  private before: Mode = 'idle' // where a cancelled recording returns to
  private deferredError = ''
  private unseen = new Set<string>()
  private questions = new Map<string, string>()
  private listenSince = 0
  private askedAt = 0
  private dropped = new Set<string>() // questions the user backed out of: answers are kept, never pushed on screen
  private dropNextSent = false // backed out before the relay said which msg_id the question got
  private sleeping = false
  private lastActivity = 0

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
      return
    }
    const awaited = this.awaiting === undefined ? -1 : this.indexOf(this.awaiting)
    if (awaited >= 0) return this.show(awaited, 0)
    if (this.before === 'waiting' || this.before === 'transcribing') { this.mode = this.before; return }
    const newest = this.newestUnseen()
    if (newest >= 0) return this.show(newest, 0)
    if (this.before === 'reply' && this.replies[this.view]) return this.show(this.view, this.page)
    this.mode = 'idle'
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

  reply(id: string, text: string): void {
    this.sleeping = false // news, even a follow-up in place or a "+1 new": light the screen
    let index = this.indexOf(id)
    if (index >= 0) this.replies[index] = { ...this.replies[index], text }
    else {
      this.replies.push({ id, question: this.questions.get(id) ?? '', text })
      if (this.replies.length > MAX_REPLIES) {
        const dropped = this.replies.shift()!
        this.unseen.delete(dropped.id)
        this.view--
        if (this.view < 0 && this.mode === 'reply') { this.view = 0; this.page = 0 }
      }
      index = this.replies.length - 1
    }

    const isAwaited = id === this.awaiting
    const reading = this.mode === 'reply' && this.view === index
    if (reading) return // updated in place; keep the page
    const busy = this.dropped.has(id) || this.mode === 'listening' || this.mode === 'transcribing'
      || (this.mode === 'waiting' && !isAwaited)
      || (this.mode === 'reply' && !isAwaited)
    if (busy) {
      this.unseen.add(id)
      return
    }
    if (isAwaited) this.awaiting = undefined
    this.show(index, 0)
  }

  /**
   * Double tap (or the menu's "Cancel / back") when not recording: step back.
   * Waiting/transcribing -> stop waiting, back to the reply you were reading or Ready.
   * Reply/error -> Ready.
   * Ready -> returns true: this is the main screen, and the caller should exit (Even Hub rule:
   * a double tap on the main screen exits). The menu item ignores that and never exits.
   */
  back(): boolean {
    if (this.mode === 'idle') return true
    if (this.mode === 'transcribing') this.dropNextSent = true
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
    this.fail(text)
  }

  /** A relay "error". Returns true when the recording should be stopped. */
  error(message: string, now: number): boolean {
    if (this.mode === 'listening') {
      if (now - this.listenSince < START_ERROR_MS) { this.fail(message); return true }
      this.deferredError = message
      return false
    }
    this.fail(message)
    return false
  }

  fail(text: string): void {
    this.mode = 'error'
    this.errorText = text
    this.awaiting = undefined
    this.deferredError = ''
  }

  /** Swipe: dir 1 = down/forward, -1 = up/back. Pages first, then neighbouring replies. */
  scroll(dir: number, pagesOf: (r: Reply) => number): void {
    if (this.mode === 'listening' || this.replies.length === 0) return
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
      case 'waiting': line = `▷ Bot thinking ${secs(this.askedAt)}s`; break
      case 'reply': {
        line = '■ Reply'
        if (this.replies.length > 1) line += ` ${this.view + 1}/${this.replies.length}`
        if (o.pages > 1) line += ` · page ${this.page + 1}/${o.pages}`
        if (this.awaiting) line += ` · Bot ${secs(this.askedAt)}s`
        break
      }
      case 'error': line = '! Error'; break
      default: line = o.connected ? '○ Ready' : 'x Relay offline'
    }
    if (this.unseen.size) line += ` · +${this.unseen.size} new`
    return line
  }

  hint(pages: number): string {
    switch (this.mode) {
      case 'listening': return 'tap: send · double tap/menu: cancel'
      case 'transcribing':
      case 'waiting': return 'tap: ask again · double tap/menu: stop'
      case 'reply': return pages > 1 || this.replies.length > 1 ? 'swipe: read · tap: talk · double tap/menu: back' : 'tap: talk · double tap/menu: back'
      case 'error': return 'tap: talk · double tap/menu: back'
      default: return this.replies.length ? 'tap: talk · swipe: history · double tap: exit' : 'tap: talk · double tap: exit'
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
