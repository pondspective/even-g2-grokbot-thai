// Saves the chat history (what you asked and what the Bot answered) so it survives leaving the app.
// Pure: main.ts passes the string to and from the bridge's local storage.

import { MAX_REPLIES, type Reply } from './convo.ts'

export function serializeHistory(replies: Reply[]): string {
  return JSON.stringify(replies.slice(-MAX_REPLIES))
}

/** Never throws: corrupt or missing storage is an empty history, and bad entries are skipped. */
export function parseHistory(raw: string | null | undefined): Reply[] {
  if (!raw) return []
  let data: unknown
  try { data = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(data)) return []
  const out: Reply[] = []
  for (const x of data) {
    if (!x || typeof x !== 'object') continue
    const { id, question, text, at } = x as Record<string, unknown>
    if (typeof id !== 'string' || typeof text !== 'string') continue
    out.push({ id, question: typeof question === 'string' ? question : '', text, ...(isTime(at) ? { at } : {}) })
  }
  return out.slice(-MAX_REPLIES)
}

const isTime = (at: unknown): at is number => typeof at === 'number' && at > 0 && !Number.isNaN(new Date(at).getTime())

export interface DayGroup { label: string; replies: Reply[] }

/** For the History page: oldest first, by local day. Chats from before times were saved come first, as "Earlier". */
export function groupByDay(replies: Reply[], now: number): DayGroup[] {
  const undated = replies.filter(r => r.at === undefined)
  const out: DayGroup[] = undated.length ? [{ label: 'Earlier', replies: undated }] : []
  for (const r of replies) {
    if (r.at === undefined) continue
    const label = dayLabel(new Date(r.at), new Date(now))
    const last = out[out.length - 1]
    if (last?.label === label) last.replies.push(r)
    else out.push({ label, replies: [r] })
  }
  return out
}

function dayLabel(d: Date, now: Date): string {
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (d.toDateString() === now.toDateString()) return 'Today'
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'
  const part = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString('en-GB', o)
  const year = d.getFullYear() === now.getFullYear() ? '' : ` ${d.getFullYear()}`
  return `${part({ weekday: 'short' })} ${d.getDate()} ${part({ month: 'short' })}${year}`
}

export function clock(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
