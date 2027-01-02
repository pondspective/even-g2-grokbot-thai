// What the phone's home page says: one status line, plus a notice for each thing that needs you.
// The details live in Settings, so a problem must surface here or nobody would see it.

/** The Settings group a notice opens. Same as the ids in index.html. */
export type Group = 'set-voice' | 'set-stt' | 'set-glasses' | 'set-connection' | 'set-diagnostics'

export interface HomeState {
  setUp: boolean // there is a relay URL and a token
  link: 'connecting' | 'on' | 'off'
  wake: 'off' | 'loading' | 'listening' | 'problem'
  wakeLabel: string
  onlyMe: boolean
  voiceprint: boolean
  relayMatches: boolean | undefined // undefined: not connected, so not known
  fellBack: boolean // the last transcript came from another engine than the chosen one
  noFinal: boolean // live text is off and there is no final pass: nothing transcribes
  glassesFailed: boolean // the page on the glasses could not be made
  unsaved: boolean // edited settings that wait for "Save and restart"
  fatal: string
}

export interface Notice { text: string; opens: Group }

export const HOME_START: HomeState = {
  setUp: true, link: 'connecting', wake: 'off', wakeLabel: '', onlyMe: false, voiceprint: false,
  relayMatches: undefined, fellBack: false, noFinal: false, glassesFailed: false, unsaved: false, fatal: '',
}

export function statusText(s: HomeState): string {
  if (s.fatal) return 'Stopped'
  if (!s.setUp) return 'Not set up'
  return s.link === 'on' ? 'Connected' : s.link === 'off' ? 'Not connected' : 'Connecting…'
}

/** How to ask a question right now; '' when you can't. */
export function hintText(s: HomeState): string {
  if (s.fatal || !s.setUp || s.link !== 'on') return ''
  return s.wake === 'listening' ? `Say “${s.wakeLabel}” or tap` : 'Tap to talk'
}

/** Most urgent first. */
export function notices(s: HomeState): Notice[] {
  const out: Notice[] = []
  const add = (on: boolean, text: string, opens: Group) => { if (on) out.push({ text, opens }) }
  add(!!s.fatal, `The app stopped: ${s.fatal}`, 'set-diagnostics')
  add(!s.setUp, 'Add your relay URL and token to start.', 'set-connection')
  add(s.setUp && s.link === 'off', 'The relay is not answering. Still trying.', 'set-connection')
  add(s.unsaved, 'Some settings are not saved yet.', 'set-glasses')
  add(s.glassesFailed, 'Nothing shows on the glasses. Check they are connected, or set Display to Text.', 'set-glasses')
  add(s.noFinal, 'Nothing can transcribe: live text is off and there is no final engine.', 'set-stt')
  add(s.fellBack, 'Your transcription engine failed last time, so a backup was used.', 'set-stt')
  add(s.wake === 'problem', 'The wake word is not listening. Tap to talk still works.', 'set-diagnostics')
  add(s.onlyMe && s.relayMatches === false, 'This relay cannot match voices, so other people are muted less reliably.', 'set-voice')
  add(s.onlyMe && !s.voiceprint && s.relayMatches !== false, 'Record a voice sample so “Only my voice” works well.', 'set-voice')
  return out
}
