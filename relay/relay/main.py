"""Relay between the Even G2 app, Grok STT and Grok Bot (or a Claude Code routine).

Endpoints
  GET  /healthz              liveness
  WS   /ws?token=...          the glasses app (PCM in, Thai text out)
  POST /mcp                   MCP server (Bearer MCP_TOKEN or CLAUDE_MCP_TOKEN): `reply_to_glasses`, `show_on_glasses`
  POST /reply                 same as the tool, as plain JSON (Bearer MCP_TOKEN)
  GET  /widget?token=...      Dashboard widget data: status, usage, English summary of the last reply

WebSocket protocol with the app
  app -> relay   binary            PCM16 LE, 16 kHz, mono (straight from audioEvent.audioPcm)
  app -> relay   {"type":"start"}  begin an utterance
  app -> relay   {"type":"stop"}   end it; transcript goes to Grok Bot
  app -> relay   {"type":"cancel"} drop it
  relay -> app   {"type":"ready"} | {"type":"partial","text"} | {"type":"sent","msg_id","text"}
                 {"type":"status","text"} | {"type":"reply","msg_id","text","via"} | {"type":"error","message"}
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

import httpx
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response
from mcp.server.mcpserver import MCPServer
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import BaseModel

from . import azure_mai, bot, openai_stt, paxa, widget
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
MIN_UTTERANCE_BYTES = 16000 * 2 // 4  # under 0.25 s is not worth a Paxa call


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
        await send({"type": "ready", "bot_mode": s.bot_mode, "final_stt": s.final_stt, "live_stt": s.live_stt,
                         "engines": {n: s.keyed(n) for n in ("mai", "paxa", "gpt")}, "bots": s.bots()})
        await hub.flush(send)
        stt: SttSession | MaiLiveSession | None = None
        engine_pick: str | None = None  # final-pass engine chosen on the phone's settings page, per utterance
        bot_pick: str | None = None  # bot chosen on the phone, per utterance (None = BOT_MODE)
        utt_pcm: bytearray | None = None  # whole utterance, for the Paxa pass and recordings

        async def on_text(text: str) -> None:
            await send({"type": "partial", "text": text})

        async def finish_utterance() -> None:
            nonlocal stt, utt_pcm, engine_pick, bot_pick
            session, stt = stt, None
            pcm, utt_pcm = utt_pcm, None
            if session is None and not pcm:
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
            asyncio.create_task(finalize(sid, grok_text, grok_error, bytes(pcm or b""), engine_pick, bot_pick))

        try:
            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if msg.get("bytes") is not None:
                    if utt_pcm is not None and len(utt_pcm) < MAX_UTTERANCE_BYTES:
                        utt_pcm.extend(msg["bytes"])
                    if stt is not None:
                        try:
                            await stt.feed(msg["bytes"])
                        except Exception as exc:  # noqa: BLE001 - Paxa can still save the turn
                            log.warning("Live STT (%s) dropped mid-utterance: %s", s.live_stt, exc)
                            await stt.close()
                            stt = None
                    continue
                try:
                    data = json.loads(msg.get("text") or "{}")
                except json.JSONDecodeError:
                    continue
                kind = data.get("type")
                if kind == "start":
                    if stt is not None:
                        await stt.close()
                    utt_pcm = bytearray()
                    pick = data.get("final_stt")
                    engine_pick = pick if isinstance(pick, str) and pick in ("mai", "paxa", "gpt", "grok") else None
                    bot_pick = data.get("bot") if isinstance(data.get("bot"), str) else None
                    stt = MaiLiveSession(s, on_text) if s.live_stt == "mai" else SttSession(s, on_text)
                    try:
                        await stt.open()
                        await send({"type": "status", "text": "listening"})
                    except SttError as exc:
                        stt = None
                        if s.final_chain_for(engine_pick) == []:
                            utt_pcm = None
                            await send({"type": "error", "message": str(exc)})
                        else:
                            log.warning("Live STT (%s) unavailable, final pass only this turn: %s", s.live_stt, exc)
                elif kind == "stop":
                    await finish_utterance()
                elif kind == "cancel":
                    if stt is not None:
                        await stt.close()
                    stt, utt_pcm = None, None
                elif kind == "last" and hub.last_reply:
                    await send(hub.last_reply)
                elif kind == "ping":
                    await send({"type": "pong"})
        except WebSocketDisconnect:
            pass
        finally:
            if stt is not None:
                await stt.close()
            hub.remove(sid)

    async def finalize(sid: str, grok_text: str, grok_error: str, pcm: bytes, pick: str | None = None,
                       bot_pick: str | None = None) -> None:
        """Pick the final transcript (MAI on the whole clip, then Paxa, else Grok) and hand it to the bot."""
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
        if s.record_last > 0 and pcm:
            recordings.append({
                "msg_id": msg_id, "ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "seconds": round(len(pcm) / 32000, 2),
                "grok_stream": grok_text, "final_engine": engine_used or (pick or s.final_stt), "final": final_text,
                (engine_used or (pick or s.final_stt)): final_text,  # also under the engine's own name, for score_stt.py
                "errors": {"grok": grok_error, **errors},
                "pcm": pcm,
            })
            del recordings[: max(0, len(recordings) - s.record_last)]
        if not text:
            await notify(sid, {"type": "error", "message": grok_error or final_error} if (grok_error or final_error)
                         else {"type": "status", "text": "ไม่ได้ยินเสียงพูด"})  # "Heard nothing"
            return
        bot_name = s.bot_for(bot_pick)
        if bot_pick and bot_pick != bot_name:
            log.warning("Bot %r picked on the phone is not set up on this relay; using %s", bot_pick, bot_name)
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
