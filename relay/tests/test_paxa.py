"""Paxa final pass: whole clip goes to Paxa after release; Grok text is the fallback."""

from __future__ import annotations

import asyncio
import io
import json
import os
import wave
import zipfile

import httpx
import pytest
import websockets
from fastapi import FastAPI, Request

from test_e2e import fake_stt, free_port, start_uvicorn

SECOND = b"\x01\x00" * 16000  # 1 s of PCM16 at 16 kHz


async def run_turn(relay_port: int, start: dict | None = None) -> list[dict]:
    async with websockets.connect(f"ws://127.0.0.1:{relay_port}/ws?token=test-app") as ws:
        ready = json.loads(await ws.recv())
        await ws.send(json.dumps({"type": "start", **(start or {})}))
        for i in range(0, len(SECOND), 3200):
            await ws.send(SECOND[i:i + 3200])
        await ws.send(json.dumps({"type": "stop"}))
        seen = [ready]
        while True:
            m = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
            seen.append(m)
            if m["type"] in ("reply", "error"):
                return seen


def env(stt_port: int, fake_port: int, **extra: str) -> None:
    for k in ("AZURE_SPEECH_KEY", "AZURE_SPEECH_ENDPOINT", "AZURE_SPEECH_REGION", "MAI_MODEL", "MAI_STYLE"):
        os.environ.pop(k, None)
    os.environ.update({
        "RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
        "XAI_STT_URL": f"ws://127.0.0.1:{stt_port}/v1/stt",
        "XAI_CHAT_URL": f"http://127.0.0.1:{fake_port}/chat",
        "PAXA_URL": f"http://127.0.0.1:{fake_port}/v1/stt", "PAXA_API_KEY": "test-paxa",
        "BOT_MODE": "xai", "FINAL_STT": "paxa", "LIVE_STT": "grok", "RECORD_LAST": "5",
        "STT_KEYTERMS": "FrontRunnr,Even G2",
        **extra,
    })


def make_fake(paxa_ok: bool, paxa_calls: list[dict], chat_inputs: list[str]) -> FastAPI:
    fake = FastAPI()

    @fake.post("/v1/stt")
    async def paxa_stt(request: Request):
        assert request.headers["authorization"] == "Bearer test-paxa"
        form = await request.form()
        audio = await form["audio"].read()
        with wave.open(io.BytesIO(audio)) as w:
            assert (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (16000, 1, 2)
            frames = w.getnframes()
        paxa_calls.append({"model": form["model"], "language": form["language"],
                           "vocabulary": form.getlist("vocabulary"), "frames": frames})
        if not paxa_ok:
            # Paxa reports some failures as 200 with a problem document in the body.
            return {"title": "provider_error", "status": 502}
        return {"text": "พรุ่งนี้ฝนจะตกไหม ไปวิ่ง long run ได้หรือเปล่า", "usage": {"seconds": 1.0, "credits": 0.14}}

    @fake.post("/chat")
    async def chat(request: Request):
        chat_inputs.append((await request.json())["messages"][-1]["content"])
        return {"choices": [{"message": {"content": "ได้ครับ"}}]}

    return fake


@pytest.mark.asyncio
async def test_paxa_text_goes_to_bot_and_is_recorded():
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    paxa_calls: list[dict] = []
    chat_inputs: list[str] = []
    env(stt_port, fake_port)
    from relay.main import create_app

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(True, paxa_calls, chat_inputs), fake_port)
    try:
        seen = await run_turn(relay_port)
        sent = next(m for m in seen if m["type"] == "sent")
        assert sent["stt"] == "paxa"
        assert sent["text"] == "พรุ่งนี้ฝนจะตกไหม ไปวิ่ง long run ได้หรือเปล่า"
        assert any(m == {"type": "status", "text": "finalizing"} for m in seen)
        assert chat_inputs == [sent["text"]], "the bot must get Paxa's text, not Grok's"
        call = paxa_calls[0]
        assert call["model"] == "paxa-transcribe-v1" and call["language"] == "th"
        assert call["vocabulary"] == ["FrontRunnr", "Even G2"]
        assert call["frames"] == 16000, "the whole 1 s clip is sent"

        async with httpx.AsyncClient() as hc:
            r = await hc.get(f"http://127.0.0.1:{relay_port}/debug/recordings.zip")
            assert r.status_code == 401
            r = await hc.get(f"http://127.0.0.1:{relay_port}/debug/recordings.zip",
                             headers={"Authorization": "Bearer test-app"})
        z = zipfile.ZipFile(io.BytesIO(r.content))
        rows = [json.loads(line) for line in z.read("transcripts.jsonl").decode().splitlines()]
        assert rows[0]["grok_stream"] == "สวัสดีครับ พรุ่งนี้ฝนตกไหม"
        assert rows[0]["paxa"] == sent["text"] and rows[0]["seconds"] == 1.0
        assert rows[0]["file"] in z.namelist()
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_paxa_failure_falls_back_to_grok_text():
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    paxa_calls: list[dict] = []
    chat_inputs: list[str] = []
    env(stt_port, fake_port)
    from relay.main import create_app

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(False, paxa_calls, chat_inputs), fake_port)
    try:
        seen = await run_turn(relay_port)
        sent = next(m for m in seen if m["type"] == "sent")
        assert len(paxa_calls) == 1
        assert sent["stt"] == "grok" and sent["text"] == "สวัสดีครับ พรุ่งนี้ฝนตกไหม"
        assert seen[-1]["type"] == "reply" and chat_inputs == [sent["text"]]
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_phone_picks_gpt_transcribe_per_utterance():
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    gpt_calls: list[dict] = []
    chat_inputs: list[str] = []
    env(stt_port, fake_port, OPENAI_API_KEY="test-openai",
        OPENAI_STT_URL=f"http://127.0.0.1:{fake_port}/v1/audio/transcriptions")
    from relay.main import create_app

    fake_app = make_fake(True, [], chat_inputs)

    @fake_app.post("/v1/audio/transcriptions")
    async def gpt(request: Request):
        assert request.headers["authorization"] == "Bearer test-openai"
        form = await request.form()
        gpt_calls.append({"model": form["model"], "language": form["language"]})
        return {"text": "จาก gpt"}

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(fake_app, fake_port)
    try:
        async with websockets.connect(f"ws://127.0.0.1:{relay_port}/ws?token=test-app") as ws:
            ready = json.loads(await ws.recv())
            assert ready["engines"] == {"mai": False, "paxa": True, "gpt": True}
            await ws.send(json.dumps({"type": "start", "final_stt": "gpt"}))
            for i in range(0, len(SECOND), 3200):
                await ws.send(SECOND[i:i + 3200])
            await ws.send(json.dumps({"type": "stop"}))
            while True:
                m = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                if m["type"] == "sent":
                    break
        assert m["stt"] == "gpt" and m["text"] == "จาก gpt"
        assert gpt_calls == [{"model": "gpt-transcribe", "language": "th"}]
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


def _counting_stt():
    """Fake Grok STT that records how many streaming sessions were opened."""
    hits = {"n": 0}

    async def handler(ws):
        hits["n"] += 1
        await fake_stt(ws)

    return hits, handler


@pytest.mark.asyncio
async def test_phone_can_turn_live_streaming_off():
    """live_stt off keeps the clip for the final pass and never opens Grok's streaming socket."""
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    paxa_calls: list[dict] = []
    hits, handler = _counting_stt()
    env(stt_port, fake_port)
    from relay.main import create_app

    stt_server = await websockets.serve(handler, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(True, paxa_calls, []), fake_port)
    try:
        seen = await run_turn(relay_port, {"live_stt": "off"})
        sent = next(m for m in seen if m["type"] == "sent")
        assert seen[0]["live_stt"] == "grok"  # relay default, until this utterance overrides it
        assert hits["n"] == 0
        assert not any(m["type"] == "partial" for m in seen)
        assert sent["stt"] == "paxa" and "long run" in sent["text"]
        assert paxa_calls and paxa_calls[0]["frames"] == 16000
        assert seen[-1]["type"] == "reply"
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_relay_default_off_also_skips_streaming():
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    hits, handler = _counting_stt()
    env(stt_port, fake_port, LIVE_STT="off")
    from relay.main import create_app

    stt_server = await websockets.serve(handler, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(True, [], []), fake_port)
    try:
        seen = await run_turn(relay_port)
        sent = next(m for m in seen if m["type"] == "sent")
        assert seen[0]["live_stt"] == "off"
        assert hits["n"] == 0 and sent["stt"] == "paxa"
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_live_off_without_a_final_engine_errors():
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    paxa_calls: list[dict] = []
    hits, handler = _counting_stt()
    env(stt_port, fake_port, FINAL_STT="grok")
    from relay.main import create_app

    stt_server = await websockets.serve(handler, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(True, paxa_calls, []), fake_port)
    try:
        seen = await run_turn(relay_port, {"live_stt": "off", "final_stt": "grok"})
        assert hits["n"] == 0 and paxa_calls == []
        assert seen[-1]["type"] == "error"
        assert seen[-1]["message"] == "Streaming is off and no final-pass engine is set"
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_phone_mai_live_falls_back_to_final_pass():
    """Choosing MAI streaming without Azure configured still transcribes the whole clip."""
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    hits, handler = _counting_stt()
    env(stt_port, fake_port)  # no Azure key: MAI live cannot open
    from relay.main import create_app

    stt_server = await websockets.serve(handler, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(True, [], []), fake_port)
    try:
        seen = await run_turn(relay_port, {"live_stt": "mai"})
        sent = next(m for m in seen if m["type"] == "sent")
        assert hits["n"] == 0  # did not silently use Grok streaming instead
        assert sent["stt"] == "paxa"
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_phone_grok_live_overrides_relay_mai():
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    hits, handler = _counting_stt()
    env(stt_port, fake_port, LIVE_STT="mai", AZURE_SPEECH_KEY="dummy", AZURE_SPEECH_REGION="southeastasia")
    from relay.main import create_app

    stt_server = await websockets.serve(handler, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(True, [], []), fake_port)
    try:
        seen = await run_turn(relay_port, {"live_stt": "grok"})
        sent = next(m for m in seen if m["type"] == "sent")
        assert seen[0]["live_stt"] == "mai"
        assert hits["n"] == 1  # this utterance used Grok streaming, not the relay's MAI default
        assert sent["stt"] == "paxa"
    finally:
        os.environ["LIVE_STT"] = "grok"
        os.environ.pop("AZURE_SPEECH_KEY", None)
        os.environ.pop("AZURE_SPEECH_REGION", None)
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)
