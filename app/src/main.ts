// Even G2 <-> Grok Bot, Thai first.
//
// Tap (or press and hold) on the glasses: listen. Tap again (or let go): send.
// The relay transcribes Thai with Grok STT, gives it to your Grok Bot, and the
// Bot's answer comes back here. Swipe to page through it. Double tap to exit.

import {
  AudioInputSource,
  CreateStartUpPageContainer,
  type EvenAppBridge,
  type EvenHubEvent,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  OsEventTypeList,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import {
  LINES_PER_PAGE, SCREEN_H, SCREEN_W, TILE_H, TILE_W, type ScreenModel,
  paginate, renderGray, samePixels, splitTiles, wrapText,
} from './render'
import { RelayClient, type RelayMessage } from './relay'

// ---------------------------------------------------------------- settings
type DisplayMode = 'image' | 'text'
interface Settings {
  relayUrl: string
  token: string
  display: DisplayMode
  mic: 'glasses' | 'phone'
}
const DEFAULTS: Settings = {
  relayUrl: import.meta.env.VITE_RELAY_URL ?? '',
  token: import.meta.env.VITE_RELAY_TOKEN ?? '',
  display: (import.meta.env.VITE_DISPLAY_MODE as DisplayMode) ?? 'image',
  mic: 'glasses',
}
const CFG_KEY = 'g2grok.settings'

async function loadSettings(bridge: EvenAppBridge): Promise<Settings> {
  try {
    const raw = await bridge.getLocalStorage(CFG_KEY)
    return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : DEFAULTS
  } catch { return DEFAULTS }
}

// ---------------------------------------------------------------- UI text (Thai)
const T = {
  ready: 'Grok Bot · พร้อม',
  tapToTalk: 'แตะเพื่อพูด หรือกดค้างไว้แล้วพูด',
  hint: 'แตะ: พูด/ส่ง · ปัด: เลื่อนหน้า · แตะ 2 ครั้ง: ออก',
  listening: '● กำลังฟัง…',
  speakNow: 'พูดได้เลย…',
  tapToSend: 'แตะอีกครั้งเพื่อส่ง',
  waiting: 'ส่งให้ Grok Bot แล้ว รอคำตอบ…',
  finalizing: 'กำลังถอดความให้แม่นขึ้น…',
  you: 'คุณ: ',
  answer: 'Grok Bot',
  page: 'หน้า',
  replyHint: 'ปัด: เลื่อน · แตะ: ถามต่อ',
  offline: 'ยังเชื่อมต่อ relay ไม่ได้',
  error: 'ผิดพลาด',
  noRelay: 'ตั้งค่า Relay URL และ token ในแอปบนมือถือก่อน',
}

// ---------------------------------------------------------------- page layouts
const CAPTURE_ID = 1
const HEADER_ID = 2
const BODY_ID = 3
const TILE_BASE_ID = 10

function imagePage() {
  const tiles = [0, 1, 2, 3].map(i => new ImageContainerProperty({
    containerID: TILE_BASE_ID + i, containerName: `tile-${i}`,
    xPosition: (i % 2) * TILE_W, yPosition: Math.floor(i / 2) * TILE_H,
    width: TILE_W, height: TILE_H, zOrderIndex: i + 1,
  }))
  return {
    containerTotalNum: 5,
    // An invisible full-screen text container receives taps and swipes behind the images.
    textObject: [new TextContainerProperty({
      containerID: CAPTURE_ID, containerName: 'capture',
      xPosition: 0, yPosition: 0, width: SCREEN_W, height: SCREEN_H,
      borderWidth: 0, paddingLength: 0, content: ' ', isEventCapture: 1, zOrderIndex: 0,
    })],
    imageObject: tiles,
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
type Phase = 'idle' | 'listening' | 'waiting' | 'reply' | 'error'

async function main() {
  const log = phoneLog()
  const sttInfo = sttIndicator()
  const bridge = await waitForEvenAppBridge()
  const settings = await loadSettings(bridge)
  bindSettingsForm(bridge, settings)

  const canvas = document.createElement('canvas')
  canvas.width = SCREEN_W
  canvas.height = SCREEN_H
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  document.getElementById('preview')?.appendChild(canvas) // phone shows what the glasses show

  let phase: Phase = 'idle'
  let transcript = ''
  let question = ''
  let replyPages: string[][] = [[]]
  let pageIdx = 0
  let errorText = ''
  let listening = false
  let finalizing = false // MAI (or Paxa) is re-reading the whole clip

  // ---- glasses page
  const startup = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer(
    settings.display === 'image' ? imagePage() : textPage(T.ready, T.tapToTalk),
  ))
  log(`startup page: ${startup}`)

  // ---- drawing: only the newest frame is sent, only tiles that changed
  let sentTiles: Array<Uint8Array | undefined> = []
  let drawing: Promise<void> | undefined
  let drawAgain = false

  function model(): { header: string; body: string; lines?: string[]; footer: string } {
    switch (phase) {
      case 'listening':
        return { header: T.listening, body: transcript || T.speakNow, footer: T.tapToSend }
      case 'waiting':
        return { header: finalizing ? T.finalizing : T.waiting, body: T.you + question, footer: T.hint }
      case 'reply': {
        const n = replyPages.length
        const header = n > 1 ? `${T.answer} · ${T.page} ${pageIdx + 1}/${n}` : T.answer
        return { header, body: '', lines: replyPages[pageIdx], footer: T.replyHint }
      }
      case 'error':
        return { header: T.error, body: errorText, footer: T.hint }
      default:
        return { header: relay?.connected ? T.ready : T.offline, body: T.tapToTalk, footer: T.hint }
    }
  }

  async function drawOnce() {
    const m = model()
    if (settings.display === 'text') {
      const body = m.lines ? m.lines.join('\n') : m.body
      await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: HEADER_ID, containerName: 'header', content: m.header }))
      await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: BODY_ID, containerName: 'body', content: body }))
      return
    }
    let lines = m.lines ?? wrapText(ctx, m.body, SCREEN_W - 20)
    // While listening, keep the newest words in view.
    if (!m.lines && lines.length > LINES_PER_PAGE) lines = lines.slice(-LINES_PER_PAGE)
    const screen: ScreenModel = { header: m.header, lines, footer: m.footer }
    const tiles = splitTiles(renderGray(ctx, screen))
    for (let i = 0; i < tiles.length; i++) {
      if (samePixels(sentTiles[i], tiles[i].pixels)) continue
      const res = await bridge.updateImageRawData(new ImageRawDataUpdate({
        containerID: TILE_BASE_ID + i, containerName: `tile-${i}`, imageData: tiles[i].pixels,
      }))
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
        if (phase === 'listening') { transcript = m.text; draw() }
        else if (phase === 'waiting') { question = m.text; draw() } // Grok's last words after release
        break
      case 'sent':
        sttInfo.used(m.stt ?? 'grok')
        question = m.text // final text (MAI's whole-clip pass, Paxa as 2nd choice)
        finalizing = false
        phase = 'waiting'
        log(`sent (${m.stt ?? 'grok'}): ${m.text}`)
        draw()
        break
      case 'reply': {
        const lines = wrapText(ctx, m.text, SCREEN_W - 20)
        replyPages = paginate(lines)
        pageIdx = 0
        phase = 'reply'
        log(`reply via ${m.via}`)
        draw()
        break
      }
      case 'status':
        if (m.text === 'listening') break
        if (m.text === 'finalizing') { finalizing = true; draw(); break }
        if (phase !== 'listening') { errorText = m.text; phase = 'error'; draw() }
        break
      case 'error':
        finalizing = false
        errorText = m.message
        phase = 'error'
        log(`relay error: ${m.message}`)
        if (listening) void stopListening(false)
        draw()
        break
    }
  }
  if (settings.relayUrl && settings.token) {
    relay = new RelayClient(settings.relayUrl, settings.token, onRelay, ok => { log(ok ? 'relay connected' : 'relay disconnected'); sttInfo.connection(ok); if (phase === 'idle') draw() })
    relay.connect()
  } else {
    errorText = T.noRelay
    phase = 'error'
  }

  // ---- mic
  async function startListening() {
    if (listening) return
    if (!relay?.connected) { errorText = T.offline; phase = 'error'; draw(); return }
    transcript = ''
    finalizing = false
    phase = 'listening'
    listening = true
    draw()
    relay.sendJson({ type: 'start' })
    const source = settings.mic === 'phone' ? AudioInputSource.Phone : AudioInputSource.Glasses
    const ok = await bridge.audioControl(true, source)
    if (!ok) { listening = false; errorText = 'เปิดไมค์ไม่ได้'; phase = 'error'; relay.sendJson({ type: 'cancel' }); draw() }
  }

  let stopping = false
  async function stopListening(send = true) {
    if (!listening || stopping) return
    stopping = true
    // Close the mic first and keep forwarding until it is closed, so the last syllable is not cut off.
    await bridge.audioControl(false)
    listening = false
    stopping = false
    relay?.sendJson({ type: send ? 'stop' : 'cancel' })
    if (send) { question = transcript; phase = 'waiting'; draw() }
  }

  // ---- input
  bridge.onEvenHubEvent(event => {
    if (event.audioEvent) {
      if (listening) relay?.sendAudio(event.audioEvent.audioPcm)
      return
    }
    const type = inputType(event)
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
        if (phase === 'reply' && pageIdx < replyPages.length - 1) { pageIdx++; draw() }
        break
      case OsEventTypeList.SCROLL_TOP_EVENT:
        if (phase === 'reply' && pageIdx > 0) { pageIdx--; draw() }
        break
      case OsEventTypeList.DOUBLE_CLICK_EVENT:
        void stopListening(false).then(() => bridge.shutDownPageContainer(1))
        break
      case OsEventTypeList.FOREGROUND_ENTER_EVENT:
        sentTiles = [] // the glasses may have dropped our pixels while we were away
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

function bindSettingsForm(bridge: EvenAppBridge, s: Settings) {
  const form = document.getElementById('settings') as HTMLFormElement | null
  if (!form) return
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement | HTMLSelectElement
  field('relayUrl').value = s.relayUrl
  field('token').value = s.token
  field('display').value = s.display
  field('mic').value = s.mic
  form.addEventListener('submit', async ev => {
    ev.preventDefault()
    const next: Settings = {
      relayUrl: field('relayUrl').value.trim(),
      token: field('token').value.trim(),
      display: field('display').value as DisplayMode,
      mic: field('mic').value as Settings['mic'],
    }
    await bridge.setLocalStorage(CFG_KEY, JSON.stringify(next))
    location.reload()
  })
}

main().catch(err => {
  console.error(err)
  const el = document.getElementById('log')
  if (el) el.textContent = `fatal: ${err}`
})
