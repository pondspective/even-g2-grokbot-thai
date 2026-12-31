"""Relay between the Even G2 app, Grok STT and Grok Bot (or a Claude Code routine).

Endpoints
  GET  /healthz              liveness
  WS   /ws?token=...          the glasses app (PCM in, Thai text out)
  POST /mcp                   MCP server (Bearer MCP_TOKEN or CLAUDE_MCP_TOKEN): `reply_to_glasses`, `show_on_glasses`
  POST /reply                 same as the tool, as plain JSON (Bearer MCP_TOKEN)
  GET  /widget?token=...      Dashboard widget data: status, usage, English summary of the last reply

WebSocket protocol with the app
  app -> relay   binary            PCM16 LE, 16 kHz, mono (straight from audioEvent.audioPcm)
  app -> relay   {"type":"start"}  begin an utterance. Optional final_stt (mai|paxa|gpt|grok)
                 and live_stt (grok|mai|off). Omit either to keep the relay default.
                 live_stt "off" skips live text and uses the final pass only.
                 voiceprint (with voice_min): only speech that sounds like it is transcribed (voice.py).
                 confirm true (with utt, the app's number for this recording): send the transcript as
                 "hold" and wait for "confirm" before anything goes to the Bot.
  app -> relay   {"type":"stop"}   end it; transcript goes to Grok Bot
  app -> relay   {"type":"cancel"} drop it
  app -> relay   {"type":"confirm","msg_id"} send the held question. Answered with "expired" if it is
                 gone: dropped, over CONFIRM_LIMIT_S old, or held for another connection.
  app -> relay   {"type":"drop","msg_id"}    forget the held question
  app -> relay   {"type":"enroll"} begin a voice sample, {"type":"enroll_stop"} end it. Answered with
                 {"type":"voiceprint","voiceprint"} or {"type":"voiceprint","error":"too_short"|"mixed"|...}
  app -> relay   {"type":"last"}   send the recent replies again, oldest first (after a reconnect)
  app -> relay   {"type":"ping"}   answered with {"type":"pong"}
  relay -> app   {"type":"voice","kept_ms","dropped_ms","min","scores"} after a voice-matched recording
  relay -> app   {"type":"ready","voice":bool,"confirm":true} | {"type":"partial","text"} | {"type":"sent","msg_id","text"}
                 {"type":"hold","msg_id","text","utt"} | {"type":"expired","msg_id"}
                 {"type":"status","text"} | {"type":"reply","msg_id","text","via","question"?} | {"type":"error","message"}
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import io
import json
import logging
import time
import uuid
import zipfile
from dataclasses import dataclass, field

import httpx
import numpy as np
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response
from mcp.server.mcpserver import MCPServer
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import BaseModel

from . import azure_mai, bot, openai_stt, paxa, voice, widget
from .grokchat import GrokChat
from .mai_live import MaiLiveSession
from .config import Settings
from .hub import HISTORY_MAX, Hub, Pending, format_history
from .stt import SttError, SttSession

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("relay")


class ReplyIn(BaseModel):
    msg_id: str
    text: str


MAX_REPLY_CHARS = 1200  # the glasses show about 4 short pages; longer replies get cut
SHOWN = "Shown on the glasses."
# The queue is in memory and an idle Cloud Run instance shuts down, so do not promise delivery.
OFFLINE = "Glasses are offline. Saved, but it may be lost: also post this in the chat."
MAX_UTTERANCE_BYTES = 16000 * 2 * 300  # 5 minutes of PCM16 mono
MAX_SAMPLE_BYTES = 16000 * 2 * 60  # a voice sample: one minute
MIN_UTTERANCE_BYTES = 16000 * 2 // 4  # under 0.25 s is not worth a Paxa call
# A held question can be confirmed this long. The app gives up sooner (HOLD_MAX_MS in convo.ts); this
# also stops a confirm that sat in a slow network.
CONFIRM_LIMIT_S = 20.0


@dataclass
class Held:
    """A transcript the glasses are showing. Nothing reaches the Bot unless the app confirms it."""

    text: str
    session_id: str
    bot: str  # who gets it once confirmed, picked when the recording started
    since: float = field(default_factory=time.monotonic)


def _same(a: str, b: str) -> bool:
    return bool(a) and hmac.compare_digest(a.encode(), b.encode())


def create_app(settings: Settings | None = None) -> FastAPI:
    s = settings or Settings()
    missing = s.missing()
    if missing:
        raise RuntimeError(f"Missing settings: {', '.join(missing)}")

    def no_reply(bot: str) -> str:
        # "... has not answered yet, look in the Bot's chat / in Claude Code"
        if bot == "claude":
            return "Claude ยังไม่ตอบ ดูใน Claude Code"
        return "Grok Bot ยังไม่ตอบ ดูในแชทของ Bot"

    asked_bot: dict[str, str] = {}  # msg_id -> bot, so a second reply to the same question is labelled right
    hub = Hub()
    held: dict[str, Held] = {}  # msg_id -> question waiting for the app's "confirm"
    http = httpx.AsyncClient()
    chat = GrokChat(s, http) if s.bot_ready("grokchat") else None
    usage = widget.Usage()
    summaries = widget.Summaries(
        lambda text: bot.ask_xai(s, http, text, system=widget.SUMMARY_PROMPT, max_tokens=120)
    )

    # ----- MCP server Grok Bot and Claude connect to ---------------------------------
    mcp = MCPServer(
        name="even-g2-glasses",
        instructions=(
            "Delivers answers to Pond's Even G2 smart glasses. When a run gives you a msg_id, "
            "answer the question, then call reply_to_glasses with that msg_id and your answer. "
            "To send something that is not an answer to a msg_id, call show_on_glasses. "
            "To see what Pond recently asked on the glasses and the answers shown, call glasses_history."
        ),
    )

    @mcp.tool(
        name="reply_to_glasses",
        description=(
            "Show your answer on Pond's Even G2 glasses. Use the msg_id from the request. "
            "Plain text only, Thai unless asked otherwise, ideally under 300 characters "
            "(the display is small). Calling again with the same msg_id replaces the text."
        ),
    )
    async def reply_to_glasses(msg_id: str, text: str) -> str:
        text = (text or "").strip()[:MAX_REPLY_CHARS]
        if not text:
            return "Empty text: nothing was shown."
        via = "claude" if asked_bot.get(msg_id, s.bot_mode) == "claude" else "grokbot"
        delivered = await hub.deliver(msg_id, text, via=via)
        return SHOWN if delivered else OFFLINE

    @mcp.tool(
        name="show_on_glasses",
        description=(
            "Put a message on Pond's Even G2 glasses when there is no msg_id to answer, for example a reminder "
            "or a finished task. Plain text only, Thai unless asked otherwise, ideally under 300 characters "
            "(the display is small)."
        ),
    )
    async def show_on_glasses(text: str) -> str:
        text = (text or "").strip()
        if not text:
            return "Empty text: nothing was shown."
        message = f"[Duet] {text}"[:MAX_REPLY_CHARS]  # so it is not mistaken for an answer
        delivered = await hub.deliver(f"duet-{uuid.uuid4().hex[:12]}", message, via="duet")
        return SHOWN if delivered else OFFLINE

    @mcp.tool(
        name="glasses_history",
        description=(
            "Read what Pond recently asked on the Even G2 glasses (by voice, transcribed from Thai), which bot "
            "answered, and the answer shown, oldest first. Read only. The relay keeps the last "
            f"{HISTORY_MAX} in memory and loses them when it restarts or goes idle, so an empty list "
            "does not mean nothing was asked. `limit` returns only the newest few."
        ),
    )
    async def glasses_history(limit: int = HISTORY_MAX) -> str:
        return format_history(hub.history(limit), time.time())

    security = (
        TransportSecuritySettings(enable_dns_rebinding_protection=True, allowed_hosts=list(s.mcp_allowed_hosts))
        if s.mcp_allowed_hosts
        else TransportSecuritySettings(enable_dns_rebinding_protection=False)
    )
    mcp_app = mcp.streamable_http_app(
        streamable_http_path="/mcp", stateless_http=True, json_response=True, transport_security=security
    )

    @contextlib.asynccontextmanager
    async def lifespan(_: FastAPI):
        async with mcp.session_manager.run():
            yield
        await http.aclose()

    app = FastAPI(title="Even G2 x Grok Bot relay", lifespan=lifespan)

    @app.middleware("http")
    async def mcp_auth(request: Request, call_next):
        if request.url.path.startswith("/mcp"):
            auth = request.headers.get("authorization", "")
            token = auth.removeprefix("Bearer ").strip()
            if not (_same(s.mcp_token, token) or _same(s.claude_mcp_token, token)):
                return JSONResponse({"error": "unauthorized"}, status_code=401)
        return await call_next(request)

    @app.get("/healthz")
    async def healthz() -> dict:
        return {"ok": True, "bot_mode": s.bot_mode, "pending": len(hub.pending)}

    @app.post("/reply")
    async def reply_http(body: ReplyIn, request: Request):
        auth = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
        if not _same(s.mcp_token, auth):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        delivered = await hub.deliver(body.msg_id, body.text.strip()[:MAX_REPLY_CHARS], via="grokbot-http")
        return {"delivered": delivered}

    @app.get("/widget")
    async def widget_data(request: Request):
        """Polled by the phone for the glasses Dashboard widget. Same secret as the WebSocket, as ?token=."""
        if not _same(s.app_token, request.query_params.get("token", "")):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        reply_text = (hub.last_reply or {}).get("text") or None
        summary = await summaries.get(reply_text) if reply_text else None
        return widget.payload(now=time.time(), glasses_online=bool(hub._sessions), usage=usage,  # noqa: SLF001
                              reply_text=reply_text, reply_at=hub.last_reply_at, summary=summary)

    recordings: list[dict] = []

    @app.get("/debug/recordings.zip")
    async def recordings_zip(request: Request):
        """Your last RECORD_LAST utterances: WAV files + transcripts.jsonl. Bearer RELAY_APP_TOKEN."""
        auth = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
        if not _same(s.app_token, auth):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            lines = []
            for i, r in enumerate(recordings, 1):
                name = f"{i:03d}_{r['msg_id']}.wav"
                z.writestr(name, paxa.pcm16_to_wav(r["pcm"]))
                lines.append(json.dumps({k: v for k, v in r.items() if k != "pcm"} | {"file": name}, ensure_ascii=False))
            z.writestr("transcripts.jsonl", "\n".join(lines) + ("\n" if lines else ""))
        return Response(buf.getvalue(), media_type="application/zip",
                        headers={"Content-Disposition": "attachment; filename=recordings.zip"})

    @app.delete("/debug/recordings")
    async def recordings_clear(request: Request):
        auth = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
        if not _same(s.app_token, auth):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        recordings.clear()
        return {"cleared": True}

    # ----- glasses WebSocket ------------------------------------------------
    @app.websocket("/ws")
    async def glasses(ws: WebSocket):
        if not _same(s.app_token, ws.query_params.get("token", "")):
            await ws.close(code=4401)
            return
        await ws.accept()
        sid = uuid.uuid4().hex[:8]
        send_lock = asyncio.Lock()

        async def send(msg: dict) -> None:
            async with send_lock:
                await ws.send_text(json.dumps(msg, ensure_ascii=False))

        hub.add(sid, send)
        await send({"type": "ready", "bot_mode": s.bot_mode, "final_stt": s.final_stt, "live_stt": s.live_engine(),
                         "voice": voice.available(),
                         "confirm": True,
                         "engines": {n: s.keyed(n) for n in ("mai", "paxa", "gpt")}, "bots": s.bots()})
        await hub.flush(send)
        stt: SttSession | MaiLiveSession | None = None
        engine_pick: str | None = None  # final-pass engine chosen on the phone, per utterance
        bot_pick: str | None = None  # bot chosen on the phone, per utterance (None = BOT_MODE)
        live_for_utt = s.live_engine()  # streaming model for the utterance in progress
        utt_pcm: bytearray | None = None  # whole utterance, for the final pass and recordings
        raw_pcm: bytearray | None = None  # the same before voice matching; only while that is on
        matcher: voice.VoiceFilter | None = None
        sample_pcm: bytearray | None = None  # a voice sample being recorded
        hold_utt: int | None = None  # the app wants to confirm this utterance; its number for it

        async def on_text(text: str) -> None:
            await send({"type": "partial", "text": text})

        async def take_audio(audio: bytes) -> None:
            """Audio that may be transcribed: keep it for the final pass and stream it to the live STT."""
            nonlocal stt
            if not audio:
                return
            if utt_pcm is not None and len(utt_pcm) < MAX_UTTERANCE_BYTES:
                utt_pcm.extend(audio)
            if stt is not None:
                try:
                    await stt.feed(audio)
                except Exception as exc:  # noqa: BLE001 - Paxa can still save the turn
                    log.warning("Live STT (%s) dropped mid-utterance: %s", live_for_utt, exc)
                    await stt.close()
                    stt = None

        async def finish_utterance() -> None:
            nonlocal stt, utt_pcm, raw_pcm, matcher, engine_pick, bot_pick
            match, matcher = matcher, None
            if match is not None:
                await take_audio(await asyncio.to_thread(match.flush))
            session, stt = stt, None
            pcm, utt_pcm = utt_pcm, None
            raw, raw_pcm = raw_pcm, None
            if session is None and not pcm:
                return
            if match is not None:
                report = match.report()
                log.info("Voice match: kept %d ms, dropped %d ms, scores %s",
                         match.kept_ms, match.dropped_ms, report["scores"])
                await send(report)
                if not match.kept_ms:
                    if session is not None:
                        await session.close()
                    record(uuid.uuid4().hex[:12], bytes(raw or b""), voice=report)
                    await send({"type": "status", "text": "ไม่ได้ยินเสียงของคุณ"})  # "Did not hear your voice"
                    return
            grok_text, grok_error = "", ""
            if session is not None:
                try:
                    grok_text = await session.finish()
                except SttError as exc:
                    grok_error = str(exc)
            if grok_text:
                await send({"type": "partial", "text": grok_text})
            # The Paxa call takes a moment; run it outside the receive loop.
            asyncio.create_task(finalize(sid, grok_text, grok_error, bytes(pcm or b""), engine_pick, bot_pick,
                                         bytes(raw) if raw is not None else None, match.report() if match else None,
                                         hold_utt))

        try:
            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if msg.get("bytes") is not None:
                    audio = msg["bytes"]
                    if sample_pcm is not None:
                        if len(sample_pcm) < MAX_SAMPLE_BYTES:
                            sample_pcm.extend(audio)
                    elif matcher is None:
                        await take_audio(audio)
                    elif raw_pcm is not None and len(raw_pcm) < MAX_UTTERANCE_BYTES:
                        raw_pcm.extend(audio)
                        await take_audio(await asyncio.to_thread(matcher.feed, audio))
                    continue
                try:
                    data = json.loads(msg.get("text") or "{}")
                except json.JSONDecodeError:
                    continue
                kind = data.get("type")
                if kind == "start":
                    if stt is not None:
                        await stt.close()
                        stt = None
                    utt_pcm, raw_pcm, matcher, sample_pcm = bytearray(), None, None, None
                    if "voiceprint" in data:
                        try:
                            matcher = await asyncio.to_thread(voice_filter, data)
                            raw_pcm = bytearray()
                        except voice.VoiceError as exc:  # never fall back to transcribing everyone
                            utt_pcm = None
                            await send({"type": "error", "message": f"Voice matching: {exc}"})
                            continue
                    pick = data.get("final_stt")
                    engine_pick = pick if isinstance(pick, str) and pick in ("mai", "paxa", "gpt", "grok") else None
                    bot_pick = data.get("bot") if isinstance(data.get("bot"), str) else None
                    utt = data.get("utt")
                    hold_utt = (utt if isinstance(utt, int) else 0) if data.get("confirm") is True else None
                    raw_live = data.get("live_stt")
                    live_for_utt = s.live_engine(raw_live if isinstance(raw_live, str) else None)
                    # Off: keep the clip for the final pass and do not open a streaming session.
                    if live_for_utt == "off":
                        if s.final_chain_for(engine_pick) == []:
                            utt_pcm = None
                            await send({"type": "error", "message": "Streaming is off and no final-pass engine is set"})
                        else:
                            await send({"type": "status", "text": "listening"})
                    else:
                        stt = MaiLiveSession(s, on_text) if live_for_utt == "mai" else SttSession(s, on_text)
                        try:
                            await stt.open()
                            await send({"type": "status", "text": "listening"})
                        except SttError as exc:
                            stt = None
                            if s.final_chain_for(engine_pick) == []:
                                utt_pcm = None
                                await send({"type": "error", "message": str(exc)})
                            else:
                                log.warning("Live STT (%s) unavailable, final pass only this turn: %s", live_for_utt, exc)
                elif kind == "stop":
                    await finish_utterance()
                elif kind == "cancel":
                    if stt is not None:
                        await stt.close()
                    stt, utt_pcm, raw_pcm, matcher, sample_pcm = None, None, None, None, None
                elif kind == "enroll":
                    sample_pcm = bytearray()
                elif kind == "enroll_stop":
                    sample, sample_pcm = bytes(sample_pcm or b""), None
                    try:
                        if not voice.available():
                            raise voice.VoiceError("unavailable")
                        made = await asyncio.to_thread(lambda: voice.enroll(voice.load_engine(), sample))
                        await send({"type": "voiceprint", "voiceprint": voice.encode_print(made)})
                    except voice.VoiceError as exc:
                        await send({"type": "voiceprint", "error": str(exc)})
                elif kind in ("confirm", "drop"):
                    msg_id = str(data.get("msg_id"))
                    question = held.get(msg_id)
                    mine = question is not None and question.session_id == sid
                    if mine:
                        del held[msg_id]
                    if kind == "drop":
                        continue
                    if mine and time.monotonic() - question.since <= CONFIRM_LIMIT_S:
                        usage.add_chat()
                        # Outside the receive loop: plain Grok answers inside this call.
                        asyncio.create_task(route_to_bot(sid, msg_id, question.text, question.bot))
                    else:
                        await send({"type": "expired", "msg_id": msg_id})
                elif kind == "last":
                    for msg_id in list(hub.recent):
                        # Look it up now: a follow-up may have replaced it while the one before was being sent.
                        if reply := hub.recent.get(msg_id):
                            await send(reply)
                elif kind == "ping":
                    await send({"type": "pong"})
        except WebSocketDisconnect:
            pass
        finally:
            if stt is not None:
                await stt.close()
            hub.remove(sid)
            for msg_id in [m for m, q in held.items() if q.session_id == sid]:
                del held[msg_id]  # nobody can see it any more

    def voice_filter(start: dict) -> voice.VoiceFilter:
        if not voice.available():
            raise voice.VoiceError("this relay has no voice models")
        engine, low = voice.load_engine(), start.get("voice_min")
        voiceprint = voice.decode_print(start["voiceprint"])
        if voiceprint.shape != engine.embed(np.ones(voice.RATE, dtype="<i2")).shape:
            raise voice.VoiceError("the voice sample is from another model, record it again")
        ok = isinstance(low, (int, float)) and 0 < low < 1
        return voice.VoiceFilter(engine, voiceprint, float(low) if ok else voice.DEFAULT_MIN)

    def record(msg_id: str, pcm: bytes, **details) -> None:
        """Keep a clip for GET /debug/recordings.zip, when RECORD_LAST is on."""
        if s.record_last > 0 and pcm:
            recordings.append({"msg_id": msg_id, "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
                               "seconds": round(len(pcm) / 32000, 2), "grok_stream": "", "final": "", **details,
                               "pcm": pcm})
            del recordings[: max(0, len(recordings) - s.record_last)]

    async def finalize(sid: str, grok_text: str, grok_error: str, pcm: bytes, pick: str | None = None,
                       bot_pick: str | None = None, raw: bytes | None = None,
                       voice_report: dict | None = None, hold_utt: int | None = None) -> None:
        """Pick the final transcript (MAI on the whole clip, then Paxa, else Grok) and hand it to the bot.

        raw: the clip before voice matching, which is what the recordings keep (to tune the threshold).
        With hold_utt the app gets the text first, and only its "confirm" hands it to the bot.
        """
        text, engine, final_text, final_error = grok_text, "grok", "", ""
        engine_used, errors = "", {}
        chain = s.final_chain_for(pick)
        if chain and len(pcm) >= MIN_UTTERANCE_BYTES:
            await notify(sid, {"type": "status", "text": "finalizing"})
            wav = paxa.pcm16_to_wav(pcm)
            for name in chain:  # the chosen engine first, then a keyed backup
                try:
                    if name == "mai":
                        final_text = await azure_mai.transcribe(s, http, wav)
                    elif name == "gpt":
                        final_text = await openai_stt.transcribe(s, http, wav)
                    else:
                        final_text = await paxa.transcribe(s, http, wav)
                except (paxa.PaxaError, azure_mai.MaiError, openai_stt.OpenAiSttError) as exc:
                    errors[name] = str(exc)
                    log.warning("%s; trying next engine / Grok text", exc)
                    continue
                if final_text:
                    text, engine, engine_used = final_text, name, name
                    break
        final_error = "; ".join(errors.values())
        if pcm:
            usage.add_audio(len(pcm) / 32000)  # PCM16 mono 16 kHz
        msg_id = uuid.uuid4().hex[:12]
        used = engine_used or (pick or s.final_stt)
        record(msg_id, raw if raw is not None else pcm, **{
            "grok_stream": grok_text, "final_engine": used, "final": final_text,
            used: final_text,  # also under the engine's own name, for score_stt.py
            "errors": {"grok": grok_error, **errors},
            **({"voice": voice_report} if voice_report else {}),
        })
        if not text:
            await notify(sid, {"type": "error", "message": grok_error or final_error} if (grok_error or final_error)
                         else {"type": "status", "text": "ไม่ได้ยินเสียงพูด"})  # "Heard nothing"
            return
        bot_name = s.bot_for(bot_pick)
        if bot_pick and bot_pick != bot_name:
            log.warning("Bot %r picked on the phone is not set up on this relay; using %s", bot_pick, bot_name)
        if hold_utt is not None:
            if sid not in hub._sessions:  # noqa: SLF001 - the link dropped meanwhile: nobody saw the text
                log.info("Link dropped before %s could be shown: not sent", msg_id)
                return
            held[msg_id] = Held(text=text, session_id=sid, bot=bot_name)
            await notify(sid, {"type": "hold", "msg_id": msg_id, "text": text, "stt": engine, "utt": hold_utt})
            return
        await notify(sid, {"type": "sent", "msg_id": msg_id, "text": text, "stt": engine, "bot": bot_name})
        usage.add_chat()
        await route_to_bot(sid, msg_id, text, bot_name)

    async def route_to_bot(sid: str, msg_id: str, text: str, bot_name: str) -> None:
        p = Pending(msg_id=msg_id, text=text, session_id=sid, bot=bot_name)
        hub.track(p)
        asked_bot[msg_id] = bot_name
        hub.log_question(msg_id, text, bot_name)
        for old in list(asked_bot)[:-50]:
            del asked_bot[old]
        try:
            if bot_name == "xai":
                answer = await bot.ask_xai(s, http, text)
                await hub.deliver(msg_id, answer, via="xai")
                return
            if bot_name == "grokchat" and chat is not None:
                p.timeout_task = asyncio.create_task(grokchat_turn(p, chat))
                return
            if bot_name == "claude":
                turns = hub.recent_turns()
                hub.remember(msg_id, text)
                await bot.send_to_claude(s, http, msg_id, text, turns)
            else:
                await bot.send_to_grokbot(s, http, msg_id, text)
            p.timeout_task = asyncio.create_task(reply_timeout(p))
        except bot.BotError as exc:
            hub.pending.pop(msg_id, None)
            log.error("%s", exc)
            if s.fallback_to_xai and bot_name in ("grokbot", "grokchat", "claude"):
                await fallback(p, reason=str(exc))
            else:
                await notify(sid, {"type": "error", "message": str(exc)})

    async def grokchat_turn(p: Pending, chat: GrokChat) -> None:
        """Send into the Bot's chat and wait for its first reply, bounded by REPLY_TIMEOUT_S."""
        started = time.monotonic()
        gen = chat.converse(p.text)
        try:
            await _grokchat_turn(p, chat, gen, started)
        finally:
            await gen.aclose()

    async def _grokchat_turn(p: Pending, chat: GrokChat, gen, started: float) -> None:
        try:
            answer = await asyncio.wait_for(gen.__anext__(), s.reply_timeout_for("grokchat"))
        except asyncio.TimeoutError:
            if p.msg_id not in hub.pending:
                return
            log.warning("Grok Bot chat gave no reply for %s within %.1fs", p.msg_id, s.reply_timeout_for("grokchat"))
            if s.fallback_to_xai:
                await fallback(p, reason="timeout")
            else:
                hub.pending.pop(p.msg_id, None)
                await notify(p.session_id, {"type": "status", "text": no_reply(p.bot)})
            return
        except bot.BotError as exc:
            log.error("%s", exc)
            if p.msg_id not in hub.pending:
                return
            if s.fallback_to_xai:
                await fallback(p, reason=str(exc))
            else:
                hub.pending.pop(p.msg_id, None)
                await notify(p.session_id, {"type": "error", "message": str(exc)})
            return
        except Exception as exc:  # noqa: BLE001 - malformed Cursor response etc.; CancelledError is not an Exception
            log.exception("Grok Bot chat failed unexpectedly for %s", p.msg_id)
            if p.msg_id not in hub.pending:
                return
            if s.fallback_to_xai:
                await fallback(p, reason=f"unexpected error: {exc}")
            else:
                hub.pending.pop(p.msg_id, None)
                await notify(p.session_id, {"type": "error", "message": "Grok Bot chat error"})
            return
        if p.msg_id not in hub.pending:
            return  # already answered elsewhere; do not misroute a late result
        log.info("Grok Bot chat replied to %s in %.1fs", p.msg_id, time.monotonic() - started)
        # This task IS p.timeout_task; hub.deliver cancels that, which would abort our own send.
        p.timeout_task = None
        await hub.deliver(p.msg_id, answer.strip()[:MAX_REPLY_CHARS], via="grokchat")
        # The Bot often sends an ack first; show later messages by re-delivering the longer text.
        combined = answer
        try:
            async for more in gen:
                combined = f"{combined}\n\n{more}"
                hub.track(Pending(msg_id=p.msg_id, text=p.text, session_id=p.session_id, bot=p.bot))
                await hub.deliver(p.msg_id, combined.strip()[:MAX_REPLY_CHARS], via="grokchat")
        except Exception:  # noqa: BLE001 - the first answer is already shown
            log.exception("Grok Bot chat follow-up failed for %s", p.msg_id)

    async def reply_timeout(p: Pending) -> None:
        await asyncio.sleep(s.reply_timeout_for(p.bot))
        if p.msg_id not in hub.pending:
            return  # answered in time
        if s.fallback_to_xai:
            await fallback(p, reason="timeout")
        else:
            hub.pending.pop(p.msg_id, None)
            await notify(p.session_id, {"type": "status", "text": no_reply(p.bot)})

    async def fallback(p: Pending, reason: str) -> None:
        log.info("Falling back to plain Grok for %s (%s)", p.msg_id, reason)
        hub.track(Pending(msg_id=p.msg_id, text=p.text, session_id=p.session_id, bot=p.bot))
        try:
            answer = await bot.ask_xai(s, http, p.text)
            await hub.deliver(p.msg_id, answer, via="xai-fallback")
        except bot.BotError as exc:
            hub.pending.pop(p.msg_id, None)
            await notify(p.session_id, {"type": "error", "message": str(exc)})

    async def notify(sid: str, msg: dict) -> None:
        send = hub._sessions.get(sid)  # noqa: SLF001 - internal helper
        if send:
            with contextlib.suppress(Exception):
                await send(msg)

    app.mount("/", mcp_app)  # serves POST /mcp; mounted last so FastAPI routes win
    app.state.hub = hub
    return app
