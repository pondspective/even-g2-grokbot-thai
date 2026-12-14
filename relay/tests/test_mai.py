"""MAI-Transcribe final pass against a fake Azure fast-transcription endpoint."""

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
from fastapi.responses import JSONResponse

from test_e2e import fake_stt, free_port, start_uvicorn
from test_paxa import run_turn

MAI_TEXT = "นัดหมอฟันวันที่ 15 มกราคม เวลา 10 โมงครึ่ง"


def make_fake(calls: list[dict], chat_inputs: list[str], fail: bool = False) -> FastAPI:
    fake = FastAPI()

    @fake.post("/speechtotext/transcriptions:transcribe")
    async def transcribe(request: Request):
        assert request.query_params["api-version"] == "2025-10-15"
        assert request.headers["ocp-apim-subscription-key"] == "test-azure"
        form = await request.form()
        definition = json.loads(form["definition"])
        with wave.open(io.BytesIO(await form["audio"].read())) as w:
            frames = w.getnframes()
        calls.append({"definition": definition, "frames": frames})
        if fail:
            return JSONResponse({"error": {"code": "InvalidRequest", "message": "bad model"}}, status_code=400)
        return {"durationMilliseconds": 1000, "combinedPhrases": [{"text": MAI_TEXT}],
                "phrases": [{"offsetMilliseconds": 0, "durationMilliseconds": 1000, "text": MAI_TEXT}]}

    @fake.post("/chat")
    async def chat(request: Request):
        chat_inputs.append((await request.json())["messages"][-1]["content"])
        return {"choices": [{"message": {"content": "รับทราบ"}}]}

    return fake


def env(stt_port: int, fake_port: int, **extra: str) -> None:
    os.environ.pop("PAXA_API_KEY", None)
    os.environ.update({
        "RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
        "XAI_STT_URL": f"ws://127.0.0.1:{stt_port}/v1/stt", "XAI_CHAT_URL": f"http://127.0.0.1:{fake_port}/chat",
        "AZURE_SPEECH_ENDPOINT": f"http://127.0.0.1:{fake_port}/", "AZURE_SPEECH_KEY": "test-azure",
        "BOT_MODE": "xai", "FINAL_STT": "mai", "RECORD_LAST": "5", "STT_KEYTERMS": "FrontRunnr,Even G2",
        **extra,
    })


@pytest.mark.asyncio
async def test_mai_text_goes_to_bot():
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    calls: list[dict] = []
    chat_inputs: list[str] = []
    env(stt_port, fake_port)
    from relay.main import create_app

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(calls, chat_inputs), fake_port)
    try:
        seen = await run_turn(relay_port)
        sent = next(m for m in seen if m["type"] == "sent")
        assert sent["stt"] == "mai" and sent["text"] == MAI_TEXT
        assert chat_inputs == [MAI_TEXT]
        d = calls[0]["definition"]
        assert d["locales"] == ["th"]
        assert d["enhancedMode"] == {"enabled": True, "model": "MAI-Transcribe-2.5"}
        assert d["phraseList"] == {"phrases": ["FrontRunnr", "Even G2"]}
        assert "modelOptions" not in d  # API default style unless MAI_STYLE is set
        assert calls[0]["frames"] == 16000

        async with httpx.AsyncClient() as hc:
            r = await hc.get(f"http://127.0.0.1:{relay_port}/debug/recordings.zip",
                             headers={"Authorization": "Bearer test-app"})
        row = json.loads(zipfile.ZipFile(io.BytesIO(r.content)).read("transcripts.jsonl").decode().splitlines()[0])
        assert row["final_engine"] == "mai" and row["mai"] == MAI_TEXT and row["final"] == MAI_TEXT
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


@pytest.mark.asyncio
async def test_mai_error_falls_back_to_grok():
    relay_port, fake_port, stt_port = free_port(), free_port(), free_port()
    calls: list[dict] = []
    chat_inputs: list[str] = []
    env(stt_port, fake_port, MAI_MODEL="MAI-Transcribe-2", MAI_STYLE="clean")
    from relay.main import create_app

    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    fake = await start_uvicorn(make_fake(calls, chat_inputs, fail=True), fake_port)
    try:
        seen = await run_turn(relay_port)
        sent = next(m for m in seen if m["type"] == "sent")
        assert calls[0]["definition"]["enhancedMode"]["model"] == "MAI-Transcribe-2"
        assert calls[0]["definition"]["modelOptions"] == {"transcribeStyle": "clean"}
        assert sent["stt"] == "grok" and sent["text"] == "สวัสดีครับ พรุ่งนี้ฝนตกไหม"
        assert chat_inputs == [sent["text"]]
    finally:
        relay.should_exit = fake.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.2)


def test_phrase_list_respects_model_caps():
    from relay.azure_mai import definition

    many = [f"word{i}" for i in range(300)]
    assert len(definition("MAI-Transcribe-2", "th", many)["phraseList"]["phrases"]) == 200
    assert len(definition("MAI-Transcribe-2.5", "th", many)["phraseList"]["phrases"]) == 300
    assert "phraseList" not in definition("MAI-Transcribe-2.5", "th", [])
