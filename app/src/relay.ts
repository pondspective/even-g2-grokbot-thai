// WebSocket client for the Python relay, with automatic reconnect.

export type RelayMessage =
  | { type: 'ready'; bot_mode: string; final_stt?: string; live_stt?: string; engines?: Record<string, boolean>; bots?: Record<string, boolean> }
  | { type: 'partial'; text: string }
  | { type: 'sent'; msg_id: string; text: string; stt?: 'mai' | 'paxa' | 'gpt' | 'grok'; bot?: string }
  | { type: 'status'; text: string }
  | { type: 'reply'; msg_id: string; text: string; via: string }
  | { type: 'error'; message: string }
  | { type: 'pong' }

export class RelayClient {
  private ws: WebSocket | undefined
  private closed = false
  private retryMs = 1000
  private pingTimer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly onMessage: (m: RelayMessage) => void,
    private readonly onState: (connected: boolean) => void,
  ) {}

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  connect(): void {
    if (this.closed) return
    const sep = this.url.includes('?') ? '&' : '?'
    const ws = new WebSocket(`${this.url}${sep}token=${encodeURIComponent(this.token)}`)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      this.retryMs = 1000
      this.onState(true)
      this.pingTimer = setInterval(() => this.sendJson({ type: 'ping' }), 20000)
    }
    ws.onmessage = ev => {
      if (typeof ev.data !== 'string') return
      try { this.onMessage(JSON.parse(ev.data) as RelayMessage) } catch { /* ignore junk */ }
    }
    ws.onclose = ev => {
      clearInterval(this.pingTimer)
      this.onState(false)
      if (ev.code === 4401) {
        this.onMessage({ type: 'error', message: 'Relay rejected the token' })
        return // wrong token: retrying will not help
      }
      if (!this.closed) setTimeout(() => this.connect(), this.retryMs)
      this.retryMs = Math.min(this.retryMs * 2, 15000)
    }
    ws.onerror = () => ws.close()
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
    clearInterval(this.pingTimer)
    this.ws?.close()
  }
}
