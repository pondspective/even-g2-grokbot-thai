// WebSocket client for the Python relay, with automatic reconnect.

export type RelayMessage =
  | { type: 'ready'; bot_mode: string; final_stt?: string; live_stt?: string; voice?: boolean; confirm?: boolean }
  | { type: 'partial'; text: string }
  | { type: 'sent'; msg_id: string; text: string; stt?: 'mai' | 'paxa' | 'grok' }
  | { type: 'hold'; msg_id: string; text: string; utt: number; stt?: string } // not sent until we "confirm" it
  | { type: 'expired'; msg_id: string } // our "confirm" came too late: not sent
  | { type: 'status'; text: string }
  | { type: 'reply'; msg_id: string; text: string; via: string; question?: string }
  | { type: 'error'; message: string }
  | { type: 'voice'; kept_ms: number; dropped_ms: number; min: number; scores: Array<number | null> }
  | { type: 'voiceprint'; voiceprint?: string; error?: string }
  | { type: 'pong' }

// How long the relay may be silent before the link counts as dead.
//
// The relay answers a ping from the same loop that handles "start" and "stop", and that loop waits
// for the live STT. Its slowest honest case is "stop": SttSession.finish() can wait 15 s for the STT to
// be ready, 15 s for the last words and 10 s for the STT socket to close, 40 s with nothing sent to us.
// ("start" is at most 20 s: 10 s closing an old STT socket, 10 s opening the new one.)
// Three pings 20 s apart mean at least 60 s of silence after the first unanswered one, so 40 s plus a
// slow network never drops a good link, and a dead one is noticed 60 to 80 s after its last message.
export const PING_MS = 20_000
export const MAX_UNANSWERED_PINGS = 3
// The relay accepts a socket at once, so this only has to cover a slow phone network and Cloud Run
// starting a stopped relay. If it is too short for a cold start, the retry finds the relay warmer.
export const CONNECT_TIMEOUT_MS = 20_000

export class RelayClient {
  private ws: WebSocket | undefined // the socket in use; events from any other socket are ignored
  private closed = false
  private retryMs = 1000
  private unanswered = 0 // pings sent since the relay last said anything
  private pingTimer: ReturnType<typeof setInterval> | undefined
  private connectTimer: ReturnType<typeof setTimeout> | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private readonly url: string
  private readonly token: string
  private readonly onMessage: (m: RelayMessage) => void
  private readonly onState: (connected: boolean) => void

  // Plain assignments, not parameter properties: Node's type stripping (npm test) rejects those.
  constructor(url: string, token: string, onMessage: (m: RelayMessage) => void, onState: (connected: boolean) => void) {
    this.url = url
    this.token = token
    this.onMessage = onMessage
    this.onState = onState
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  connect(): void {
    if (this.closed) return
    const sep = this.url.includes('?') ? '&' : '?'
    const ws = new WebSocket(`${this.url}${sep}token=${encodeURIComponent(this.token)}`)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.connectTimer = setTimeout(() => this.lost(ws), CONNECT_TIMEOUT_MS)
    ws.onopen = () => {
      if (this.ws !== ws) return
      clearTimeout(this.connectTimer)
      this.retryMs = 1000
      this.unanswered = 0
      this.pingTimer = setInterval(() => this.ping(ws), PING_MS)
      this.onState(true)
    }
    ws.onmessage = ev => {
      if (this.ws !== ws) return
      this.unanswered = 0 // any frame proves the relay is alive, not only a pong
      if (typeof ev.data !== 'string') return
      try { this.onMessage(JSON.parse(ev.data) as RelayMessage) } catch { /* ignore junk */ }
    }
    ws.onclose = ev => this.lost(ws, ev.code)
    ws.onerror = () => this.lost(ws)
  }

  private ping(ws: WebSocket): void {
    if (this.unanswered >= MAX_UNANSWERED_PINGS) return this.lost(ws)
    this.unanswered++
    this.sendJson({ type: 'ping' })
  }

  /** The link is gone: closed, stuck connecting, or silent for too long. Runs once per socket. */
  private lost(ws: WebSocket, code?: number): void {
    if (this.ws !== ws) return
    this.ws = undefined // from here on this socket's late events are ignored
    this.clearTimers()
    ws.close() // no waiting for onclose: on a dead link the close handshake can take very long
    if (!this.closed && code !== 4401) { // 4401 = wrong token: retrying will not help
      this.retryTimer = setTimeout(() => this.connect(), this.retryMs)
      this.retryMs = Math.min(this.retryMs * 2, 15000)
    }
    this.onState(false)
    if (code === 4401) this.onMessage({ type: 'error', message: 'Relay rejected the token' })
  }

  private clearTimers(): void {
    clearInterval(this.pingTimer)
    clearTimeout(this.connectTimer)
    clearTimeout(this.retryTimer)
  }

  sendJson(m: object): boolean {
    if (!this.connected) return false
    this.ws!.send(JSON.stringify(m))
    return true
  }

  sendAudio(pcm: Uint8Array): void {
    // Copy into a plain ArrayBuffer: the bridge may hand us a view on a larger buffer.
    if (this.connected) this.ws!.send(pcm.slice().buffer as ArrayBuffer)
  }

  close(): void {
    this.closed = true
    this.clearTimers()
    this.ws?.close()
  }
}
