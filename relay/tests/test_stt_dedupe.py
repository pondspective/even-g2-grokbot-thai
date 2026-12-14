"""Grok sends a phrase as is_final chunks, then a speech_final message repeating the whole phrase."""

import asyncio

from relay.config import Settings
from relay.stt import SttSession


def _run(msgs: list[dict]) -> str:
    async def go() -> str:
        async def on_text(_: str) -> None: ...
        s = SttSession(Settings(), on_text)
        for m in msgs:
            await s._on_partial({"type": "transcript.partial", **m})
        return s.text
    return asyncio.run(go())


def test_speech_final_replaces_chunks_it_repeats():
    text = _run([
        {"text": "โอเค คราวนี้", "is_final": True, "speech_final": False},
        {"text": "เดี๋ยวเรา", "is_final": True, "speech_final": False},
        {"text": "โอเค คราวนี้ เดี๋ยวเรา", "is_final": True, "speech_final": True},
        {"text": "ที่ผมบอกว่า", "is_final": True, "speech_final": False},
        {"text": "ที่ผมบอกว่า", "is_final": True, "speech_final": True},
    ])
    assert text == "โอเค คราวนี้ เดี๋ยวเรา ที่ผมบอกว่า"


def test_unclosed_phrase_and_interim_still_shown():
    text = _run([
        {"text": "หนึ่ง", "is_final": True, "speech_final": True},
        {"text": "สอง", "is_final": True, "speech_final": False},
        {"text": "สาม", "is_final": False},
    ])
    assert text == "หนึ่ง สอง สาม"
