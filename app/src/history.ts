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
    const { id, question, text } = x as Record<string, unknown>
    if (typeof id !== 'string' || typeof text !== 'string') continue
    out.push({ id, question: typeof question === 'string' ? question : '', text })
  }
  return out.slice(-MAX_REPLIES)
}
