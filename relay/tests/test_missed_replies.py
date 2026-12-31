"""Replies the glasses missed: kept in order on the relay and sent again when the app asks after a reconnect."""

from __future__ import annotations

import asyncio
import json
import os

import httpx
import pytest
import websockets
from test_e2e import free_port, start_uvicorn

from relay.hub import MAX_RECENT, Hub, Pending


def _inbox(hub: Hub, sid: str) -> list[dict]:
    got: list[dict] = []

    async def send(msg: dict) -> None:
        got.append(msg)

    hub.add(sid, send)
    return got


@pytest.mark.asyncio
async def test_replies_are_kept_in_order_with_their_question_and_the_newest_text():
    hub = Hub()
    hub.track(Pending(msg_id="q1", text="ถาม 1", session_id="gone"))
    hub.track(Pending(msg_id="q2", text="ถาม 2", session_id="gone"))
    assert await hub.deliver("q1", "ack", via="grokbot") is False
    assert await hub.deliver("q2", "ตอบ 2", via="grokbot") is False
    await hub.deliver("q1", "ack\n\nตอบ 1", via="grokbot")  # the Bot calls again: no longer pending, question kept
    await hub.deliver("x", "ไม่มีคำถาม", via="grokbot-http")
    assert list(hub.recent.values()) == [
        {"type": "reply", "msg_id": "q1", "text": "ack\n\nตอบ 1", "via": "grokbot", "question": "ถาม 1"},
        {"type": "reply", "msg_id": "q2", "text": "ตอบ 2", "via": "grokbot", "question": "ถาม 2"},
        {"type": "reply", "msg_id": "x", "text": "ไม่มีคำถาม", "via": "grokbot-http"},
    ]
    assert hub.last_reply["text"] == "ไม่มีคำถาม"  # the widget's view


@pytest.mark.asyncio
async def test_only_the_newest_replies_are_kept():
    hub = Hub()
    for i in range(MAX_RECENT + 3):
        await hub.deliver(f"m{i}", "x", via="t")
    assert list(hub.recent) == [f"m{i}" for i in range(3, MAX_RECENT + 3)]


@pytest.mark.asyncio
async def test_after_a_reconnect_the_new_connection_gets_the_reply_even_if_the_old_one_looks_alive():
    hub = Hub()
    old = _inbox(hub, "old")  # half-open: sending "works", nobody is listening
    new = _inbox(hub, "new")
    hub.track(Pending(msg_id="q1", text="ถาม", session_id="old"))
    assert await hub.deliver("q1", "ตอบ", via="t") is True
    assert [m["msg_id"] for m in new] == ["q1"]
    assert [m["msg_id"] for m in old] == ["q1"]  # it may also be a second device that is really there


@pytest.mark.asyncio
async def test_a_dead_newest_connection_does_not_hide_a_live_one():
    hub = Hub()
    live = _inbox(hub, "live")

    async def broken(msg: dict) -> None:
        raise RuntimeError("socket closed")

    hub.add("dead", broken)
    assert await hub.deliver("q1", "ตอบ", via="t") is True
    assert [m["msg_id"] for m in live] == ["q1"]


@pytest.mark.asyncio
async def test_missed_replies_are_sent_when_the_app_asks_and_only_then():
    port = free_port()
    os.environ.update({"RELAY_APP_TOKEN": "test-app", "MCP_TOKEN": "test-mcp", "XAI_API_KEY": "test-xai",
                       "BOT_MODE": "xai", "FINAL_STT": "grok"})
    from relay.main import create_app

    relay = await start_uvicorn(create_app(), port)
    try:
        async with httpx.AsyncClient(headers={"Authorization": "Bearer test-mcp"}) as hc:
            for i in (1, 2):
                r = await hc.post(f"http://127.0.0.1:{port}/reply", json={"msg_id": f"m{i}", "text": f"ตอบ {i}"})
                assert r.json() == {"delivered": False}
        async with websockets.connect(f"ws://127.0.0.1:{port}/ws?token=test-app") as ws:
            assert json.loads(await ws.recv())["type"] == "ready"
            # App v0.1.1 never asks and would show a repeat as new, so nothing may come by itself.
            await ws.send(json.dumps({"type": "ping"}))
            assert json.loads(await asyncio.wait_for(ws.recv(), 5))["type"] == "pong"
            await ws.send(json.dumps({"type": "last"}))
            got = [json.loads(await asyncio.wait_for(ws.recv(), 5)) for _ in range(2)]
            assert [(m["type"], m["msg_id"], m["text"]) for m in got] == [("reply", "m1", "ตอบ 1"), ("reply", "m2", "ตอบ 2")]
    finally:
        relay.should_exit = True
        await asyncio.sleep(0.2)
