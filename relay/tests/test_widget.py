"""Dashboard widget data: formatting, day rollover, summary caching and the /widget endpoint."""

from __future__ import annotations

import asyncio
import os
from datetime import datetime

import httpx
import pytest

from relay import widget


def bkk(h: int, m: int = 0, day: int = 15) -> float:
    return datetime(2026, 12, day, h, m, tzinfo=widget.BANGKOK).timestamp()


def test_usage_says_since_after_a_restart_and_today_after_midnight():
    u = widget.Usage(started=bkk(9, 12))
    u.add_chat(bkk(9, 30))
    u.add_audio(90, bkk(9, 30))
    assert u.line(bkk(10)) == "Since 09:12: 1 chat, 1.5 min"
    # Next day: counts reset and the relay has been up the whole day.
    u.add_chat(bkk(8, day=16))
    u.add_chat(bkk(8, day=16))
    assert u.line(bkk(9, day=16)) == "Today: 2 chats, 0.0 min"


def test_payload_lines():
    u = widget.Usage(started=bkk(0))
    p = widget.payload(now=bkk(14, 5), glasses_online=True, usage=u, reply_text="ฝนตก", reply_at=bkk(14, 2),
                       summary="It will rain.")
    assert p == {"status": "Relay OK 14:05 · app on", "usage": "Today: 0 chats, 0.0 min", "reply": "14:02 It will rain."}
    p = widget.payload(now=bkk(14, 5), glasses_online=False, usage=u, reply_text="ฝนตก", reply_at=bkk(14, 2),
                       summary=None)
    assert p["status"].endswith("app off") and "Reply in Thai (4 chars)" in p["reply"]
    p = widget.payload(now=bkk(14, 5), glasses_online=False, usage=u, reply_text=None, reply_at=None, summary=None)
    assert p["reply"].startswith("No reply yet")


@pytest.mark.asyncio
async def test_summaries_call_grok_once_per_text_and_survive_slow_calls():
    calls: list[str] = []
    gate = asyncio.Event()

    async def summarize(text: str) -> str:
        calls.append(text)
        await gate.wait()
        return f"  summary of\n{len(text)}  "

    s = widget.Summaries(summarize)
    assert await s.get("ก", wait_s=0.05) is None  # too slow: placeholder now...
    gate.set()
    assert await s.get("ก") == "summary of 1"  # ...ready on the next poll, same call
    assert await s.get("ก") == "summary of 1"
    assert await s.get("กข") == "summary of 2"  # the reply grew: summarize again
    assert calls == ["ก", "ก" + "ข"]


@pytest.mark.asyncio
async def test_summaries_retry_after_a_failure():
    n = {"calls": 0}

    async def summarize(text: str) -> str:
        n["calls"] += 1
        if n["calls"] == 1:
            raise RuntimeError("xAI down")
        return "ok"

    s = widget.Summaries(summarize)
    assert await s.get("ก") is None
    assert await s.get("ก") == "ok"


@pytest.mark.asyncio
async def test_widget_endpoint(monkeypatch):
    os.environ.update({"RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
                       "BOT_MODE": "xai", "FINAL_STT": "grok"})
    from relay import bot
    from relay.main import create_app

    asked: list[tuple[str, str]] = []

    async def fake_ask(s, client, text, system=bot.SYSTEM_PROMPT, max_tokens=400):
        asked.append((text, system))
        return "Tomorrow may rain."

    monkeypatch.setattr(bot, "ask_xai", fake_ask)
    app = create_app()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://relay") as hc:
        assert (await hc.get("/widget")).status_code == 401
        assert (await hc.get("/widget?token=nope")).status_code == 401
        empty = (await hc.get("/widget?token=test-app")).json()
        assert empty["status"].startswith("Relay OK") and empty["status"].endswith("app off")
        assert empty["reply"].startswith("No reply yet") and asked == []

        await app.state.hub.deliver("m1", "พรุ่งนี้อาจมีฝน", via="xai")
        got = (await hc.get("/widget?token=test-app")).json()
        assert got["reply"].endswith(" Tomorrow may rain.")
        assert asked == [("พรุ่งนี้อาจมีฝน", widget.SUMMARY_PROMPT)]
        assert set(got) == {"status", "usage", "reply"}
