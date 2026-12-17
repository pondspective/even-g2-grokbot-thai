// Which bot answers: picked on the phone's home page per question, or the relay's BOT_MODE when none is picked.
// The relay lists the bots it has keys for in its ready message; a pick it lacks falls back to its default.

export type BotPick = '' | 'grokchat' | 'claude' | 'grokbot' | 'xai' // '' = relay default
export type Bots = Record<string, boolean>

const ORDER = ['grokchat', 'claude', 'grokbot', 'xai'] as const
const NAMES: Record<string, string> = {
  grokchat: 'Grok Bot chat',
  claude: 'Claude',
  grokbot: 'Grok Bot routine',
  xai: 'Plain Grok',
}

export const botName = (k?: string): string => (k ? NAMES[k] ?? k : '?')

/** The bot the next question goes to. A relay that does not list bots (older version) ignores the pick. */
export function effectiveBot(pick: BotPick, bots: Bots | undefined, relayDefault?: string): string | undefined {
  return pick && bots?.[pick] ? pick : relayDefault
}

export interface BotOption { value: BotPick; label: string; disabled: boolean }

/** Dropdown entries. Before the relay has said which bots it has, everything is enabled. */
export function botOptions(bots: Bots | undefined, relayDefault: string | undefined): BotOption[] {
  return [
    { value: '', label: relayDefault ? `Relay default (${botName(relayDefault)})` : 'Relay default', disabled: false },
    ...ORDER.map(value => {
      const off = bots !== undefined && !bots[value]
      return { value, label: off ? `${botName(value)} (not set up on the relay)` : botName(value), disabled: off }
    }),
  ]
}

/** The message that starts one question, with the phone's engine and bot picks when set. */
export function startMessage(stt: string, bot: string): { type: 'start'; final_stt?: string; bot?: string } {
  return { type: 'start', ...(stt ? { final_stt: stt } : {}), ...(bot ? { bot } : {}) }
}
