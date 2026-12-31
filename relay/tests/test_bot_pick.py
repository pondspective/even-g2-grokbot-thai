"""Picking the bot per question on the phone (Grok Bot chat, Claude, Grok Bot routine, plain Grok)."""

from __future__ import annotations

import json

import pytest

from test_claude import Routine, claude_env, connect, recv, recv_until, running, set_env
from test_e2e import free_port

from relay import config
from relay.config import Settings


async def speak(ws, bot: str | None = None) -> None:
    start = {"type": "start"} | ({"bot": bot} if bot is not None else {})
    await ws.send(json.dumps(start))
    for _ in range(5):
        await ws.send(b"\x00\x00" * 1600)
    await ws.send(json.dumps({"type": "stop"}))


GROKBOT_KEYS = {"MCP_TOKEN": "test-mcp", "GROKBOT_WEBHOOK_URL": "http://127.0.0.1:9/hook",
                "GROKBOT_WEBHOOK_KEY": "k"}
CLAUDE_KEYS = {"CLAUDE_ROUTINE_URL": "http://127.0.0.1:9/fire", "CLAUDE_ROUTINE_TOKEN": "t",
               "CLAUDE_MCP_TOKEN": "c"}
GROKCHAT_KEYS = {"CURSOR_API_KEY": "cur", "GROKBOT_NAME": "Jarvis"}


def test_bots_ready_lists_each_bot_whose_keys_are_set(monkeypatch):
    set_env(monkeypatch, BOT_MODE="grokchat", **GROKCHAT_KEYS, **CLAUDE_KEYS)
    assert Settings().bots() == {"grokchat": True, "claude": True, "grokbot": False, "xai": True}


def test_bot_needs_every_key(monkeypatch):
    set_env(monkeypatch, BOT_MODE="xai", CLAUDE_ROUTINE_URL="u", CLAUDE_ROUTINE_TOKEN="t",  # no CLAUDE_MCP_TOKEN
            CURSOR_API_KEY="cur")  # no GROKBOT_NAME
    assert Settings().bots() == {"grokchat": False, "claude": False, "grokbot": False, "xai": True}


@pytest.mark.parametrize("pick,expected", [
    ("claude", "claude"), ("xai", "xai"), (None, "grokchat"), ("", "grokchat"),
    ("grokbot", "grokchat"),  # not keyed: the relay default
    ("nonsense", "grokchat"),
])
def test_bot_for_pick(monkeypatch, pick, expected):
    set_env(monkeypatch, BOT_MODE="grokchat", **GROKCHAT_KEYS, **CLAUDE_KEYS)
    assert Settings().bot_for(pick) == expected


def test_reply_timeout_keeps_relay_setting_for_default_bot_and_own_default_for_others(monkeypatch):
    set_env(monkeypatch, BOT_MODE="grokchat", REPLY_TIMEOUT_S="30", **GROKCHAT_KEYS, **CLAUDE_KEYS, **GROKBOT_KEYS)
    s = Settings()
    assert s.reply_timeout_for("grokchat") == 30
    assert s.reply_timeout_for("claude") == 120  # a routine run takes longer than a chat reply
    assert s.reply_timeout_for("grokbot") == 120
    set_env(monkeypatch, BOT_MODE="claude", REPLY_TIMEOUT_S="90", **GROKCHAT_KEYS, **CLAUDE_KEYS)
    s = Settings()
    assert s.reply_timeout_for("claude") == 90
    assert s.reply_timeout_for("grokchat") == 30


@pytest.mark.asyncio
async def test_ready_lists_bots_and_pick_switches_between_claude_and_plain_grok(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"])
    port = free_port()
    async with running(monkeypatch, routine.app, port, **claude_env(port)) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            ready = await recv(ws)
            assert ready["bot_mode"] == "claude"
            assert ready["bots"] == {"grokchat": False, "claude": True, "grokbot": False, "xai": True}

            await speak(ws, bot="xai")  # switch away from the relay default
            seen = await recv_until(ws, "reply")
            assert next(m for m in seen if m["type"] == "sent")["bot"] == "xai"
            assert (seen[-1]["via"], seen[-1]["text"]) == ("xai", "ตอบจาก Grok โดยตรง")
            assert routine.calls == []

            await speak(ws)  # no pick: the relay default
            seen = await recv_until(ws, "reply")
            assert next(m for m in seen if m["type"] == "sent")["bot"] == "claude"
            assert (seen[-1]["via"], seen[-1]["text"]) == ("claude", "ตอบจาก Claude")
            assert len(routine.calls) == 1


@pytest.mark.asyncio
async def test_claude_picked_on_a_relay_whose_default_is_plain_grok(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"])
    port = free_port()
    env = claude_env(port) | {"BOT_MODE": "xai"}
    async with running(monkeypatch, routine.app, port, **env) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            await recv(ws)
            await speak(ws, bot="claude")
            seen = await recv_until(ws, "reply")
    assert next(m for m in seen if m["type"] == "sent")["bot"] == "claude"
    assert (seen[-1]["via"], seen[-1]["text"]) == ("claude", "ตอบจาก Claude")
    assert len(routine.calls) == 1


@pytest.mark.asyncio
async def test_unavailable_pick_falls_back_to_relay_default(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"])
    port = free_port()
    async with running(monkeypatch, routine.app, port, **claude_env(port)) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            await recv(ws)
            await speak(ws, bot="grokchat")  # no Cursor key on this relay
            seen = await recv_until(ws, "reply")
    assert next(m for m in seen if m["type"] == "sent")["bot"] == "claude"
    assert seen[-1]["via"] == "claude"


@pytest.mark.asyncio
async def test_timeout_wording_names_the_picked_bot(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"], behavior="silent")
    port = free_port()
    # Default is plain Grok; Claude is picked and never answers. REPLY_TIMEOUT_S is for the default bot only,
    # so shorten Claude's own default.
    monkeypatch.setitem(config.BOT_TIMEOUT_S, "claude", 0.3)
    env = claude_env(port) | {"BOT_MODE": "xai"}
    async with running(monkeypatch, routine.app, port, **env) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            await recv(ws)
            await speak(ws, bot="claude")
            seen = await recv_until(ws, "status", timeout=5)
            while seen[-1].get("text") in ("listening", "finalizing"):
                seen += await recv_until(ws, "status", timeout=5)
    assert "Claude" in seen[-1]["text"] and "Grok Bot" not in seen[-1]["text"]


def test_claude_routine_token_also_read_from_claude_routine_api_key(monkeypatch):
    set_env(monkeypatch, BOT_MODE="xai", CLAUDE_ROUTINE_URL="u", CLAUDE_MCP_TOKEN="c")
    monkeypatch.setenv("CLAUDE_ROUTINE_API_KEY", "from-alias")
    assert Settings().claude_routine_token == "from-alias"
    monkeypatch.setenv("CLAUDE_ROUTINE_TOKEN", "from-main-name")
    assert Settings().claude_routine_token == "from-main-name"  # the documented name wins


@pytest.mark.asyncio
async def test_a_held_question_goes_to_the_bot_picked_when_it_was_recorded(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"])
    port = free_port()
    async with running(monkeypatch, routine.app, port, **claude_env(port)) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            assert (await recv(ws))["confirm"] is True
            await ws.send(json.dumps({"type": "start", "bot": "xai", "confirm": True, "utt": 7}))
            for _ in range(5):
                await ws.send(b"\x00\x00" * 1600)
            await ws.send(json.dumps({"type": "stop"}))
            hold = (await recv_until(ws, "hold"))[-1]
            assert hold["utt"] == 7

            await ws.send(json.dumps({"type": "confirm", "msg_id": hold["msg_id"]}))
            reply = (await recv_until(ws, "reply"))[-1]
            assert (reply["msg_id"], reply["via"]) == (hold["msg_id"], "xai")
            assert routine.calls == []  # not Claude, the relay default
