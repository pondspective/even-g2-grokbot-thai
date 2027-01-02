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
  wakeWord: boolean // keep the mic open and listen for "Hey Jarvis" while the app is showing
  stt: FinalStt // final-pass engine; '' = relay default
  live: LiveStt
  onlyMe: boolean // mute other people: by voice when there is a sample, else by speaker tag (mute.ts)
  voiceprint: string // made by the relay from a voice sample, kept only here; '' = none
  voiceMin: number // how alike speech must sound to pass, 0 to 1
  confirm: boolean // show each question for two seconds, with a way to stop it, before it goes to the Bot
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

/** Off unless it was saved as on. */
export function asConfirm(v: unknown): boolean {
  return v === true
}

/** Same default as the relay (voice.py says where it comes from). */
export const VOICE_MIN = 0.27

export function asVoiceMin(v: unknown): number {
  return typeof v === 'number' && v > 0 && v < 1 ? v : VOICE_MIN
}

export function asVoiceprint(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

type VoiceSettings = Pick<Settings, 'onlyMe' | 'voiceprint' | 'voiceMin'>

/** The relay checks the voice, so the phone sends the original audio and does not mute by tag. */
export function matchesVoice(s: Partial<VoiceSettings>, relayMatches: boolean): boolean {
  return relayMatches && s.onlyMe === true && !!s.voiceprint
}

/**
 * What the phone sends to begin an utterance. Omitted engines stay on the relay default.
 * hold: the recording's number, and whether this relay can hold a question. One that cannot sends it
 * at once, so the app must not ask (or show a way to stop it).
 */
export function startMessage(
  s: Pick<Settings, 'stt' | 'live'> & Partial<VoiceSettings> & Partial<Pick<Settings, 'confirm'>>,
  relayMatches = false,
  hold: { utt: number; relayHolds: boolean } = { utt: 0, relayHolds: false },
): {
  type: 'start'
  final_stt?: FinalStt
  live_stt?: LiveStt
  voiceprint?: string
  voice_min?: number
  confirm?: true
  utt?: number
} {
  const stt = asFinal(s.stt)
  const live = asLive(s.live)
  return {
    type: 'start',
    ...(stt ? { final_stt: stt } : {}),
    ...(live ? { live_stt: live } : {}),
    ...(matchesVoice(s, relayMatches) ? { voiceprint: s.voiceprint, voice_min: asVoiceMin(s.voiceMin) } : {}),
    ...(s.confirm && hold.relayHolds ? { confirm: true as const, utt: hold.utt } : {}),
  }
}
