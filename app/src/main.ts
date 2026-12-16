// Even G2 <-> Grok Bot, Thai first.
//
// Tap (or press and hold) on the glasses: listen. Tap again (or let go): send.
// The relay transcribes Thai with Grok STT, gives it to your Grok Bot, and the
// Bot's answer comes back here. Swipe to page through it (and back to earlier
// replies). Double tap cancels or goes back, and on the main screen exits (the glasses ask first).
// "Cancel / back" in the system menu (tap then long press) cancels or goes back too, for when a
// system shortcut owns double tap. "Close" in that menu always exits.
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
import { RelayClient, type RelayMessage } from './relay'
import { Conversation, type Reply } from './convo'
import { LIMIT, createLink } from './link'
import { HandsFree } from './handsfree'
import { MicPolicy } from './micpolicy'
import { FeaturePipeline, WAKE_LABEL, loadWakeModels } from './wake'
import { Vad } from './vad'

// Every bridge call (drawing, mic, storage, page, exit) goes through this: one at a time, time-limited.
const link = createLink()

// ---------------------------------------------------------------- settings
type DisplayMode = 'image' | 'text'
interface Settings {
  relayUrl: string
  token: string
  display: DisplayMode
  mic: 'glasses' | 'phone'
  wakeWord: boolean // keep the mic open and listen for "Hey Jarvis" while the app is showing
}
const DEFAULTS: Settings = {
  relayUrl: import.meta.env.VITE_RELAY_URL ?? '',
  token: import.meta.env.VITE_RELAY_TOKEN ?? '',
  display: (import.meta.env.VITE_DISPLAY_MODE as DisplayMode) ?? 'image',
  mic: 'glasses',
  wakeWord: true,
}
const CFG_KEY = 'g2grok.settings'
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
    return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : DEFAULTS
  } catch { return DEFAULTS }
}

// ---------------------------------------------------------------- UI text
// Body text is Thai. The status line and hints (convo.ts) are symbols + short English.
const T = {
  tapToTalk: 'แตะเพื่อพูด หรือกดค้างไว้แล้วพูด',
  speakNow: 'พูดได้เลย…',
  you: 'คุณ: ',
  offline: 'ยังเชื่อมต่อ relay ไม่ได้',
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
  paxa: 'Paxa STT Lite (preview)',
  grok: 'Grok STT',
}
const sttName = (k?: string) => (k ? STT_NAMES[k] ?? k : '?')

function sttIndicator() {
  const el = document.getElementById('stt')
  let live: string | undefined // live engine while you talk
  let configured: string | undefined // final pass the relay is set to use
  let lastUsed: string | undefined // engine behind the most recent transcript
  let connected = false
  const render = () => {
    if (!el) return
    if (!connected && !configured) { el.textContent = 'STT: ยังไม่เชื่อมต่อ relay'; return }
    const used = lastUsed
      ? ` · ครั้งล่าสุด: <b>${sttName(lastUsed)}</b>${configured && lastUsed !== configured ? ' <span class="warn">(สำรอง/fallback)</span>' : ''}`
      : ''
    el.innerHTML = `STT สด: <b>${live === 'mai' ? STT_NAMES['mai-live'] : STT_NAMES.grok}</b> → ฉบับสุดท้าย: <b>${configured === 'grok' ? STT_NAMES.grok : sttName(configured)}</b>${used}`
  }
  return {
    ready(final?: string, liveEngine?: string) { configured = final; live = liveEngine; connected = true; render() },
    used(engine?: string) { lastUsed = engine; render() },
    connection(ok: boolean) { connected = ok; render() },
  }
}

// ---------------------------------------------------------------- app
async function main() {
  const log = phoneLog()
  const sttInfo = sttIndicator()
  const fontsReady = loadFonts() // in parallel with the bridge; needed before any canvas text
  const bridge = await waitForEvenAppBridge()
  const settings = await loadSettings(bridge)
  bindSettingsForm(bridge, settings)
  // Nothing to connect to yet: show the settings menu instead of a bare page.
  if (!settings.relayUrl || !settings.token) openSettings()
  // Also covers a token that came from VITE_RELAY_TOKEN and was never saved through the form.
  if (settings.token) void syncWidgetToken(bridge, settings.token).then(ok => { if (!ok) log('widget token not saved') })
  await fontsReady

  const canvas = document.createElement('canvas')
  canvas.width = SCREEN_W
  canvas.height = SCREEN_H
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  document.getElementById('preview')?.appendChild(canvas) // phone shows what the glasses show

  const convo = new Conversation()
  let listening = false // recording: audio goes to the relay (convo.mode can already have moved on)
  let listenStartedAt = 0
  // Wake word: set once its models have loaded. While the mic is held, it stays open between
  // recordings and start/stop only switch where the audio goes.
  let handsFree: HandsFree | undefined
  let micHeld = false
  const micPolicy = new MicPolicy()
  const micSource = settings.mic === 'phone' ? AudioInputSource.Phone : AudioInputSource.Glasses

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
  const pageCount = (r: Reply) => pagesOf(r.text).length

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

  function model(): { header: string; body: string; lines?: string[]; footer: string } {
    const shown = convo.shown
    const pages = shown ? pagesOf(shown.text) : []
    const wake = handsFree && micHeld ? WAKE_LABEL : undefined
    const status = {
      header: convo.statusLine(Date.now(), { connected: relay?.connected ?? false, pages: Math.max(1, pages.length) }),
      footer: convo.hint(pages.length, wake),
    }
    // Text mode has no footer: the Ready line names the wake phrase instead.
    if (wake && settings.display === 'text' && convo.mode === 'idle') status.header += ` · say ${wake}`
    switch (convo.mode) {
      case 'listening': return { ...status, body: convo.transcript || T.speakNow }
      case 'transcribing':
      case 'waiting': return { ...status, body: T.you + convo.question }
      case 'reply': return { ...status, body: '', lines: pages[Math.min(convo.page, pages.length - 1)] ?? [] }
      case 'error': return { ...status, body: convo.errorText }
      default: return { ...status, body: T.tapToTalk }
    }
  }

  async function drawOnce() {
    const m = model()
    const dark = convo.asleep // black emits no light on the G2: as good as display off
    // The header and footer are text, not part of the image tiles, so dark blanks them as well.
    if (dark) { m.header = ' '; m.footer = ' ' }
    // Status line first: it is text, so it lands at once, before any image tile.
    await setText(HEADER_ID, 'header', m.header)
    if (settings.display === 'text') {
      await setText(BODY_ID, 'body', dark ? ' ' : m.lines ? m.lines.join('\n') : m.body)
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
      if (res !== ImageRawDataUpdateResult.success) { log(`tile ${i} failed: ${res}`); sentTiles[i] = undefined; continue }
      sentTiles[i] = tiles[i].pixels
    }
  }

  function draw(): void {
    drawAgain = true
    if (drawing) return
    drawing = (async () => {
      while (drawAgain) {
        drawAgain = false
        try { await drawOnce() } catch (e) { log(`draw error: ${e}`) }
      }
    })().finally(() => { drawing = undefined })
  }

  // ---- relay
  let relay: RelayClient | undefined
  const onRelay = (m: RelayMessage) => {
    switch (m.type) {
      case 'ready':
        sttInfo.ready(m.final_stt, m.live_stt)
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
      case 'reply':
        convo.reply(m.msg_id, m.text) // stays off screen while you are recording
        convo.wake(Date.now()) // lit, and 60 s from now before it goes dark
        log(`reply ${m.msg_id} via ${m.via}${listening ? ' (kept: recording)' : ''}`)
        draw()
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
    relay = new RelayClient(settings.relayUrl, settings.token, onRelay, ok => { log(ok ? 'relay connected' : 'relay disconnected'); sttInfo.connection(ok); draw() })
    relay.connect()
  } else {
    convo.fail(T.noRelay)
  }

  // Tick the timers on the status line ("● REC 0:07", "▷ Bot thinking 6s"). That is a text update; tiles stay put.
  // A reply left alone for 60 s goes dark (convo.ts).
  setInterval(() => {
    if (convo.tick(Date.now())) { log('screen dark: tap or swipe to see the reply again'); draw(); return }
    if (convo.asleep) return
    if (listening || convo.awaiting || convo.mode === 'transcribing' || convo.mode === 'waiting') draw()
  }, 1000)

  // ---- mic
  async function startListening(by: 'tap' | 'wake' = 'tap') {
    if (listening) return
    if (!relay?.connected) { convo.fail(T.offline); draw(); return }
    listenStartedAt = Date.now()
    convo.start(listenStartedAt)
    listening = true
    handsFree?.recordingStarted(by === 'wake')
    draw()
    relay.sendJson({ type: 'start' })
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
    relay?.sendJson({ type: send ? 'stop' : 'cancel' })
    convo.stop(send, Date.now())
    draw()
  }

  // Double tap and the menu's "Cancel / back": cancel the recording, or step back. On the main
  // screen (Ready), a double tap exits, as Even Hub requires; exitMode 1 lets the glasses ask first.
  // The menu item never exits: the system menu already has "Close" right below it.
  function cancelOrBack(from: 'doubleTap' | 'menu') {
    if (listening) { void stopListening(false); return }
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
  const wakeStatus = (s: string) => { if (wakeEl) wakeEl.textContent = `Wake word: ${s}` }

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
        wakeStatus('paused: the mic did not open (tries again when the app comes back on screen)')
        draw()
      } else wakeStatus(`listening for "${WAKE_LABEL}"`)
      return
    }
    if (!micHeld) return
    micHeld = false
    if (listening) return // the recording's own stop closes it
    await link('mic off (wake word)', LIMIT.mic, () => bridge.audioControl(false)).catch(e => log(`${e}`))
  }

  async function startHandsFree() {
    wakeStatus('loading…')
    try {
      const ort = await import('onnxruntime-web/wasm')
      const [models, vad] = await Promise.all([loadWakeModels('./wake/', ort), Vad.load('./wake/silero_vad.onnx', ort)])
      const spot = new FeaturePipeline(models)
      let lastScore = 0
      handsFree = new HandsFree({
        score: async c => (lastScore = await spot.push(c)),
        speech: c => vad.prob(c),
        resetSpotter: () => spot.reset(),
        resetSpeech: () => vad.reset(),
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
          wakeStatus(`failed: ${e}`)
          handsFree = undefined
          void holdMic(false)
          draw()
        },
      })
      wakeStatus(`listening for "${WAKE_LABEL}"`)
      draw()
      await holdMic(true)
    } catch (e) {
      log(`wake word failed to load: ${e}`)
      wakeStatus(`failed: ${e}`)
    }
  }

  if (!settings.wakeWord) wakeStatus('off')
  else if (!pageOk) wakeStatus('off (no glasses page)')
  else void startHandsFree()
  window.addEventListener('pagehide', () => { if (micHeld) void bridge.audioControl(false) })

  // ---- input
  let lastEventAt = Date.now()
  bridge.onEvenHubEvent(event => {
    if (event.audioEvent) {
      if (listening) relay?.sendAudio(event.audioEvent.audioPcm)
      handsFree?.audio(event.audioEvent.audioPcm, listening)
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
        convo.scroll(1, pageCount)
        draw()
        break
      case OsEventTypeList.SCROLL_TOP_EVENT:
        convo.scroll(-1, pageCount)
        draw()
        break
      case OsEventTypeList.DOUBLE_CLICK_EVENT:
        cancelOrBack('doubleTap') // may never arrive: a system shortcut (e.g. Even AI) can own double tap
        break
      case OsEventTypeList.FOREGROUND_ENTER_EVENT:
        // Also sent when the menu opens. If its "tap then long press" reached us as a tap or a press,
        // we just opened the mic by mistake: drop that recording silently, so "Cancel / back" steps back.
        if (listening && Date.now() - listenStartedAt < MENU_GESTURE_MS) void stopListening(false)
        sentTiles = [] // the glasses may have dropped our pixels and text while we were away
        sentText = new Map()
        draw()
        break
      case OsEventTypeList.FOREGROUND_EXIT_EVENT:
      case OsEventTypeList.ABNORMAL_EXIT_EVENT:
      case OsEventTypeList.SYSTEM_EXIT_EVENT:
        void stopListening(false)
        break
    }
  })

  draw()
  log('ready')
}

// ---------------------------------------------------------------- phone-side page helpers
function phoneLog(): (s: string) => void {
  const el = document.getElementById('log')
  return (s: string) => {
    console.log('[g2grok]', s)
    if (el) el.textContent = `${new Date().toLocaleTimeString()} ${s}\n${el.textContent ?? ''}`.slice(0, 4000)
  }
}

function openSettings() {
  const dlg = document.getElementById('settings-menu') as HTMLDialogElement | null
  if (dlg && !dlg.open) dlg.showModal()
}

function bindSettingsForm(bridge: EvenAppBridge, s: Settings) {
  const form = document.getElementById('settings') as HTMLFormElement | null
  if (!form) return
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement | HTMLSelectElement
  field('relayUrl').value = s.relayUrl
  field('token').value = s.token
  field('display').value = s.display
  field('mic').value = s.mic
  const wakeBox = form.elements.namedItem('wakeWord') as HTMLInputElement
  wakeBox.checked = s.wakeWord
  const dlg = document.getElementById('settings-menu') as HTMLDialogElement | null
  document.getElementById('open-settings')?.addEventListener('click', openSettings)
  document.getElementById('close-settings')?.addEventListener('click', () => dlg?.close())
  form.addEventListener('submit', async ev => {
    ev.preventDefault()
    const next: Settings = {
      relayUrl: field('relayUrl').value.trim(),
      token: field('token').value.trim(),
      display: field('display').value as DisplayMode,
      mic: field('mic').value as Settings['mic'],
      wakeWord: wakeBox.checked,
    }
    const saved = await link('save settings', LIMIT.storage, () => bridge.setLocalStorage(CFG_KEY, JSON.stringify(next)))
      .catch(e => { console.warn('[g2grok]', `${e}`); return false })
    if (!saved) console.warn('[g2grok] could not save the settings')
    if (!(await syncWidgetToken(bridge, next.token))) console.warn('[g2grok] could not save the widget token')
    location.reload()
  })
}

main().catch(err => {
  console.error(err)
  const el = document.getElementById('log')
  if (el) el.textContent = `fatal: ${err}`
})
