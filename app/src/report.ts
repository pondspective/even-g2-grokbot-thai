// The text behind "Copy log": what is needed to look into a bug, without the relay token or the voiceprint.
import type { Settings } from './settings'

/** More than the page shows, so the start of a problem is still there. */
export const KEEP_LINES = 500

export function buildReport(o: {
  version: string
  at: Date
  agent: string
  state: string[] // what the phone page says now
  settings: Settings | undefined // undefined: it stopped before they were read
  lines: readonly string[] // newest first
}): string {
  const { settings: s } = o
  const on = (b: boolean) => (b ? 'on' : 'off')
  const text = [
    `Grok Bot TH ${o.version}, ${o.at.toISOString()}`,
    o.agent,
    ...o.state.filter(Boolean),
    s
      ? `settings: relay ${s.relayUrl.split('?')[0] || 'none'}, token ${s.token ? 'set' : 'none'}, display ${s.display}, mic ${s.mic}, `
        + `wake word ${on(s.wakeWord)}, final ${s.stt || 'default'}, live ${s.live || 'default'}, only my voice ${on(s.onlyMe)}, `
        + `voice sample ${s.voiceprint ? 'yes' : 'no'}, strictness ${s.voiceMin}, time to stop ${on(s.confirm)}`
      : 'settings: not read yet',
    '',
    'log, newest first:',
    ...o.lines,
  ].join('\n')
  return redact(text, [s?.token, s?.voiceprint])
}

/** An error message can quote the relay address with its token, as typed or URL-encoded. */
function redact(text: string, secrets: Array<string | undefined>): string {
  let out = text.replace(/([?&]token=)[^\s&"']+/g, '$1[removed]')
  for (const secret of secrets) {
    if (!secret) continue
    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      // A very short token (the local "dev") would also hit ordinary words.
      if (form.length >= 8) out = out.replaceAll(form, '[removed]')
    }
  }
  return out
}
