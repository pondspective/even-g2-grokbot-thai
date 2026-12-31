"""Voice matching (issue #23): only speech that sounds like the enrolled voice gets through."""

from __future__ import annotations

import asyncio
import contextlib
import json

import numpy as np
import pytest
import websockets
from fastapi import FastAPI, Request
from test_e2e import free_port, start_uvicorn

from relay import voice

RATE = 16000
ME, OTHER = 1000, 2000  # sample values: the fake engine "recognises" a speaker by them


class FakeEngine:
    """Speech = anything that is not zero. The embedding is the share of each speaker in the audio."""

    def speech_detector(self):
        return lambda frame: bool(np.any(frame))

    def embed(self, samples: np.ndarray) -> np.ndarray:
        v = np.array([np.sum(samples == ME), np.sum(samples == OTHER)], dtype=np.float32)
        return v / np.linalg.norm(v)


def pcm(*parts: tuple[int, float]) -> bytes:
    return b"".join(np.full(int(sec * RATE), value, dtype="<i2").tobytes() for value, sec in parts)


PRINT = np.array([1.0, 0.0], dtype=np.float32)


def run(audio: bytes, step: int = 1600, threshold: float = 0.75) -> tuple[np.ndarray, voice.VoiceFilter]:
    f = voice.VoiceFilter(FakeEngine(), PRINT, threshold)
    out = b"".join(f.feed(audio[i:i + step]) for i in range(0, len(audio), step)) + f.flush()
    assert len(out) == len(audio)  # timing is kept
    return np.frombuffer(out, dtype="<i2"), f


def share(out: np.ndarray, value: int, start: float, end: float) -> float:
    return float(np.mean(out[int(start * RATE):int(end * RATE)] == value))


def test_my_voice_passes_unchanged():
    audio = pcm((0, 0.5), (ME, 3))
    out, f = run(audio)
    assert share(out, ME, 0.5, 3.5) == 1.0
    assert f.kept_ms > 0


def test_someone_else_alone_becomes_silence():
    out, f = run(pcm((0, 0.5), (OTHER, 4), (0, 0.5)))
    assert not out.any()
    assert f.kept_ms == 0


def test_someone_else_after_i_stop_is_silenced():
    out, _ = run(pcm((ME, 3), (0, 1), (OTHER, 3)))
    assert share(out, ME, 0, 3) == 1.0
    assert not out[4 * RATE:].any()


def test_someone_else_before_i_start_is_silenced():
    out, _ = run(pcm((OTHER, 3), (0, 1), (ME, 3)))
    assert not out[:3 * RATE].any()
    assert share(out, ME, 4, 7) == 1.0


def test_a_short_command_passes_with_its_first_sound():
    out, _ = run(pcm((0, 1.3), (ME, 0.6), (0, 2)))
    assert share(out, ME, 1.3, 1.9) == 1.0


def test_silence_is_not_my_voice():
    out, f = run(pcm((0, 3)))
    assert f.kept_ms == 0 and f.scores == [None] * 6


def test_audio_comes_out_while_talking_not_only_at_the_end():
    f = voice.VoiceFilter(FakeEngine(), PRINT, 0.75)
    out = b"".join(f.feed(pcm((ME, 0.1))) for _ in range(20))
    assert len(out) >= len(pcm((ME, 0.5)))


def test_the_result_does_not_depend_on_how_the_audio_is_cut_up():
    audio = pcm((OTHER, 1.2), (0, 0.8), (ME, 2.1), (0, 0.7), (OTHER, 1.03))
    whole, _ = run(audio, step=len(audio))
    for step in (320, 1600, 3202, 7000):
        assert np.array_equal(run(audio, step=step)[0], whole)


def test_the_report_lists_scores_for_tuning():
    _, f = run(pcm((ME, 2), (0, 2), (OTHER, 2)))
    line = f.report()
    assert line["type"] == "voice"
    assert line["scores"][0] == 1.0 and line["scores"][-1] == 0.0 and None in line["scores"]
    assert line["kept_ms"] + line["dropped_ms"] == 6000


def test_voiceprint_survives_the_trip_to_the_phone_and_back():
    v = np.array([0.6, 0.8], dtype=np.float32)
    assert np.allclose(voice.decode_print(voice.encode_print(v)), v)


@pytest.mark.parametrize("bad", ["", "not base64!", "AAA=", None, 5, "AACAfwAAgH8="])  # the last is infinity
def test_a_broken_voiceprint_is_refused(bad):
    with pytest.raises(voice.VoiceError):
        voice.decode_print(bad)


def test_enrolling_needs_enough_speech():
    with pytest.raises(voice.VoiceError, match="too_short"):
        voice.enroll(FakeEngine(), pcm((ME, voice.ENROLL_MIN_S - 1), (0, 10)))


def test_enrolling_refuses_two_voices():
    with pytest.raises(voice.VoiceError, match="mixed"):
        voice.enroll(FakeEngine(), pcm((ME, 6), (0, 1), (OTHER, 6)))


def test_enrolling_returns_my_voice():
    assert np.allclose(voice.enroll(FakeEngine(), pcm((0, 1), (ME, 10))), PRINT)


# ---- through the relay

QUIET_S = 0.3


class Rig:
    def __init__(self, port, heard, asked, live):
        self.port, self.heard, self.asked, self.live = port, heard, asked, live

    @contextlib.asynccontextmanager
    async def glasses(self):
        async with websockets.connect(f"ws://127.0.0.1:{self.port}/ws?token=test-app") as ws:
            self.ready = json.loads(await ws.recv())
            yield ws


@contextlib.asynccontextmanager
async def rig(monkeypatch, engine=FakeEngine()):
    """heard: audio the final transcriber got. live: audio the streaming one got. asked: questions to the Bot."""
    relay_port, bot_port, stt_port = free_port(), free_port(), free_port()
    heard, asked, live = [], [], bytearray()
    fake = FastAPI()

    @fake.post("/paxa")
    async def paxa(request: Request):
        form = await request.form()
        data = next(v for v in form.values() if hasattr(v, "read"))
        heard.append(np.frombuffer((await data.read())[44:], dtype="<i2"))
        return {"text": "คำถาม"}

    @fake.post("/chat")
    async def chat(request: Request):
        asked.append((await request.json())["messages"][-1]["content"])
        return {"choices": [{"message": {"content": "ตอบ"}}]}

    async def stt(ws):
        await ws.send(json.dumps({"type": "transcript.created"}))
        async for m in ws:
            if isinstance(m, bytes):
                live.extend(m)
            elif json.loads(m).get("type") == "audio.done":
                await ws.send(json.dumps({"type": "transcript.partial", "text": "สด", "is_final": True, "speech_final": True}))
                await ws.send(json.dumps({"type": "transcript.done"}))
                return

    for k, v in {
        "RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
        "XAI_STT_URL": f"ws://127.0.0.1:{stt_port}/v1/stt", "XAI_CHAT_URL": f"http://127.0.0.1:{bot_port}/chat",
        "PAXA_API_KEY": "k", "PAXA_URL": f"http://127.0.0.1:{bot_port}/paxa", "BOT_MODE": "xai",
        "FINAL_STT": "paxa", "LIVE_STT": "grok", "RECORD_LAST": "0",
    }.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setattr(voice, "load_engine", lambda: engine)
    monkeypatch.setattr(voice, "available", lambda: engine is not None)
    from relay.main import create_app

    stt_server = await websockets.serve(stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(create_app(), relay_port)
    bot = await start_uvicorn(fake, bot_port)
    try:
        yield Rig(relay_port, heard, asked, live)
    finally:
        relay.should_exit = bot.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.1)


async def until(ws, kind: str) -> dict:
    while True:
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if m["type"] == kind:
            return m


async def talk(ws, audio: bytes, begin: dict, end: str = "stop") -> None:
    await ws.send(json.dumps(begin))
    for i in range(0, len(audio), 3200):
        await ws.send(audio[i:i + 3200])
    await ws.send(json.dumps({"type": end}))


START = {"type": "start", "voiceprint": voice.encode_print(PRINT), "voice_min": 0.75}


@pytest.mark.asyncio
async def test_only_my_voice_reaches_both_transcribers(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses() as ws:
        assert r.ready["voice"] is True
        await talk(ws, pcm((ME, 3), (0, 1), (OTHER, 3)), START)
        report = await until(ws, "voice")
        await until(ws, "reply")
        assert report["kept_ms"] >= 3000
        for got in (r.heard[0], np.frombuffer(bytes(r.live), dtype="<i2")):
            assert np.sum(got == ME) == 3 * RATE and not np.any(got == OTHER)


@pytest.mark.asyncio
async def test_a_message_made_only_of_other_people_is_not_transcribed_or_sent(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses() as ws:
        await talk(ws, pcm((OTHER, 4)), START)
        assert (await until(ws, "voice"))["kept_ms"] == 0
        while (await until(ws, "status"))["text"] in ("listening", "finalizing"):
            pass
        await asyncio.sleep(QUIET_S)
        assert r.heard == [] and r.asked == [] and not any(r.live)


@pytest.mark.asyncio
async def test_without_a_voiceprint_the_audio_is_untouched(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses() as ws:
        await talk(ws, pcm((OTHER, 2)), {"type": "start"})
        await until(ws, "reply")
        assert np.all(r.heard[0] == OTHER)


@pytest.mark.asyncio
async def test_a_broken_voiceprint_is_an_error_not_an_open_door(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses() as ws:
        await talk(ws, pcm((OTHER, 2)), {**START, "voiceprint": "junk"})
        await until(ws, "error")
        await asyncio.sleep(QUIET_S)
        assert r.heard == [] and r.asked == []


@pytest.mark.asyncio
async def test_a_relay_without_the_model_says_so(monkeypatch):
    async with rig(monkeypatch, engine=None) as r, r.glasses() as ws:
        assert r.ready["voice"] is False
        await talk(ws, pcm((OTHER, 2)), START)
        await until(ws, "error")
        await asyncio.sleep(QUIET_S)
        assert r.asked == []


@pytest.mark.asyncio
async def test_enrolling_returns_a_voiceprint_and_transcribes_nothing(monkeypatch):
    async with rig(monkeypatch) as r, r.glasses() as ws:
        await talk(ws, pcm((ME, 10)), {"type": "enroll"}, end="enroll_stop")
        got = await until(ws, "voiceprint")
        assert np.allclose(voice.decode_print(got["voiceprint"]), PRINT)
        await talk(ws, pcm((ME, 1)), {"type": "enroll"}, end="enroll_stop")
        assert (await until(ws, "voiceprint"))["error"] == "too_short"
        assert r.heard == [] and r.asked == [] and not r.live
