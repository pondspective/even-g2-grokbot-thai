// Even G2 <-> Grok Bot, Thai first.
//
// Tap (or press and hold) on the glasses: listen. Tap again (or let go): send.
// The relay transcribes Thai with Grok STT, gives it to your Grok Bot, and the
// Bot's answer comes back here. Swipe to page through it (and back to earlier
// replies). Double tap cancels or goes back, and on the main screen exits (the glasses ask first).
// "Cancel / back" in the system menu (tap then long press) cancels or goes back too, for when a
// system shortcut owns double tap. "Close" in that menu always exits.
// With "Time to stop a question" on, swipe, double tap or "Cancel / back" stops it for two seconds before it is sent.
// What is on screen, and when a reply may take over, lives in convo.ts.

import {
  AudioInputSource,
  CreateStartUpPageContainer,
  type EvenAppBridge,
  type EvenHubEvent,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  MenuContainerProperty,
  MenuItemProperty,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import {
  BODY_Y, FOOTER_H, HEADER_H, LINES_PER_PAGE, SCREEN_H, SCREEN_W, TILE_H, TILE_W, type ScreenModel,
  loadFonts, paginate, renderGray, samePixels, splitTiles, wrapText,
} from './render'
import { HOME_START, hintText, notices, statusText, type Group, type HomeState } from './home'
import { KEEP_LINES, buildReport } from './report'
import { version } from '../app.json'
import { RelayClient, type RelayMessage } from './relay'
import { Conversation, replyBody, type HeldAnswer, type Reply } from './convo'
import { MicMeter } from './meter'
import { clock, groupByDay, parseHistory, serializeHistory } from './history'
import { LIMIT, createLink } from './link'
import { HandsFree } from './handsfree'
import { MicPolicy } from './micpolicy'
import { WAKE_LABEL } from './wake'
import { type Engine, connectWorkerEngine, createEngine } from './engine'
import { OthersMute } from './mute'
import { SpeakerTags } from './speaker'
import {
  VOICE_MIN, asConfirm, asFinal, asLive, asOnlyMe, asVoiceMin, asVoiceprint, matchesVoice, startMessage, type DisplayMode, type Settings,
} from './settings'

// Every bridge call (drawing, mic, storage, page, exit) goes through this: one at a time, time-limited.
const link = createLink()

// ---------------------------------------------------------------- settings
const DEFAULTS: Settings = {
  relayUrl: import.meta.env.VITE_RELAY_URL ?? '',
  token: import.meta.env.VITE_RELAY_TOKEN ?? '',
  display: (import.meta.env.VITE_DISPLAY_MODE as DisplayMode) ?? 'image',
  mic: 'glasses',
  wakeWord: true,
  stt: '',
  live: '',
  onlyMe: false,
  voiceprint: '',
  voiceMin: VOICE_MIN,
  confirm: false,
}
const CFG_KEY = 'g2grok.settings'
const HISTORY_KEY = 'g2grok.history'
// The Dashboard widget (public/widget/manifest.json) reads the relay token from this key as a plain string.
const WIDGET_TOKEN_KEY = 'g2grok.widgetToken'

/** Keep the widget's copy of the token in step with the settings. Returns false if the bridge refused. */
async function syncWidgetToken(bridge: EvenAppBridge, token: string): Promise<boolean> {
  try {
    if ((await link('read widget token', LIMIT.storage, () => bridge.getLocalStorage(WIDGET_TOKEN_KEY))) === token) return true
    return await link('save widget token', LIMIT.storage, () => bridge.setLocalStorage(WIDGET_TOKEN_KEY, token))
  } catch { return false }
}

async function loadSettings(bridge: EvenAppBridge): Promise<Settings> {
  try {
    const raw = await link('read settings', LIMIT.storage, () => bridge.getLocalStorage(CFG_KEY))
    const merged: Settings = raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS }
    // A stored value the app does not know (or an older build) falls back to the relay default.
    return {
      ...merged, stt: asFinal(merged.stt), live: asLive(merged.live), onlyMe: asOnlyMe(merged.onlyMe),
      voiceprint: asVoiceprint(merged.voiceprint), voiceMin: asVoiceMin(merged.voiceMin),
      confirm: asConfirm(merged.confirm),
    }
  } catch { return { ...DEFAULTS } }
}

// ---------------------------------------------------------------- UI text
// Body text is Thai. The status line and hints (convo.ts) are symbols + short English.
const T = {
  tapToTalk: 'แตะเพื่อพูด หรือกดค้างไว้แล้วพูด',
  speakNow: 'พูดได้เลย…',
  you: 'คุณ: ',
  offline: 'ยังเชื่อมต่อ relay ไม่ได้',
  linkLost: 'การเชื่อมต่อ relay หลุด แตะเพื่อพูดใหม่', // "Relay connection lost, tap to talk again"
  swipeToStop: '» กำลังจะส่ง ปัดเพื่อหยุด', // "About to send, swipe to stop"
  stopped: 'หยุดแล้ว ไม่ได้ส่งคำถามนี้', // "Stopped, this question was not sent"
  tooLate: 'ไม่ได้ส่งคำถามนี้ เพราะช้าเกินไป แตะเพื่อพูดใหม่', // "Not sent, too late, tap to talk again"
  left: 'ไม่ได้ส่งคำถามนี้ เพราะออกจากแอปก่อน', // "Not sent, you left the app first"
  linkLostHeld: 'ไม่ได้ส่งคำถามนี้ เพราะการเชื่อมต่อ relay หลุด แตะเพื่อพูดใหม่', // "Not sent, relay connection lost, tap to talk again"
  noAnswer: 'การเชื่อมต่อเคยหลุดและยังไม่ได้คำตอบ แตะเพื่อถามใหม่', // "... and still no answer, tap to ask again"
  micFailed: 'เปิดไมค์ไม่ได้',
  noRelay: 'ตั้งค่า Relay URL และ token ในแอปบนมือถือก่อน',
}

// ---------------------------------------------------------------- page layouts
const CAPTURE_ID = 1
const HEADER_ID = 2
const BODY_ID = 3
const FOOTER_ID = 4
const TILE_BASE_ID = 10
const TEXT_X = 8 // left edge of the header and footer text

// Our item in the glasses' contextual menu (tap then long press). A double tap can be bound to a
// system shortcut such as Even AI, and then it never reaches us, so the menu gets the same action.
// The OS draws the label in its own font, which drops Thai: keep it English, at most 32 bytes.
const MENU_BACK_ID = 1
// A recording younger than this when the menu opens came from the menu gesture itself (guess, not measured).
const MENU_GESTURE_MS = 1500
// With the wake word on, the mic stays open, so "mic off" no longer marks the end of a recording.
// Keep forwarding this long after a stop so the last syllable still in transit is not cut off (guess, not measured).
const MIC_TAIL_MS = 300
const WORKER_LOAD_MS = 40_000 // loading the wake word models took 9 s on an iPhone (2027-01-01), helper included
const EMBED_HELPERS = 1 // helper workers for the embedding model: on the phone one alone can't keep up
const HOLD_TICK_MS = 200 // how often a held question's two seconds are checked
const appMenu = () => new MenuContainerProperty({
  menuItems: [new MenuItemProperty({ itemName: 'Cancel / back', itemID: MENU_BACK_ID })],
})

// Image mode: native text for the status line and hints, image tiles for the Thai body.
// withZ = false leaves out zOrderIndex, for glasses firmware that predates it.
function imagePage(withZ = true) {
  const z = (n: number) => (withZ ? { zOrderIndex: n } : {})
  const tiles = [0, 1, 2, 3].map(i => new ImageContainerProperty({
    containerID: TILE_BASE_ID + i, containerName: `tile-${i}`,
    xPosition: (i % 2) * TILE_W, yPosition: BODY_Y + Math.floor(i / 2) * TILE_H,
    width: TILE_W, height: TILE_H, ...z(4 + i),
  }))
  return {
    containerTotalNum: 7,
    textObject: [
      // An invisible full-screen text container receives taps and swipes behind everything else.
      new TextContainerProperty({
        containerID: CAPTURE_ID, containerName: 'capture',
        xPosition: 0, yPosition: 0, width: SCREEN_W, height: SCREEN_H,
        borderWidth: 0, paddingLength: 0, content: ' ', isEventCapture: 1, ...z(1),
      }),
      // No padding: any padding leaves less than one firmware-font line, and the glasses draw a
      // scrollbar. The indent comes from xPosition instead, in line with the body text.
      new TextContainerProperty({
        containerID: HEADER_ID, containerName: 'header',
        xPosition: TEXT_X, yPosition: 0, width: SCREEN_W - TEXT_X, height: HEADER_H,
        borderWidth: 0, paddingLength: 0, content: ' ', textColor: 2, ...z(2),
      }),
      new TextContainerProperty({
        containerID: FOOTER_ID, containerName: 'footer',
        xPosition: TEXT_X, yPosition: SCREEN_H - FOOTER_H, width: SCREEN_W - TEXT_X, height: FOOTER_H,
        borderWidth: 0, paddingLength: 0, content: ' ', textColor: 2, ...z(3),
      }),
    ],
    imageObject: tiles,
    menuObject: appMenu(),
  }
}

function textPage(header: string, body: string) {
  return {
    containerTotalNum: 2,
    textObject: [
      new TextContainerProperty({
        containerID: HEADER_ID, containerName: 'header', xPosition: 0, yPosition: 0,
        width: SCREEN_W, height: 36, paddingLength: 6, content: header, textColor: 2,
      }),
      new TextContainerProperty({
        containerID: BODY_ID, containerName: 'body', xPosition: 0, yPosition: 36,
        width: SCREEN_W, height: SCREEN_H - 36, paddingLength: 8, content: body, isEventCapture: 1,
      }),
    ],
    menuObject: appMenu(),
  }
}

// Protobuf drops CLICK_EVENT (value 0), so an input event with no type is a click.
function inputType(e: EvenHubEvent): OsEventTypeList | undefined {
  const inputs = [e.sysEvent, e.textEvent, e.listEvent]
  const explicit = inputs.find(x => x?.eventType !== undefined)
  if (explicit) return explicit.eventType
  return inputs.some(x => x != null) ? OsEventTypeList.CLICK_EVENT : undefined
}

// ---------------------------------------------------------------- STT indicator (phone page)
const STT_NAMES: Record<string, string> = {
  mai: 'MAI-Transcribe-2.5',
  'mai-live': 'MAI-Transcribe-2-Streaming',
  paxa: 'Paxa Transcribe',
  gpt: 'GPT-Transcribe',
  grok: 'Grok STT',
}
const sttName = (k?: string) => (k ? STT_NAMES[k] ?? k : '?')

function liveLabel(k?: string): string {
  if (k === 'off') return 'ปิด'
  if (k === 'mai') return STT_NAMES['mai-live']
  if (!k || k === 'grok') return STT_NAMES.grok
  return sttName(k)
}

function sttIndicator(home: HomePage) {
  const el = document.getElementById('stt')
  let relayLive: string | undefined // streaming model the relay uses when the phone picks nothing
  let relayDefault: string | undefined // final pass the relay uses when the phone picks nothing
  let pick = '' // the phone's final-pass choice, '' = relay default
  let livePick = '' // the phone's streaming-model choice, '' = relay default
  let lastUsed: string | undefined // engine behind the most recent transcript
  let fellBack = false // that engine was not the chosen one
  let connected = false
  const configured = () => pick || relayDefault
  const liveNow = () => livePick || relayLive
  const render = () => {
    const final = configured()
    // Off plus "Grok live text only" has nothing left to transcribe with.
    const noFinal = liveNow() === 'off' && (!final || final === 'grok')
    home.set({ fellBack, noFinal })
    if (!el) return
    if (!connected && !final) { el.textContent = 'STT: ยังไม่เชื่อมต่อ relay'; return }
    const live = liveNow()
    const used = lastUsed
      ? ` · ครั้งล่าสุด: <b>${sttName(lastUsed)}</b>${fellBack ? ' <span class="warn">(สำรอง/fallback)</span>' : ''}`
      : ''
    const offGap = noFinal ? ' <span class="warn">(no final pass)</span>' : ''
    el.innerHTML = `STT สด: <b>${liveLabel(live)}</b> → ฉบับสุดท้าย: <b>${final === 'grok' ? STT_NAMES.grok : sttName(final)}</b>${offGap}${used}`
  }
  return {
    ready(final?: string, liveEngine?: string) { relayDefault = final; relayLive = liveEngine; connected = true; render() },
    pick(value: string) { pick = value; fellBack = false; render() },
    pickLive(value: string) { livePick = value; render() },
    used(engine?: string) {
      const final = configured()
      lastUsed = engine
      fellBack = !!engine && !!final && engine !== final
      render()
    },
    connection(ok: boolean) { connected = ok; render() },
  }
}

// ---------------------------------------------------------------- home page status and notices
type HomePage = ReturnType<typeof homePage>

function homePage() {
  const status = document.getElementById('status')
  const text = document.getElementById('status-text')
  const hint = document.getElementById('hint')
  const list = document.getElementById('notices')
  let state: HomeState = HOME_START
  let shown = '' // rebuild the notices only when they change, so a screen reader doesn't repeat them
  const render = () => {
    if (status) status.dataset.link = state.fatal || !state.setUp || state.link === 'off' ? 'bad' : state.link
    if (text && text.textContent !== statusText(state)) text.textContent = statusText(state)
    if (hint) hint.textContent = hintText(state)
    const all = notices(state)
    const key = JSON.stringify(all)
    if (!list || key === shown) return
    shown = key
    list.replaceChildren(...all.map(n => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'notice'
      const words = document.createElement('span')
      words.textContent = n.text
      b.append(words, 'Open')
      b.addEventListener('click', () => openSettings(n.opens))
      return b
    }))
  }
  return { set(part: Partial<HomeState>) { state = { ...state, ...part }; render() } }
}
const home = homePage()

// ---------------------------------------------------------------- app
async function main() {
  const log = phoneLog()
  let loaded: Settings | undefined
  bindCopyLog(() => loaded)
  window.addEventListener('error', e => log(`uncaught: ${e.message} @ ${e.filename}:${e.lineno}`))
  window.addEventListener('unhandledrejection', e => log(`unhandled rejection: ${e.reason}`))
  log(`page loaded (${navigator.userAgent.slice(0, 80)})`)
  const sttInfo = sttIndicator(home)
  const fontsReady = loadFonts() // in parallel with the bridge; needed before any canvas text
  const bridge = await waitForEvenAppBridge()
  const settings = await loadSettings(bridge)
  loaded = settings
  home.set({
    setUp: !!settings.relayUrl && !!settings.token, wakeLabel: WAKE_LABEL,
    onlyMe: settings.onlyMe, voiceprint: !!settings.voiceprint,
  })
  bindSettingsForm(bridge, settings)
  bindSttPicker(bridge, settings, sttInfo)
  bindLivePicker(bridge, settings, sttInfo)
  bindOnlyMe(bridge, settings)
  const confirmUi = bindConfirm(bridge, settings)
  // Nothing to connect to yet: show the settings menu instead of a bare page.
  if (!settings.relayUrl || !settings.token) openSettings('set-connection')
  // Also covers a token that came from VITE_RELAY_TOKEN and was never saved through the form.
  if (settings.token) void syncWidgetToken(bridge, settings.token).then(ok => { if (!ok) log('widget token not saved') })
  await fontsReady

  const canvas = document.createElement('canvas')
  canvas.width = SCREEN_W
  canvas.height = SCREEN_H
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const preview = document.getElementById('preview')
  preview?.appendChild(canvas) // phone shows what the glasses show
  if (preview) preview.hidden = settings.display === 'text' // the glasses draw the text themselves, so the canvas stays empty

  let relayHolds: boolean | undefined // the relay can hold a question for "swipe to stop"; undefined until it says
  let relayMatches = false // the relay can match voices (voice.py)
  const voiceUi = bindVoice(bridge, settings, {
    ready: () => !!relay?.connected && !listening,
    micHeld: () => micHeld,
    canMatch: () => relayMatches,
    send: m => relay?.sendJson(m) ?? false,
    log,
  })
  const convo = new Conversation()
  let listening = false // recording: audio goes to the relay (convo.mode can already have moved on)
  let listenStartedAt = 0
  // Wake word: set once its models have loaded. While the mic is held, it stays open between
  // recordings and start/stop only switch where the audio goes.
  let handsFree: HandsFree | undefined
  let micHeld = false
  const micPolicy = new MicPolicy()
  const micSource = settings.mic === 'phone' ? AudioInputSource.Phone : AudioInputSource.Glasses
  // Chat history: restored now, saved after every change (see saveHistory), so a slip out of the app loses nothing.
  convo.restore(parseHistory(await link('read history', LIMIT.storage, () => bridge.getLocalStorage(HISTORY_KEY)).catch(() => undefined)))
  const historyUi = bindHistory(() => convo.replies)
  let savedHistory = serializeHistory(convo.replies)
  function saveHistory() {
    const json = serializeHistory(convo.replies)
    if (json === savedHistory) return
    savedHistory = json
    void link('save history', LIMIT.storage, () => bridge.setLocalStorage(HISTORY_KEY, json))
      .then(ok => { if (!ok) { savedHistory = ''; log('history not saved') } }, e => { savedHistory = ''; log(`${e}`) })
  }
  let meter = new MicMeter() // a fresh one per recording
  let speakerTags = new SpeakerTags() // a fresh one per recording
  let othersMute: OthersMute | undefined // same, and only when "Only my voice" is on and the relay is not matching voices

  // Wrapped pages per reply text; a follow-up re-delivers a longer text, so key by text.
  const pageCache = new Map<string, string[][]>()
  function pagesOf(text: string): string[][] {
    let pages = pageCache.get(text)
    if (!pages) {
      if (pageCache.size > 20) pageCache.clear()
      pages = paginate(wrapText(ctx, text, SCREEN_W - 20))
      pageCache.set(text, pages)
    }
    return pages
  }
  const pageCount = (r: Reply) => pagesOf(replyBody(r)).length

  // ---- glasses page
  // Try the layout with z-order first, then without it (older firmware). For each, create the startup
  // page; if one already exists (app reopened or reloaded in the same session), replace it instead.
  const layouts: Array<[string, () => ReturnType<typeof imagePage> | ReturnType<typeof textPage>]> =
    settings.display === 'image'
      ? [['image+z', () => imagePage(true)], ['image', () => imagePage(false)]]
      : [['text', () => textPage('○ Ready', T.tapToTalk)]]
  let pageOk = false
  for (const [name, make] of layouts) {
    const startup = await link('startup page', LIMIT.page, () => bridge.createStartUpPageContainer(new CreateStartUpPageContainer(make())))
      .catch(e => { log(`${e}`); return undefined })
    log(`startup page (${name}): ${startup}`)
    if (startup === StartUpPageCreateResult.success) { pageOk = true; break }
    const rebuilt = await link('rebuild page', LIMIT.page, () => bridge.rebuildPageContainer(new RebuildPageContainer(make())))
      .catch(e => { log(`${e}`); return false })
    log(`rebuild page (${name}): ${rebuilt}`)
    if (rebuilt) { pageOk = true; break }
  }
  home.set({ glassesFailed: !pageOk })
  if (!pageOk) log('glasses page failed: try Display = Text, or check the glasses are connected')

  // ---- drawing: only the newest frame is sent, only text and tiles that changed
  let sentTiles: Array<Uint8Array | undefined> = []
  let sentText = new Map<number, string>()
  let drawing: Promise<void> | undefined

  /** Flicker-free text update, skipped when the glasses already show it. A failure is retried next draw. */
  async function setText(id: number, name: string, content: string) {
    if (sentText.get(id) === content) return
    const ok = await link(`text ${name}`, LIMIT.text, () =>
      bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: id, containerName: name, content })))
      .catch(e => { log(`${e}`); return false })
    if (ok) sentText.set(id, content)
    else { log(`text ${name} failed`); sentText.delete(id) }
  }
  let drawAgain = false
  let drawBody = false // the next frame needs more than the status line

  function model(): { header: string; body: string; lines?: string[]; footer: string } {
    const shown = convo.shown
    const pages = shown ? pagesOf(replyBody(shown)) : []
    const wake = handsFree && micHeld ? WAKE_LABEL : undefined
    const status = {
      header: convo.statusLine(Date.now(), {
        connected: relay?.connected ?? false, pages: Math.max(1, pages.length), mic: meter.bars(Date.now()),
      }),
      footer: convo.hint(pages.length, wake),
    }
    // Text mode has no footer: the Ready line names the wake phrase instead.
    if (wake && settings.display === 'text' && convo.mode === 'idle') status.header += ` · say ${wake}`
    switch (convo.mode) {
      case 'listening': return { ...status, body: convo.transcript || T.speakNow }
      case 'transcribing':
      case 'waiting': return { ...status, body: T.you + convo.question }
      // Also in the big text: on the glasses, a change in the small status line alone went unnoticed.
      case 'confirm': return { ...status, body: `${T.you}${convo.question}\n\n${T.swipeToStop}` }
      case 'stopped': return { ...status, body: `${convo.errorText}\n\n${T.you}${convo.question}` }
      case 'reply': return { ...status, body: '', lines: pages[Math.min(convo.page, pages.length - 1)] ?? [] }
      case 'error': return { ...status, body: convo.errorText }
      default: return { ...status, body: T.tapToTalk }
    }
  }

  async function drawOnce(statusOnly: boolean) {
    const m = model()
    const heldId = convo.heldId // the question in this frame, if it can be stopped
    let failed = false
    const dark = convo.asleep // black emits no light on the G2: as good as display off
    // The header and footer are text, not part of the image tiles, so dark blanks them as well.
    if (dark) { m.header = ' '; m.footer = ' ' }
    // Status line first: it is text, so it lands at once, before any image tile.
    await setText(HEADER_ID, 'header', m.header)
    if (statusOnly) return
    if (settings.display === 'text') {
      const body = dark ? ' ' : m.lines ? m.lines.join('\n') : m.body
      await setText(BODY_ID, 'body', body)
      if (heldId && sentText.get(BODY_ID) === body) convo.confirmShown(heldId, Date.now())
      return
    }
    await setText(FOOTER_ID, 'footer', m.footer)
    let lines = m.lines ?? wrapText(ctx, m.body, SCREEN_W - 20)
    // While listening, keep the newest words in view.
    if (!m.lines && lines.length > LINES_PER_PAGE) lines = lines.slice(-LINES_PER_PAGE)
    const screen: ScreenModel = { header: m.header, lines, footer: m.footer }
    let gray: Uint8Array
    if (dark) {
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, SCREEN_W, SCREEN_H) // the phone preview goes dark too
      gray = new Uint8Array(SCREEN_W * SCREEN_H)
    } else gray = renderGray(ctx, screen)
    const tiles = splitTiles(gray)
    for (let i = 0; i < tiles.length; i++) {
      if (samePixels(sentTiles[i], tiles[i].pixels)) continue
      const res = await link(`tile ${i}`, LIMIT.image, () => bridge.updateImageRawData(new ImageRawDataUpdate({
        containerID: TILE_BASE_ID + i, containerName: `tile-${i}`, imageData: tiles[i].pixels,
      }))).catch(e => `${e}`)
      if (res !== ImageRawDataUpdateResult.success) { log(`tile ${i} failed: ${res}`); sentTiles[i] = undefined; failed = true; continue }
      sentTiles[i] = tiles[i].pixels
    }
    if (heldId && !failed) convo.confirmShown(heldId, Date.now())
  }

  /** statusOnly: skip the body and hints. The mic bars use it, so they never render or retry image tiles. */
  function draw(statusOnly = false): void {
    drawAgain = true
    if (!statusOnly) drawBody = true
    if (drawing) return
    drawing = (async () => {
      while (drawAgain) {
        const headerOnly = !drawBody
        drawAgain = false
        drawBody = false
        try { await drawOnce(headerOnly) } catch (e) { log(`draw error: ${e}`) }
      }
    })().finally(() => { drawing = undefined })
  }

  // ---- relay
  let relay: RelayClient | undefined

  // ---- "swipe to stop": the relay holds the question until we confirm it (convo.ts)
  let holdTimer: ReturnType<typeof setInterval> | undefined
  /** Pass the decision on. A "drop" that gets lost is harmless: without a "confirm" nothing is sent. */
  function answerHeld(a: HeldAnswer | undefined): boolean {
    if (!convo.heldId) clearInterval(holdTimer)
    if (!a) return false
    log(a.type === 'confirm' ? `not stopped, sent: ${convo.question}` : `not sent: ${convo.question}`)
    if (!relay?.sendJson(a) && a.type === 'confirm') convo.expired(a.msg_id, T.linkLostHeld)
    draw()
    return true
  }
  /** Returns true when there was a question to stop, so the gesture has done its job. */
  const stopHeld = () => answerHeld(convo.stopHeld(T.stopped, Date.now()))
  const onRelay = (m: RelayMessage) => {
    switch (m.type) {
      case 'ready':
        sttInfo.ready(m.final_stt, m.live_stt)
        relayMatches = m.voice === true
        relayHolds = m.confirm === true
        confirmUi.relay(relayHolds)
        home.set({ relayMatches })
        voiceUi.render()
        relay?.sendJson({ type: 'last' }) // send again what we may have missed; repeats are ignored below
        break
      case 'partial':
        convo.partial(m.text)
        draw()
        break
      case 'sent':
        sttInfo.used(m.stt ?? 'grok')
        convo.sent(m.msg_id, m.text) // final text (MAI's whole-clip pass, Paxa as 2nd choice)
        log(`sent (${m.stt ?? 'grok'}): ${m.text}`)
        draw()
        break
      case 'hold':
        sttInfo.used(m.stt ?? 'grok')
        if (!convo.hold(m.msg_id, m.text, m.utt, Date.now())) {
          log(`dropped, you had moved on: ${m.text}`)
          relay?.sendJson({ type: 'drop', msg_id: m.msg_id })
          draw()
          break
        }
        clearInterval(holdTimer)
        holdTimer = setInterval(() => answerHeld(convo.confirmTick(Date.now(), T.tooLate)), HOLD_TICK_MS)
        draw()
        break
      case 'expired':
        log(`relay did not send ${m.msg_id}: too late`)
        convo.expired(m.msg_id, T.tooLate)
        draw()
        break
      case 'reply':
        if (!convo.reply(m.msg_id, m.text, m.question, Date.now())) break // already have it; new ones stay off screen while you record
        convo.wake(Date.now()) // lit, and 60 s from now before it goes dark
        saveHistory()
        historyUi.changed()
        log(`reply ${m.msg_id} via ${m.via}${listening ? ' (kept: recording)' : ''}`)
        draw()
        break
      case 'voice':
        log(`voice match (min ${m.min}): kept ${m.kept_ms} ms, dropped ${m.dropped_ms} ms; per 0.5 s: ${m.scores.map(s => s === null ? '-' : s.toFixed(2)).join(' ')}`)
        break
      case 'voiceprint':
        voiceUi.result(m.voiceprint, m.error)
        break
      case 'status':
        convo.status(m.text)
        draw()
        break
      case 'error':
        log(`relay error: ${m.message}`)
        if (convo.error(m.message, Date.now()) && listening) void stopListening(false)
        draw()
        break
    }
  }
  if (settings.relayUrl && settings.token) {
    relay = new RelayClient(settings.relayUrl, settings.token, onRelay, ok => {
      log(ok ? 'relay connected' : 'relay disconnected')
      sttInfo.connection(ok)
      home.set(ok ? { link: 'on' } : { link: 'off', relayMatches: undefined })
      if (!ok) { relayMatches = false; relayHolds = undefined; confirmUi.relay(undefined); voiceUi.linkLost() }
      if (!ok && convo.linkLost(T.linkLost, T.linkLostHeld)) void stopListening(false)
      draw()
    })
    relay.connect()
  } else {
    convo.fail(T.noRelay)
  }

  // Tick the timers on the status line ("● REC 0:07", "▷ Bot thinking 6s"). That is a text update; tiles stay put.
  // A reply left alone for 60 s goes dark (convo.ts).
  setInterval(() => {
    // Ask once more: a relay that still held our old connection may have sent the answer there.
    if (convo.giveUp(Date.now(), T.noAnswer)) { relay?.sendJson({ type: 'last' }); draw(); return }
    if (convo.tick(Date.now())) { log('screen dark: tap or swipe to see the reply again'); draw(); return }
    if (convo.asleep) return
    if (listening || convo.awaiting || convo.mode === 'transcribing' || convo.mode === 'waiting') draw()
  }, 1000)

  // ---- mic
  async function startListening(by: 'tap' | 'wake' = 'tap') {
    if (listening || voiceUi.busy) return
    // Not "send now": the menu gesture is tap then long press, and its tap must not send what you want to stop.
    if (convo.heldId) return
    // Just connected and not known yet whether it can hold a question: do not send one without the window.
    const unknown = settings.confirm && relayHolds === undefined
    if (!relay?.connected || unknown) { convo.fail(T.offline); draw(); return }
    listenStartedAt = Date.now()
    convo.start(listenStartedAt)
    meter = new MicMeter()
    speakerTags = new SpeakerTags()
    othersMute = settings.onlyMe && !matchesVoice(settings, relayMatches) ? new OthersMute() : undefined
    listening = true
    handsFree?.recordingStarted(by === 'wake')
    draw()
    relay.sendJson(startMessage(settings, relayMatches, { utt: convo.utterance, relayHolds: relayHolds === true }))
    if (micHeld) return // already open for the wake word
    const ok = await link('mic on', LIMIT.mic, () => bridge.audioControl(true, micSource))
      .catch(e => { log(`${e}`); return false })
    if (!ok) {
      handsFree?.recordingEnded()
      listening = false
      // A timed-out "on" may still land later: make sure the mic ends up off.
      void link('mic off', LIMIT.mic, () => bridge.audioControl(false)).catch(e => log(`${e}`))
      convo.fail(T.micFailed)
      relay.sendJson({ type: 'cancel' })
      draw()
    }
  }

  let stopping = false
  async function stopListening(send = true) {
    if (!listening || stopping) return
    stopping = true
    handsFree?.recordingEnded()
    // Close the mic first and keep forwarding until it is closed, so the last syllable is not cut off.
    // If closing times out, carry on as if it closed: better than staying stuck on REC.
    // While the wake word holds the mic, it stays open and only the forwarding stops.
    if (!micHeld) await link('mic off', LIMIT.mic, () => bridge.audioControl(false)).catch(e => log(`${e}`))
    else if (send) await new Promise(r => setTimeout(r, MIC_TAIL_MS)) // audio still on its way from the glasses
    listening = false
    stopping = false
    log(`mic level: ${meter.summary()}`)
    log(`speaker tags (frames): ${speakerTags.summary()}`)
    if (othersMute) log(`only my voice: muted ${Math.round(othersMute.mutedMs)} ms`)
    relay?.sendJson({ type: send ? 'stop' : 'cancel' })
    convo.stop(send, Date.now())
    draw()
  }

  // Double tap and the menu's "Cancel / back": cancel the recording, or step back. On the main
  // screen (Ready), a double tap exits, as Even Hub requires; exitMode 1 lets the glasses ask first.
  // The menu item never exits: the system menu already has "Close" right below it.
  function cancelOrBack(from: 'doubleTap' | 'menu') {
    if (listening) { void stopListening(false); return }
    if (stopHeld()) return
    if (convo.back() && from === 'doubleTap') {
      void link('exit prompt', LIMIT.exit, () => bridge.shutDownPageContainer(1))
        .then(ok => log(`exit prompt: ${ok}`), e => log(`${e}`))
      return
    }
    draw()
  }

  // ---- diagnostics: glasses battery, to measure what the always-open mic costs
  let lastBattery = ''
  bridge.onDeviceStatusChanged(s => {
    const b = `battery ${s.batteryLevel ?? '?'}% wearing=${s.isWearing ?? '?'}`
    if (b !== lastBattery) { lastBattery = b; log(b) }
  })

  // ---- wake word ("Hey Jarvis"), on-device. Off in settings: nothing here loads or runs.
  const wakeEl = document.getElementById('wake')
  const wakeStatus = (wake: HomeState['wake'], s: string) => {
    if (wakeEl) wakeEl.textContent = `Wake word: ${s}`
    home.set({ wake })
  }

  /** Open or close the mic the wake word keeps open between recordings. */
  async function holdMic(open: boolean) {
    if (open) {
      if (!handsFree || micHeld) return
      micHeld = true // set first, so a recording starting meanwhile doesn't open the mic a second time
      const ok = await link('mic on (wake word)', LIMIT.mic, () => bridge.audioControl(true, micSource))
        .catch(e => { log(`${e}`); return false })
      if (!ok) {
        micHeld = false
        // A timed-out "on" may still land later: make sure the mic ends up off, as startListening does.
        void link('mic off', LIMIT.mic, () => bridge.audioControl(false)).catch(e => log(`${e}`))
        log('wake word: mic did not open')
        wakeStatus('problem', 'paused: the mic did not open (tries again when the app comes back on screen)')
        draw()
      } else { log('wake: mic open'); wakeStatus('listening', `listening for "${WAKE_LABEL}"`) }
      return
    }
    if (!micHeld) return
    micHeld = false
    if (listening || voiceUi.busy) return // the recording's (or voice sample's) own stop closes it
    await link('mic off (wake word)', LIMIT.mic, () => bridge.audioControl(false)).catch(e => log(`${e}`))
  }

  /** The models in a Web Worker, so they can't starve calls to the glasses; on the page if that fails. */
  async function loadEngine(): Promise<Engine> {
    const base = new URL('./wake/', location.href).href
    try {
      log('wake: loading models in a worker')
      const worker = new Worker(new URL('./wake.worker.ts', import.meta.url), { type: 'module' })
      const engine = await connectWorkerEngine(worker, base, WORKER_LOAD_MS, EMBED_HELPERS)
      log('wake: models loaded (worker)')
      return engine
    } catch (e) {
      log(`wake: worker failed (${e}), loading models on the page`)
      const ort = await import('onnxruntime-web/wasm')
      const engine = await createEngine(base, ort)
      log('wake: models loaded (page)')
      return engine
    }
  }

  async function startHandsFree() {
    wakeStatus('loading', 'loading…')
    try {
      const engine = await loadEngine()
      const r = await engine.probe()
      log(`speed (${r.where}, ${r.cores} cores, ${r.helpers} helper${r.helperError ? ` - helper failed: ${r.helperError}` : ''}): js loop ${r.jsLoopMs} ms, simd ${r.simd}, per 80 ms chunk mel ${r.melMs} + embed ${r.embedMs} + wake ${r.wakeMs} ms, 2 embeds at once ${r.embedPairMs} ms (per 160 ms), vad ${r.vadMs} ms per 32 ms`)
      let lastScore = 0
      handsFree = new HandsFree({
        score: async c => {
          const scores = await engine.score(c)
          lastScore = Math.max(...scores)
          return scores
        },
        speech: c => engine.speech(c),
        resetSpotter: () => engine.resetSpotter(),
        resetSpeech: () => engine.resetSpeech(),
        onWake: () => {
          log(`wake word heard (score ${lastScore.toFixed(2)})`)
          convo.wake(Date.now()) // lights a dark reply screen, like press and hold
          void startListening('wake')
        },
        onEnd: send => {
          log(send ? 'wake recording: you stopped talking, sending' : 'wake recording: nothing said, cancelled')
          void stopListening(send)
        },
        onError: e => {
          log(`wake word stopped: ${e}`)
          wakeStatus('problem', `failed: ${e}`)
          handsFree = undefined
          void holdMic(false)
          draw()
        },
      })
      wakeStatus('listening', `listening for "${WAKE_LABEL}"`)
      draw()
      await holdMic(true)
    } catch (e) {
      log(`wake word failed to load: ${e}`)
      wakeStatus('problem', `failed: ${e}`)
    }
  }

  if (!settings.wakeWord) wakeStatus('off', 'off')
  else if (!pageOk) wakeStatus('off', 'off (no glasses page)')
  else void startHandsFree()
  window.addEventListener('pagehide', () => { if (micHeld) void bridge.audioControl(false) })

  // ---- input
  let lastEventAt = Date.now()
  bridge.onEvenHubEvent(event => {
    if (event.audioEvent) {
      const { audioPcm, speakerRole } = event.audioEvent
      if (voiceUi.recording) { relay?.sendAudio(audioPcm); return } // a voice sample: not for the wake word
      handsFree?.audio(audioPcm, listening)
      if (!listening) return
      relay?.sendAudio(othersMute ? othersMute.filter(speakerRole, audioPcm) : audioPcm)
      // Both measure the original audio: the bars show that the mic works, even while someone is muted.
      speakerTags.push(speakerRole, audioPcm)
      if (meter.push(audioPcm, Date.now())) draw(true)
      return
    }
    // Every non-audio event with the time since the previous one: shows what the glasses send
    // around the system menu, leaving the app and display idle (decides when the wake word mic closes).
    const now = Date.now()
    const t = inputType(event)
    log(`evt ${t === undefined ? 'none' : OsEventTypeList[t] ?? t}${event.menuItemClickEvent ? ` menu-click ${event.menuItemClickEvent.itemID}` : ''} +${now - lastEventAt}ms`)
    lastEventAt = now
    // Opening the menu: FOREGROUND_ENTER -> menuItemClickEvent (if an item is picked) -> FOREGROUND_EXIT.
    if (event.menuItemClickEvent) {
      micPolicy.menuClicked(now)
      if (event.menuItemClickEvent.itemID === MENU_BACK_ID) cancelOrBack('menu')
      return
    }
    const type = inputType(event)
    if (handsFree && type !== undefined) {
      const mic = micPolicy.event(type, now)
      if (mic) void holdMic(mic === 'open')
    }
    // Every touch restarts the 60 s. While the screen is dark, a tap, swipe or double tap only brings
    // the reply back. Press and hold is deliberate, so it wakes and starts talking. Opening the menu wakes too.
    const touch = type === OsEventTypeList.CLICK_EVENT || type === OsEventTypeList.DOUBLE_CLICK_EVENT
      || type === OsEventTypeList.SCROLL_TOP_EVENT || type === OsEventTypeList.SCROLL_BOTTOM_EVENT
    if (touch || type === OsEventTypeList.LONG_PRESS_EVENT || type === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      if (convo.wake(Date.now()) && touch) { log('screen lit'); draw(); return }
    }
    switch (type) {
      case OsEventTypeList.CLICK_EVENT:
        void (listening ? stopListening() : startListening())
        break
      case OsEventTypeList.LONG_PRESS_EVENT:
        void startListening()
        break
      case OsEventTypeList.LONG_PRESS_RELEASE_EVENT:
        void stopListening()
        break
      case OsEventTypeList.SCROLL_BOTTOM_EVENT:
        if (stopHeld()) break
        convo.scroll(1, pageCount, Date.now())
        draw()
        break
      case OsEventTypeList.SCROLL_TOP_EVENT:
        if (stopHeld()) break
        convo.scroll(-1, pageCount, Date.now())
        draw()
        break
      case OsEventTypeList.DOUBLE_CLICK_EVENT:
        cancelOrBack('doubleTap') // may never arrive: a system shortcut (e.g. Even AI) can own double tap
        break
      case OsEventTypeList.FOREGROUND_ENTER_EVENT:
        // Also sent when the menu opens. If its "tap then long press" reached us as a tap or a press,
        // we just opened the mic by mistake: drop that recording silently, so "Cancel / back" steps back.
        if (listening && Date.now() - listenStartedAt < MENU_GESTURE_MS) void stopListening(false)
        convo.screenEntered(Date.now()) // the menu covers a held question, so its two seconds wait
        sentTiles = [] // the glasses may have dropped our pixels and text while we were away
        sentText = new Map()
        draw()
        break
      case OsEventTypeList.FOREGROUND_EXIT_EVENT:
      case OsEventTypeList.ABNORMAL_EXIT_EVENT:
      case OsEventTypeList.SYSTEM_EXIT_EVENT:
        // FOREGROUND_EXIT also comes when the menu closes; the other two always mean the app is gone.
        answerHeld(type === OsEventTypeList.FOREGROUND_EXIT_EVENT
          ? convo.screenExited(Date.now(), T.left) : convo.closed(Date.now(), T.left))
        void stopListening(false)
        void voiceUi.stop(false)
        break
    }
  })

  draw()
  log('ready')
}

// ---------------------------------------------------------------- phone-side page helpers
const logLines: string[] = [] // newest first; longer than what the page shows

function phoneLog(): (s: string) => void {
  const el = document.getElementById('log')
  return (s: string) => {
    console.log('[g2grok]', s)
    // Dev only: also to the dev server's dev-log.txt, which survives a crash (vite.config.ts).
    if (import.meta.env.DEV) void fetch('./__log', { method: 'POST', body: s, keepalive: true }).catch(() => {})
    const line = `${new Date().toLocaleTimeString()} ${s}`
    logLines.unshift(line)
    if (logLines.length > KEEP_LINES) logLines.pop()
    if (el) el.textContent = `${line}\n${el.textContent ?? ''}`.slice(0, 4000)
  }
}

/** "Copy log" in Settings. Bound before anything can fail, so it also works when the app did not start. */
function bindCopyLog(settings: () => Settings | undefined) {
  const button = document.getElementById('copy-log')
  const status = document.getElementById('copy-status')
  const words = (id: string) => document.getElementById(id)?.textContent ?? ''
  button?.addEventListener('click', async () => {
    const text = buildReport({
      version, at: new Date(), agent: navigator.userAgent, settings: settings(), lines: logLines,
      state: [
        `status: ${words('status-text')}`,
        ...[...document.querySelectorAll('#notices .notice span')].map(n => `notice: ${n.textContent}`),
        words('stt'), words('wake'),
      ],
    })
    const ok = await copyText(text)
    if (status) status.textContent = ok ? `Copied ${logLines.length} lines. Paste them in your message.` : 'Copying was blocked. Press and hold the log to select it.'
  })
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch { /* no clipboard API on a plain http page (the QR code), or not allowed: use the old way */ }
  const box = document.createElement('textarea')
  box.value = text
  box.readOnly = true // no keyboard
  box.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
  // Inside the dialog: everything outside an open dialog can't be selected.
  ;(document.getElementById('settings-menu') ?? document.body).append(box)
  box.focus({ preventScroll: true })
  box.setSelectionRange(0, text.length)
  let ok = false
  try { ok = document.execCommand('copy') } catch { /* stays false */ }
  box.remove()
  document.getElementById('copy-log')?.focus({ preventScroll: true })
  return ok
}

/** Open Settings, at one group if given. */
function openSettings(group?: Group) {
  const dlg = document.getElementById('settings-menu') as HTMLDialogElement | null
  if (!dlg) return
  if (!dlg.open) dlg.showModal()
  if (group) document.getElementById(group)?.scrollIntoView()
  else dlg.scrollTop = 0
}

/** The History page: every saved chat in full, newest at the bottom. */
function bindHistory(replies: () => Reply[]): { changed(): void } {
  const dlg = document.getElementById('history') as HTMLDialogElement | null
  const list = document.getElementById('chat')
  const empty = document.getElementById('chat-empty')
  const open = document.getElementById('open-history') as HTMLButtonElement | null
  if (!dlg || !list || !open) return { changed() {} }

  const words = (kind: 'asked' | 'answer', who: string, text: string) => {
    const p = document.createElement('p')
    p.className = kind
    const sr = document.createElement('span') // colour and side alone say nothing to a screen reader
    sr.className = 'sr'
    sr.textContent = `${who}: `
    p.append(sr, text.trim())
    return p
  }
  const chat = (r: Reply) => {
    const el = document.createElement('div')
    el.className = 'chat'
    el.dataset.id = r.id
    if (r.question) el.append(words('asked', 'You', r.question))
    el.append(words('answer', 'Bot', r.text))
    if (r.at !== undefined) {
      const time = document.createElement('small')
      time.textContent = clock(r.at)
      el.append(time)
    }
    return el
  }
  const render = () => {
    const all = replies()
    if (empty) empty.hidden = all.length > 0
    list.replaceChildren(...groupByDay(all, Date.now()).flatMap(g => {
      const day = document.createElement('h3')
      day.className = 'day'
      day.textContent = g.label
      return [day, ...g.replies.map(chat)]
    }))
  }
  const chats = () => [...list.querySelectorAll<HTMLElement>('.chat')]
  /** The newest chat from its start, so a long answer does not open at its end. */
  const showNewest = () => chats().at(-1)?.scrollIntoView({ block: 'start' })

  open.addEventListener('click', () => { render(); dlg.showModal(); showNewest() })
  document.getElementById('close-history')?.addEventListener('click', () => dlg.close())
  open.disabled = false
  return {
    changed() {
      if (!dlg.open) return
      const atBottom = dlg.scrollHeight - dlg.scrollTop - dlg.clientHeight < 40
      const before = chats()
      const newest = before.at(-1)?.dataset.id
      // What you are reading stays put, also when the oldest chat above it is dropped.
      const reading = before.find(el => el.getBoundingClientRect().bottom > 56)
      const top = reading?.getBoundingClientRect().top ?? 0
      render()
      const after = chats()
      if (atBottom && after.at(-1)?.dataset.id !== newest) return showNewest()
      const same = after.find(el => el.dataset.id === reading?.dataset.id)
      if (same) dlg.scrollTop += same.getBoundingClientRect().top - top
    },
  }
}

/** Persist one choice that needs no restart. It applies to the next utterance; the page does not reload. */
function saveChoice(bridge: EvenAppBridge, s: Settings): void {
  void link('save settings', LIMIT.storage, () => bridge.setLocalStorage(CFG_KEY, JSON.stringify(s)))
    .then(ok => { if (!ok) console.warn('[g2grok] could not save the choice') }, () => console.warn('[g2grok] could not save the choice'))
}

/** Settings dropdown for the final-pass engine: applies to the next utterance, no restart. */
function bindSttPicker(bridge: EvenAppBridge, s: Settings, info: ReturnType<typeof sttIndicator>) {
  const sel = document.getElementById('stt-select') as HTMLSelectElement | null
  if (!sel) return
  sel.value = s.stt
  info.pick(s.stt)
  sel.addEventListener('change', () => {
    s.stt = asFinal(sel.value)
    info.pick(s.stt)
    saveChoice(bridge, s)
  })
}

/** Settings dropdown for the streaming model, including Off. Same save path as the final-pass engine. */
function bindLivePicker(bridge: EvenAppBridge, s: Settings, info: ReturnType<typeof sttIndicator>) {
  const sel = document.getElementById('live-select') as HTMLSelectElement | null
  if (!sel) return
  sel.value = s.live
  info.pickLive(s.live)
  sel.addEventListener('change', () => {
    s.live = asLive(sel.value)
    info.pickLive(s.live)
    saveChoice(bridge, s)
  })
}

/** Home-page checkbox that mutes other people: applies to the next recording, no restart. */
function bindOnlyMe(bridge: EvenAppBridge, s: Settings) {
  const box = document.getElementById('only-me') as HTMLInputElement | null
  if (!box) return
  box.checked = s.onlyMe
  box.addEventListener('change', () => {
    s.onlyMe = box.checked
    home.set({ onlyMe: s.onlyMe })
    saveChoice(bridge, s)
  })
}

/** Home-page checkbox for the "swipe to stop" window: applies to the next recording, no restart. */
function bindConfirm(bridge: EvenAppBridge, s: Settings) {
  const box = document.getElementById('confirm') as HTMLInputElement | null
  const warn = document.getElementById('confirm-warn')
  let holds: boolean | undefined // undefined: not connected, so not known
  const render = () => { if (warn) warn.hidden = !(s.confirm && holds === false) }
  if (box) {
    box.checked = s.confirm
    box.addEventListener('change', () => {
      s.confirm = box.checked
      saveChoice(bridge, s)
      render()
    })
  }
  return { relay(can: boolean | undefined) { holds = can; render() } }
}

const SAMPLE_MS = 15_000
const SAMPLE_ERRORS: Record<string, string> = {
  too_short: 'Not enough speech. Read the text aloud until the time is up.',
  mixed: 'That sounded like more than one voice. Try again somewhere quieter.',
  unavailable: 'This relay cannot match voices.',
}

/** The voice sample in Settings, for "Only my voice". The relay turns it into a voiceprint, which is saved only on this phone. */
function bindVoice(bridge: EvenAppBridge, s: Settings, o: {
  ready: () => boolean; micHeld: () => boolean; canMatch: () => boolean; send: (m: object) => boolean; log: (s: string) => void
}) {
  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
  const status = el('voice-status'), text = el('voice-text')
  const record = el<HTMLButtonElement>('voice-record'), forget = el<HTMLButtonElement>('voice-forget')
  const min = el<HTMLInputElement>('voice-min'), minOut = el('voice-min-out')
  let state: 'idle' | 'opening' | 'recording' | 'closing' | 'waiting' = 'idle'
  let note = ''
  let endsAt = 0
  let timer: ReturnType<typeof setInterval> | undefined

  function render() {
    const busy = state !== 'idle'
    text.hidden = !busy || state === 'waiting'
    record.disabled = busy || !o.canMatch()
    forget.hidden = !s.voiceprint
    forget.disabled = busy
    minOut.textContent = s.voiceMin.toFixed(2)
    home.set({ voiceprint: !!s.voiceprint })
    status.textContent = state === 'recording' ? `Read this aloud: ${Math.max(0, Math.ceil((endsAt - Date.now()) / 1000))} s left`
      : state === 'opening' ? 'Opening the microphone…'
      : busy ? 'Checking the sample…'
      : note || (s.voiceprint ? 'Voice sample saved on this phone.' : 'No voice sample yet: other people are muted less reliably.')
        + (o.canMatch() ? '' : ' The connected relay cannot match voices.')
  }
  function finish(message: string) {
    clearInterval(timer)
    state = 'idle'
    note = message
    render()
  }
  // The wake word keeps the mic open between recordings: then it is open already, and must stay open.
  const micOff = async () => {
    if (!o.micHeld()) await link('mic off', LIMIT.mic, () => bridge.audioControl(false)).catch(e => o.log(`${e}`))
  }

  async function start() {
    if (state !== 'idle') return
    if (!o.ready()) { finish('Not now: finish the recording, or wait for the relay to connect.'); return }
    state = 'opening'
    render()
    const source = s.mic === 'phone' ? AudioInputSource.Phone : AudioInputSource.Glasses
    const ok = o.micHeld() || await link('mic on', LIMIT.mic, () => bridge.audioControl(true, source)).catch(e => { o.log(`${e}`); return false })
    if (state !== 'opening') { void micOff(); return } // the link dropped or the app was left meanwhile
    if (!ok || !o.send({ type: 'enroll' })) { void micOff(); finish('The microphone did not open.'); return }
    state = 'recording'
    endsAt = Date.now() + SAMPLE_MS
    timer = setInterval(() => { if (Date.now() >= endsAt) void stop(true); else render() }, 250)
    render()
  }

  async function stop(keep: boolean) {
    if (state === 'opening') { finish('Voice sample cancelled.'); return }
    if (state !== 'recording') return
    clearInterval(timer)
    state = 'closing'
    render()
    await micOff()
    if (state !== 'closing') return // the link dropped meanwhile
    if (!keep) { o.send({ type: 'cancel' }); finish('Voice sample cancelled.'); return }
    if (!o.send({ type: 'enroll_stop' })) { finish('The relay did not answer. Try again.'); return }
    state = 'waiting'
    timer = setInterval(() => finish('The relay did not answer. Try again.'), 20_000)
    render()
  }

  record.addEventListener('click', () => void start())
  forget.addEventListener('click', () => { s.voiceprint = ''; saveChoice(bridge, s); finish('') })
  min.value = String(s.voiceMin)
  min.addEventListener('input', () => { s.voiceMin = asVoiceMin(Number(min.value)); render() })
  min.addEventListener('change', () => saveChoice(bridge, s))
  // The text to read is in Settings: leaving it gives up the sample.
  document.getElementById('settings-menu')?.addEventListener('close', () => void stop(false))
  render()
  return {
    render,
    stop,
    get busy() { return state !== 'idle' && state !== 'waiting' },
    get recording() { return state === 'recording' || state === 'closing' },
    result(voiceprint?: string, error?: string) {
      if (state !== 'waiting') return
      if (voiceprint) { s.voiceprint = voiceprint; saveChoice(bridge, s) }
      o.log(`voice sample: ${voiceprint ? 'saved' : error}`)
      finish(voiceprint ? '' : SAMPLE_ERRORS[error ?? ''] ?? `The sample did not work: ${error}`)
    },
    linkLost() {
      if (state === 'recording') void micOff()
      if (state !== 'idle') finish('The relay connection dropped. Try again.')
      else render()
    },
  }
}

function bindSettingsForm(bridge: EvenAppBridge, s: Settings) {
  const form = document.getElementById('settings') as HTMLFormElement | null
  if (!form) return
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement | HTMLSelectElement
  const wakeBox = form.elements.namedItem('wakeWord') as HTMLInputElement
  const read = () => ({
    relayUrl: field('relayUrl').value.trim(),
    token: field('token').value.trim(),
    display: field('display').value as DisplayMode,
    mic: field('mic').value as Settings['mic'],
    wakeWord: wakeBox.checked,
  })
  const bar = document.getElementById('save-bar')
  /** These settings need a restart, so the bar that offers it shows only when one was changed. */
  const check = () => {
    const now = read()
    const unsaved = (Object.keys(now) as Array<keyof typeof now>).some(k => now[k] !== s[k])
    if (bar) bar.hidden = !unsaved
    home.set({ unsaved })
  }
  const fill = () => {
    field('relayUrl').value = s.relayUrl
    field('token').value = s.token
    field('display').value = s.display
    field('mic').value = s.mic
    wakeBox.checked = s.wakeWord
    check()
  }
  fill()
  form.addEventListener('input', check)
  form.addEventListener('change', check)
  const dlg = document.getElementById('settings-menu') as HTMLDialogElement | null
  document.getElementById('open-settings')?.addEventListener('click', () => openSettings())
  document.getElementById('close-settings')?.addEventListener('click', () => dlg?.close())
  document.getElementById('discard-settings')?.addEventListener('click', fill)
  form.addEventListener('submit', async ev => {
    ev.preventDefault()
    const next: Settings = { ...s, ...read() } // s: what applies without a restart
    const saved = await link('save settings', LIMIT.storage, () => bridge.setLocalStorage(CFG_KEY, JSON.stringify(next)))
      .catch(e => { console.warn('[g2grok]', `${e}`); return false })
    if (!saved) console.warn('[g2grok] could not save the settings')
    if (!(await syncWidgetToken(bridge, next.token))) console.warn('[g2grok] could not save the widget token')
    location.reload()
  })
}

main().catch(err => {
  console.error(err)
  logLines.unshift(`fatal: ${err}`, ...(err instanceof Error && err.stack ? [err.stack] : []))
  const el = document.getElementById('log')
  if (el) el.textContent = `fatal: ${err}\n${el.textContent ?? ''}`
  home.set({ fatal: `${err}` })
})
