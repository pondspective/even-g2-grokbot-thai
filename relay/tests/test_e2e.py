"""End to end: fake glasses -> relay -> fake Grok STT -> fake Grok Bot -> MCP reply -> glasses.

Nothing here touches xAI. The fake Bot answers the way the real routine is told to:
it calls the relay's MCP tool `reply_to_glasses` over streamable HTTP.
"""

from __future__ import annotations

import asyncio
import json
import os
import socket

import httpx
import pytest
import uvicorn
import websockets
from fastapi import FastAPI, Request
from mcp.client.session import ClientSession
from mcp.client.streamable_http import streamable_http_client


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


async def start_uvicorn(app, port: int) -> uvicorn.Server:
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.02)
    return server


async def fake_stt(ws: websockets.ServerConnection):
    """Mimics wss://api.x.ai/v1/stt closely enough for the relay."""
    req = ws.request
    assert req.headers.get("Authorization") == "Bearer test-xai"
    assert "language=th" in req.path and "sample_rate=16000" in req.path
    await ws.send(json.dumps({"type": "transcript.created"}))
    got = 0
    sent_chunk = False
    async for msg in ws:
        if isinstance(msg, bytes):
            got += len(msg)
            if got >= 3200 and not sent_chunk:
                await ws.send(json.dumps({"type": "transcript.partial", "text": "สวัสดี", "is_final": False}))
                await ws.send(json.dumps({"type": "transcript.partial", "text": "สวัสดีครับ", "is_final": True}))
                sent_chunk = True
            continue
        if json.loads(msg).get("type") == "audio.done":
            # Real Grok: more is_final chunks, then speech_final repeating the whole phrase.
            await ws.send(json.dumps({"type": "transcript.partial", "text": "พรุ่งนี้ฝนตกไหม", "is_final": True}))
            await ws.send(json.dumps({
                "type": "transcript.partial", "text": "สวัสดีครับ พรุ่งนี้ฝนตกไหม", "is_final": True, "speech_final": True,
            }))
            await ws.send(json.dumps({"type": "transcript.done", "duration": 1.2}))
            return


@pytest.mark.asyncio
async def test_round_trip():
    relay_port, bot_port, stt_port = free_port(), free_port(), free_port()
    relay_url = f"http://127.0.0.1:{relay_port}"
    webhook_calls: list[dict] = []

    # Fake Grok Bot: accepts the webhook, then "thinks" and calls our MCP tool.
    bot_app = FastAPI()

    @bot_app.post("/hook")
    async def hook(request: Request):
        assert request.headers["authorization"] == "Bearer test-hook"
        body = await request.json()
        webhook_calls.append(body)

        async def answer():
            async with httpx.AsyncClient(headers={"Authorization": "Bearer test-mcp"}) as hc:
                async with streamable_http_client(f"{relay_url}/mcp", http_client=hc) as (r, w, *_):
                    async with ClientSession(r, w) as session:
                        await session.initialize()
                        tools = await session.list_tools()
                        assert "reply_to_glasses" in [t.name for t in tools.tools]
                        res = await session.call_tool(
                            "reply_to_glasses", {"msg_id": body["msg_id"], "text": "พรุ่งนี้มีโอกาสฝนตก 60%"}
                        )
                        assert "Shown" in res.content[0].text

        asyncio.create_task(answer())
        return {"ok": True}

    os.environ.update({
        "RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
        "XAI_STT_URL": f"ws://127.0.0.1:{stt_port}/v1/stt",
        "GROKBOT_WEBHOOK_URL": f"http://127.0.0.1:{bot_port}/hook", "GROKBOT_WEBHOOK_KEY": "test-hook",
        "BOT_MODE": "grokbot", "FINAL_STT": "grok", "RECORD_LAST": "0",
    })
    from relay.main import create_app  # import after env is set

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    bot = await start_uvicorn(bot_app, bot_port)
    try:
        # Wrong token is refused.
        with pytest.raises(websockets.InvalidStatus):
            async with websockets.connect(f"ws://127.0.0.1:{relay_port}/ws?token=nope") as bad:
                await bad.recv()

        # MCP without the bearer token is refused.
        async with httpx.AsyncClient() as hc:
            assert (await hc.post(f"{relay_url}/mcp", json={})).status_code == 401
            # /reply: refused without the bearer, accepted with it (regression: used to 422).
            body = {"msg_id": "x", "text": "hi"}
            assert (await hc.post(f"{relay_url}/reply", json=body)).status_code == 401
            ok = await hc.post(f"{relay_url}/reply", json=body, headers={"Authorization": "Bearer test-mcp"})
            assert ok.status_code == 200 and ok.json() == {"delivered": False}  # no glasses connected yet: queued

        async with websockets.connect(f"ws://127.0.0.1:{relay_port}/ws?token=test-app") as ws:
            assert json.loads(await ws.recv())["type"] == "ready"
            queued = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))  # the offline reply, right after ready
            assert (queued["type"], queued["msg_id"], queued["text"]) == ("reply", "x", "hi")
            await ws.send(json.dumps({"type": "start"}))
            for _ in range(10):  # 1 s of silence, 100 ms frames
                await ws.send(b"\x00\x00" * 1600)
            seen: list[dict] = []
            await ws.send(json.dumps({"type": "stop"}))
            while True:
                m = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                seen.append(m)
                if m["type"] == "reply":
                    break
                if m["type"] == "error":
                    pytest.fail(m)
            kinds = [m["type"] for m in seen]
            sent = next(m for m in seen if m["type"] == "sent")
            reply = seen[-1]
            assert "partial" in kinds
            assert sent["text"] == "สวัสดีครับ พรุ่งนี้ฝนตกไหม"
            assert webhook_calls[0]["text"] == sent["text"] and webhook_calls[0]["lang"] == "th"
            assert reply["msg_id"] == sent["msg_id"] and reply["text"] == "พรุ่งนี้มีโอกาสฝนตก 60%"
            assert reply["via"] == "grokbot"
    finally:
        relay.should_exit = True
        bot.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_timeout_falls_back_to_plain_grok():
    relay_port, bot_port, stt_port = free_port(), free_port(), free_port()
    fake = FastAPI()

    @fake.post("/hook")
    async def hook():
        return {"ok": True}  # run "starts" but the Bot never replies

    @fake.post("/chat")
    async def chat(request: Request):
        body = await request.json()
        assert body["messages"][-1]["content"] == "สวัสดีครับ พรุ่งนี้ฝนตกไหม"
        return {"choices": [{"message": {"content": "ตอบจาก Grok โดยตรง"}}]}

    os.environ.update({
        "RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
        "XAI_STT_URL": f"ws://127.0.0.1:{stt_port}/v1/stt",
        "GROKBOT_WEBHOOK_URL": f"http://127.0.0.1:{bot_port}/hook", "GROKBOT_WEBHOOK_KEY": "test-hook",
        "XAI_CHAT_URL": f"http://127.0.0.1:{bot_port}/chat",
        "BOT_MODE": "grokbot", "REPLY_TIMEOUT_S": "0.5", "FALLBACK_TO_XAI": "true", "FINAL_STT": "grok",
    })
    from relay.main import create_app

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    bot = await start_uvicorn(fake, bot_port)
    try:
        async with websockets.connect(f"ws://127.0.0.1:{relay_port}/ws?token=test-app") as ws:
            await ws.recv()
            await ws.send(json.dumps({"type": "start"}))
            for _ in range(5):
                await ws.send(b"\x00\x00" * 1600)
            await ws.send(json.dumps({"type": "stop"}))
            while True:
                m = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                if m["type"] == "reply":
                    break
            assert m["via"] == "xai-fallback" and m["text"] == "ตอบจาก Grok โดยตรง"
    finally:
        relay.should_exit = True
        bot.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


def _grokchat_fake(reply_text: str | None, sent: list[str], late_reply: bool = False, polls: dict | None = None,
                   followup: str | None = None) -> FastAPI:
    """Fake Cursor GrokBotService + xAI /chat. reply_text=None: the Bot never answers."""
    import base64

    fake = FastAPI()
    entries: list[dict] = []

    def b64(content: str) -> str:
        return base64.b64encode(json.dumps({"message": {"content": content}}).encode()).decode()

    @fake.post("/auth/exchange_user_api_key")
    async def exchange():
        return {"accessToken": "t"}

    @fake.post("/aiserver.v1.GrokBotService/ListGrokBotAgents")
    async def agents():
        return {"agents": [{"name": "Jarvis", "agentId": "a1", "viewerSessionId": "s1"}]}

    @fake.post("/aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries")
    async def entries_():
        if polls is not None:
            polls["n"] = polls.get("n", 0) + 1
        return {"entries": entries}

    @fake.post("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")
    async def send(request: Request):
        body = await request.json()
        sent.append(body["text"])
        if reply_text is not None:
            entries.append({"seq": "1", "entryKind": "send-message", "body": b64(reply_text)})
            if followup is not None:
                entries.append({"seq": "2", "entryKind": "send-message", "body": b64(followup)})
        return {"dispatched": True}

    @fake.post("/chat")
    async def chat():
        if polls is not None:
            polls["at_fallback"] = polls.get("n", 0)
        if late_reply:  # the Bot answers only after the fallback has fired
            entries.append({"seq": "2", "entryKind": "send-message", "body": b64("คำตอบมาช้า")})
        return {"choices": [{"message": {"content": "ตอบจาก Grok โดยตรง"}}]}

    return fake


async def _grokchat_run(reply_text: str | None, reply_timeout: str, expect_quiet: bool = False,
                        late_reply: bool = False, slow_send: float = 0.0, polls: dict | None = None,
                        followup: str | None = None, followup_quiet: str = "0.2", want_replies: int = 1):
    relay_port, cursor_port, stt_port = free_port(), free_port(), free_port()
    sent: list[str] = []
    os.environ.update({
        "RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
        "XAI_STT_URL": f"ws://127.0.0.1:{stt_port}/v1/stt",
        "XAI_CHAT_URL": f"http://127.0.0.1:{cursor_port}/chat",
        "BOT_MODE": "grokchat", "CURSOR_API_KEY": "test-cursor",
        "CURSOR_API_URL": f"http://127.0.0.1:{cursor_port}", "GROKBOT_NAME": "Jarvis",
        "GROKCHAT_POLL_S": "0.05", "REPLY_TIMEOUT_S": reply_timeout,
        "FALLBACK_TO_XAI": "true", "FINAL_STT": "grok", "LIVE_STT": "grok",
        "GROKCHAT_FOLLOWUP_QUIET_S": followup_quiet, "GROKCHAT_LATE_MAX_S": "0",
    })
    from relay.main import create_app

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    app = create_app()
    relay = await start_uvicorn(app, relay_port)
    cursor = await start_uvicorn(_grokchat_fake(reply_text, sent, late_reply, polls, followup), cursor_port)
    try:
        async with websockets.connect(f"ws://127.0.0.1:{relay_port}/ws?token=test-app") as ws:
            await ws.recv()
            if slow_send:  # a sender that really suspends, like a backed-up socket
                hub = app.state.hub
                for sid, orig in list(hub._sessions.items()):
                    async def slow(msg, orig=orig):
                        await asyncio.sleep(slow_send)
                        await orig(msg)
                    hub._sessions[sid] = slow
            await ws.send(json.dumps({"type": "start"}))
            for _ in range(5):
                await ws.send(b"\x00\x00" * 1600)
            await ws.send(json.dumps({"type": "stop"}))
            sent_msg = None
            replies = []
            while True:
                m = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                if m["type"] == "sent":
                    sent_msg = m
                if m["type"] == "reply":
                    replies.append(m)
                    if len(replies) >= want_replies:
                        break
            extra = None
            if expect_quiet:
                await asyncio.sleep(0.5)
                try:
                    extra = await asyncio.wait_for(ws.recv(), timeout=0.1)
                except asyncio.TimeoutError:
                    extra = None
            if want_replies > 1:
                return replies, sent_msg, sent, extra
            return m, sent_msg, sent, extra
    finally:
        relay.should_exit = True
        cursor.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_grokchat_round_trip():
    m, sent_msg, sent, _ = await _grokchat_run("พรุ่งนี้มีโอกาสฝนตก 60%", "10")
    assert m["via"] == "grokchat" and m["text"] == "พรุ่งนี้มีโอกาสฝนตก 60%"
    assert m["msg_id"] == sent_msg["msg_id"]
    assert len(sent) == 1 and sent[0].endswith("สวัสดีครับ พรุ่งนี้ฝนตกไหม")


@pytest.mark.asyncio
async def test_grokchat_timeout_falls_back():
    polls: dict = {}
    m, _, sent, extra = await _grokchat_run(None, "0.5", expect_quiet=True, late_reply=True, polls=polls)
    assert m["via"] == "xai-fallback" and m["text"] == "ตอบจาก Grok โดยตรง"
    assert len(sent) == 1
    assert extra is None  # poll task was cancelled: the late Bot reply must not show up


@pytest.mark.asyncio
async def test_grokchat_reply_survives_slow_send():
    # deliver() must not cancel the very task that is delivering when the socket send suspends.
    m, sent_msg, _, _ = await _grokchat_run("ตอบแล้ว", "10", slow_send=0.2)
    assert m["via"] == "grokchat" and m["text"] == "ตอบแล้ว" and m["msg_id"] == sent_msg["msg_id"]


@pytest.mark.asyncio
async def test_grokchat_poll_stops_after_fallback():
    polls: dict = {}
    m, *_ = await _grokchat_run(None, "0.5", expect_quiet=True, polls=polls)
    assert m["via"] == "xai-fallback"
    # 0.5 s of quiet at 0.05 s polling would add ~10 polls if the poll loop leaked.
    assert polls["n"] - polls["at_fallback"] <= 1


@pytest.mark.asyncio
async def test_grokchat_followup_updates_reply():
    replies, sent_msg, _, _ = await _grokchat_run(
        "ack", "10", followup="answer", followup_quiet="0.3", want_replies=2
    )
    assert [r["msg_id"] for r in replies] == [sent_msg["msg_id"]] * 2
    assert replies[0]["text"] == "ack"
    assert replies[1]["text"] == "ack\n\nanswer" and replies[1]["via"] == "grokchat"
