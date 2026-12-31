// Phone-side settings that are saved on the glasses (bridge local storage) and sent to the relay.
// The streaming model and the final-pass engine apply on the next utterance; they do not need a restart.

export type DisplayMode = 'image' | 'text'
export type FinalStt = '' | 'mai' | 'paxa' | 'gpt' | 'grok'
/** '' keeps the relay's LIVE_STT. 'off' skips live text and uses the final pass only. */
export type LiveStt = '' | 'grok' | 'mai' | 'off'

export interface Settings {
  relayUrl: string
  token: string
  display: DisplayMode
  mic: 'glasses' | 'phone'
  stt: FinalStt // final-pass engine; '' = relay default
  live: LiveStt
  onlyMe: boolean // mute other people (mute.ts)
}

const FINALS: readonly FinalStt[] = ['', 'mai', 'paxa', 'gpt', 'grok']
const LIVES: readonly LiveStt[] = ['', 'grok', 'mai', 'off']

export function asFinal(v: unknown): FinalStt {
  return (FINALS as readonly unknown[]).includes(v) ? v as FinalStt : ''
}

export function asLive(v: unknown): LiveStt {
  return (LIVES as readonly unknown[]).includes(v) ? v as LiveStt : ''
}

/** Off unless it was saved as on. */
export function asOnlyMe(v: unknown): boolean {
  return v === true
}

/** What the phone sends to begin an utterance. Omitted engines stay on the relay default. */
export function startMessage(s: Pick<Settings, 'stt' | 'live'>): {
  type: 'start'
  final_stt?: FinalStt
  live_stt?: LiveStt
} {
  const stt = asFinal(s.stt)
  const live = asLive(s.live)
  return {
    type: 'start',
    ...(stt ? { final_stt: stt } : {}),
    ...(live ? { live_stt: live } : {}),
  }
}
