"""glasses_history: Duet (or any MCP client) reads recent glasses questions and answers."""

from __future__ import annotations

import pytest

from test_claude import QUESTION, Routine, connect, mcp_call, recv, recv_until, running, speak
from test_e2e import free_port

from relay.hub import HISTORY_MAX, Hub, format_history


async def _noop(_msg: dict) -> None:
    return None


@pytest.mark.asyncio
async def test_history_records_question_bot_and_latest_answer():
    hub = Hub()
    hub.add("s", _noop)
    hub.log_question("q1", "ถามหนึ่ง", "claude")
    await hub.deliver("q1", "กำลังหาให้", via="claude")
    await hub.deliver("q1", "คำตอบจริง", via="claude")  # a second reply replaces the first
    hub.log_question("q2", "ถามสอง", "grokchat")
    entries = hub.history()
    assert [(e.question, e.bot, e.answer) for e in entries] == [
        ("ถามหนึ่ง", "claude", "คำตอบจริง"),
        ("ถามสอง", "grokchat", ""),
    ]


@pytest.mark.asyncio
async def test_history_leaves_out_duet_messages():
    hub = Hub()
    hub.add("s", _noop)
    await hub.deliver("duet-abc", "[Duet] hi", via="duet")
    assert hub.history() == []


def test_history_keeps_newest_ten_oldest_first_and_limit_takes_the_newest():
    hub = Hub()
    for i in range(HISTORY_MAX + 3):
        hub.log_question(f"q{i}", f"ถาม {i}", "xai")
    assert [e.question for e in hub.history()] == [f"ถาม {i}" for i in range(3, HISTORY_MAX + 3)]
    assert [e.question for e in hub.history(2)] == [f"ถาม {HISTORY_MAX + 1}", f"ถาม {HISTORY_MAX + 2}"]


def test_format_empty_says_why_it_may_be_empty():
    text = format_history([], now=1000.0)
    assert "No glasses questions" in text and "restart" in text


@pytest.mark.asyncio
async def test_format_shows_age_bot_question_answer_and_fallback():
    hub = Hub()
    hub.add("s", _noop)
    hub.log_question("a", "วันนี้วันอะไร", "claude")
    hub.log_question("b", "ฝนตกไหม", "grokchat")
    await hub.deliver("b", "ไม่ตก", via="xai-fallback")
    hub.log_question("c", "ยังไม่ตอบ", "grokchat")
    a, b, c = hub.history()
    a.asked, b.asked, c.asked = 0.0, 3 * 3600.0, 3 * 3600 + 3570.0
    text = format_history([a, b, c], now=3 * 3600 + 3600.0)
    lines = text.splitlines()
    assert "3 glasses questions" in lines[0] and "oldest first" in lines[0]
    assert "4 h ago · Claude" in text
    assert "1 h ago · Grok Bot chat, answered by Plain Grok (fallback)" in text
    assert "just now · Grok Bot chat" in text
    assert "Q: วันนี้วันอะไร" in text and "A: (no answer)" in text
    assert "A: ไม่ตก" in text
    assert text.index("วันนี้วันอะไร") < text.index("ฝนตกไหม") < text.index("ยังไม่ตอบ")


@pytest.mark.asyncio
async def test_glasses_history_tool_end_to_end(monkeypatch):
    port = free_port()
    routine = Routine(lambda: "")  # only its /chat (plain Grok) endpoint is used
    env = {"BOT_MODE": "xai", "CLAUDE_MCP_TOKEN": "test-claude"}
    async with running(monkeypatch, routine.app, port, **env) as (url, rport, _, _):
        assert "No glasses questions" in await mcp_call(url, "test-claude", "glasses_history", {})
        async with connect(rport) as ws:
            await recv(ws)
            await speak(ws)
            await recv_until(ws, "reply")
        text = await mcp_call(url, "test-claude", "glasses_history", {})
    assert f"Q: {QUESTION}" in text
    assert "A: ตอบจาก Grok โดยตรง" in text
    assert "Plain Grok" in text
