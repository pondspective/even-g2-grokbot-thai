"""The "swipe to stop" window (issue #19): the relay holds a question until the app says to send it."""

from __future__ import annotations

import asyncio
import contextlib
import json

import pytest
import websockets
from fastapi import FastAPI, Request
from test_e2e import _grokchat_fake, fake_stt, free_port, start_uvicorn

TEXT = "สวัสดีครับ พรุ่งนี้ฝนตกไหม"  # what fake_stt hears
QUIET_S = 0.4  # long enough for a wrongly sent question to reach the fake Bot


class Rig:
    def __init__(self, port: int, asked: list[str], app: FastAPI) -> None:
        self.port, self.asked, self.app = port, asked, app

    @contextlib.asynccontextmanager
    async def glasses(self):
        async with websockets.connect(f"ws://127.0.0.1:{self.port}/ws?token=test-app") as ws:
            self.ready = json.loads(await ws.recv())
            yield ws


@contextlib.asynccontextmanager
async def rig(monkeypatch, bot_mode: str = "xai"):
    """The relay with a fake STT and a fake Bot. `asked` lists every question that reached any Bot or plain Grok."""
    relay_port, bot_port, stt_port = free_port(), free_port(), free_port()
    asked: list[str] = []
    fake = FastAPI()

    @fake.post("/hook")
    async def hook(request: Request):
        asked.append((await request.json())["text"])
        return {"ok": True}

    @fake.post("/chat")
    async def chat(request: Request):
        asked.append((await request.json())["messages"][-1]["content"])
        return {"choices": [{"message": {"content": "ตอบ"}}]}

    @fake.post("/paxa")
    async def slow_paxa():
        await asyncio.sleep(0.2)  # time to drop the link while the final transcript is being made
        return {"text": TEXT}

    fake.mount("/cursor", _grokchat_fake("ตอบ", asked))
    for k, v in {
        "RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
        "XAI_STT_URL": f"ws://127.0.0.1:{stt_port}/v1/stt", "XAI_CHAT_URL": f"http://127.0.0.1:{bot_port}/chat",
        "GROKBOT_WEBHOOK_URL": f"http://127.0.0.1:{bot_port}/hook", "GROKBOT_WEBHOOK_KEY": "test-hook",
        "CURSOR_API_KEY": "test-cursor", "CURSOR_API_URL": f"http://127.0.0.1:{bot_port}/cursor", "GROKBOT_NAME": "Jarvis",
        "GROKCHAT_POLL_S": "0.05", "GROKCHAT_FOLLOWUP_QUIET_S": "0.1", "GROKCHAT_LATE_MAX_S": "0",
        "PAXA_API_KEY": "test-paxa", "PAXA_URL": f"http://127.0.0.1:{bot_port}/paxa",
        "BOT_MODE": bot_mode, "REPLY_TIMEOUT_S": "0.1", "FALLBACK_TO_XAI": "true",
        "FINAL_STT": "grok", "LIVE_STT": "grok", "RECORD_LAST": "0",
    }.items():
        monkeypatch.setenv(k, v)
    from relay.main import create_app

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    app = create_app()
    relay = await start_uvicorn(app, relay_port)
    bot = await start_uvicorn(fake, bot_port)
    try:
        yield Rig(relay_port, asked, app)
    finally:
        relay.should_exit = bot.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.1)


async def until(ws, kind: str) -> dict:
    while True:
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if m["type"] == kind:
            return m


async def speak(ws, **start) -> None:
    await ws.send(json.dumps({"type": "start", **start}))
    for _ in range(3):
        await ws.send(b"\x00\x00" * 1600)
    await ws.send(json.dumps({"type": "stop"}))


async def say(ws, kind: str, msg_id: str) -> None:
    await ws.send(json.dumps({"type": kind, "msg_id": msg_id}))


@pytest.mark.asyncio
async def test_the_relay_announces_that_it_can_hold_questions(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses():
        assert r.ready["confirm"] is True


@pytest.mark.asyncio
async def test_a_held_question_shows_its_text_and_waits(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses() as ws:
        await speak(ws, confirm=True, utt=7)
        held = await until(ws, "hold")
        assert (held["text"], held["utt"], held["stt"]) == (TEXT, 7, "grok")
        await asyncio.sleep(QUIET_S)
        assert r.asked == []


@pytest.mark.asyncio
async def test_a_confirmed_question_reaches_the_bot_once_even_if_confirmed_twice(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses() as ws:
        await speak(ws, confirm=True, utt=1)
        held = await until(ws, "hold")
        await say(ws, "confirm", held["msg_id"])
        await say(ws, "confirm", held["msg_id"])
        reply = await until(ws, "reply")
        assert (reply["msg_id"], reply["question"]) == (held["msg_id"], TEXT)
        await asyncio.sleep(QUIET_S)
        assert r.asked == [TEXT]


@pytest.mark.asyncio
@pytest.mark.parametrize("bot_mode", ["xai", "grokbot", "grokchat"])
async def test_a_dropped_question_never_reaches_any_bot(monkeypatch, bot_mode):
    async with rig(monkeypatch, bot_mode) as r, r.glasses() as ws:
        await speak(ws, confirm=True, utt=1)
        held = await until(ws, "hold")
        await say(ws, "drop", held["msg_id"])
        await say(ws, "confirm", held["msg_id"])  # too late: it is gone
        assert (await until(ws, "expired"))["msg_id"] == held["msg_id"]
        await asyncio.sleep(QUIET_S)
        assert r.asked == []


@pytest.mark.asyncio
@pytest.mark.parametrize("bot_mode", ["xai", "grokbot", "grokchat"])
async def test_an_app_that_does_not_ask_for_the_window_sends_at_once(monkeypatch, bot_mode):
    async with rig(monkeypatch, bot_mode) as r, r.glasses() as ws:
        await speak(ws)
        assert (await until(ws, "sent"))["text"] == TEXT
        await until(ws, "reply")
        assert r.asked[0].endswith(TEXT)


@pytest.mark.asyncio
async def test_a_late_confirm_is_refused(monkeypatch):
    monkeypatch.setattr("relay.main.CONFIRM_LIMIT_S", 0.1)
    async with rig(monkeypatch) as r, r.glasses() as ws:
        await speak(ws, confirm=True, utt=1)
        held = await until(ws, "hold")
        await asyncio.sleep(0.2)
        await say(ws, "confirm", held["msg_id"])
        assert (await until(ws, "expired"))["msg_id"] == held["msg_id"]
        await asyncio.sleep(QUIET_S)
        assert r.asked == []


@pytest.mark.asyncio
async def test_a_question_held_when_the_link_drops_cannot_be_sent_after_a_reconnect(monkeypatch):
    async with rig(monkeypatch) as r:
        async with r.glasses() as ws:
            await speak(ws, confirm=True, utt=1)
            held = await until(ws, "hold")
        async with r.glasses() as ws:
            await say(ws, "confirm", held["msg_id"])
            assert (await until(ws, "expired"))["msg_id"] == held["msg_id"]
            await asyncio.sleep(QUIET_S)
        assert r.asked == []


@pytest.mark.asyncio
async def test_another_connection_cannot_confirm_a_question_it_does_not_show(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses() as ws, r.glasses() as other:
        await speak(ws, confirm=True, utt=1)
        held = await until(ws, "hold")
        await say(other, "confirm", held["msg_id"])
        await until(other, "expired")
        await asyncio.sleep(QUIET_S)
        assert r.asked == []
        await say(ws, "confirm", held["msg_id"])  # the one that shows it still can
        await until(ws, "reply")


@pytest.mark.asyncio
@pytest.mark.parametrize("window, asked", [({"confirm": True, "utt": 1}, []), ({}, [TEXT])])
async def test_a_link_that_drops_before_the_transcript_is_ready(monkeypatch, window, asked):
    """With the window nothing is sent: nobody saw the text. Without it, the question still goes, as before."""
    async with rig(monkeypatch) as r:
        async with r.glasses() as ws:
            await speak(ws, final_stt="paxa", live_stt="off", **window)
            while (await until(ws, "status"))["text"] != "finalizing":
                pass
        await asyncio.sleep(0.2 + QUIET_S)
        assert r.asked == asked


@pytest.mark.asyncio
async def test_only_confirmed_questions_count_as_chats(monkeypatch):
    import httpx

    async def usage() -> str:
        async with httpx.AsyncClient() as hc:
            r_ = await hc.get(f"http://127.0.0.1:{r.port}/widget?token=test-app")
        return r_.json()["usage"]

    async with rig(monkeypatch) as r, r.glasses() as ws:
        await speak(ws, confirm=True, utt=1)
        await say(ws, "drop", (await until(ws, "hold"))["msg_id"])
        await speak(ws, confirm=True, utt=2)
        held = await until(ws, "hold")
        assert "0 chats" in await usage()
        await say(ws, "confirm", held["msg_id"])
        await until(ws, "reply")
        assert "1 chat," in await usage()
