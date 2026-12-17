"""Claude features: show_on_glasses + offline queue (Part A) and BOT_MODE=claude routine (Part B)."""

from __future__ import annotations

import asyncio
import contextlib
import json
import time

import httpx
import pytest
import websockets
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from mcp.client.session import ClientSession
from mcp.client.streamable_http import streamable_http_client

from test_e2e import fake_stt, free_port, start_uvicorn

from relay.config import Settings
from relay.hub import Hub

QUESTION = "สวัสดีครับ พรุ่งนี้ฝนตกไหม"  # what fake_stt produces
ENV_NAMES = [
    "RELAY_APP_TOKEN", "MCP_TOKEN", "CLAUDE_MCP_TOKEN", "XAI_API_KEY", "XAI_STT_URL", "XAI_CHAT_URL",
    "BOT_MODE", "FINAL_STT", "LIVE_STT", "RECORD_LAST", "REPLY_TIMEOUT_S", "FALLBACK_TO_XAI",
    "CLAUDE_ROUTINE_URL", "CLAUDE_ROUTINE_TOKEN", "GROKBOT_WEBHOOK_URL", "GROKBOT_WEBHOOK_KEY",
    "MCP_ALLOWED_HOSTS", "CURSOR_API_KEY", "GROKBOT_NAME", "AZURE_SPEECH_KEY", "AZURE_SPEECH_ENDPOINT",
    "AZURE_SPEECH_REGION", "PAXA_API_KEY", "CLAUDE_ROUTINE_API_KEY",
]


def set_env(monkeypatch, **env: str) -> None:
    """Start from a clean slate so nothing leaks in from other tests, then set exactly these."""
    for name in ENV_NAMES:
        monkeypatch.delenv(name, raising=False)
    base = {"RELAY_APP_TOKEN": "test-app", "XAI_API_KEY": "test-xai", "FINAL_STT": "grok", "LIVE_STT": "grok",
            "RECORD_LAST": "0", "BOT_MODE": "xai"}
    for k, v in (base | env).items():
        monkeypatch.setenv(k, v)


@contextlib.asynccontextmanager
async def running(monkeypatch, routine_app: FastAPI | None = None, routine_port: int | None = None, **env: str):
    """Relay + fake STT (+ optional fake routine/xAI app). Yields (relay_url, relay_port, app, routine_port)."""
    relay_port, stt_port = free_port(), free_port()
    routine_port = routine_port or free_port()
    set_env(monkeypatch, XAI_STT_URL=f"ws://127.0.0.1:{stt_port}/v1/stt",
            XAI_CHAT_URL=f"http://127.0.0.1:{routine_port}/chat", **env)
    from relay.main import create_app

    app = create_app()
    stt_server = await websockets.serve(fake_stt, "127.0.0.1", stt_port)
    relay = await start_uvicorn(app, relay_port)
    routine = await start_uvicorn(routine_app, routine_port) if routine_app is not None else None
    try:
        yield f"http://127.0.0.1:{relay_port}", relay_port, app, routine_port
    finally:
        relay.should_exit = True
        if routine is not None:
            routine.should_exit = True
        stt_server.close()
        await asyncio.sleep(0.1)


async def mcp_call(relay_url: str, token: str, tool: str, args: dict) -> str:
    async with httpx.AsyncClient(headers={"Authorization": f"Bearer {token}"}) as hc:
        async with streamable_http_client(f"{relay_url}/mcp", http_client=hc) as (r, w, *_):
            async with ClientSession(r, w) as session:
                await session.initialize()
                res = await session.call_tool(tool, args)
                return res.content[0].text


async def raw_mcp_status(relay_url: str, auth_line: str | None) -> int:
    """POST /mcp over a raw socket: httpx refuses to send the header `Authorization: Bearer ` (trailing space)."""
    host, port = relay_url.removeprefix("http://").split(":")
    reader, writer = await asyncio.open_connection(host, int(port))
    lines = ["POST /mcp HTTP/1.1", f"Host: {host}:{port}", "Content-Type: application/json", "Content-Length: 2",
             "Connection: close"]
    if auth_line is not None:
        lines.append(auth_line)
    writer.write(("\r\n".join(lines) + "\r\n\r\n{}").encode())
    await writer.drain()
    status = int((await reader.readline()).split()[1])
    writer.close()
    return status


def connect(relay_port: int):
    return websockets.connect(f"ws://127.0.0.1:{relay_port}/ws?token=test-app")


async def recv(ws, timeout: float = 10) -> dict:
    return json.loads(await asyncio.wait_for(ws.recv(), timeout=timeout))


async def recv_until(ws, kind: str, timeout: float = 10) -> list[dict]:
    seen = []
    while True:
        m = await recv(ws, timeout)
        seen.append(m)
        if m["type"] == kind:
            return seen


async def assert_silent(ws, seconds: float = 0.3) -> None:
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(ws.recv(), timeout=seconds)


async def speak(ws) -> None:
    await ws.send(json.dumps({"type": "start"}))
    for _ in range(5):
        await ws.send(b"\x00\x00" * 1600)
    await ws.send(json.dumps({"type": "stop"}))


# ----- Part A: show_on_glasses ---------------------------------------------------------------


@pytest.mark.asyncio
async def test_show_on_glasses_online(monkeypatch):
    async with running(monkeypatch, CLAUDE_MCP_TOKEN="test-claude") as (url, port, _, _):
        async with connect(port) as ws:
            assert (await recv(ws))["type"] == "ready"
            res = await mcp_call(url, "test-claude", "show_on_glasses", {"text": "  ประชุมตอนบ่ายสอง  "})
            assert res == "Shown on the glasses."
            m = await recv(ws)
            assert m["type"] == "reply" and m["via"] == "duet"
            assert m["text"] == "[Duet] ประชุมตอนบ่ายสอง"
            assert m["msg_id"].startswith("duet-")

            # Capped at 1200 characters including the prefix.
            await mcp_call(url, "test-claude", "show_on_glasses", {"text": "x" * 3000})
            long = await recv(ws)
            assert len(long["text"]) == 1200 and long["text"].startswith("[Duet] xxx")
            assert long["msg_id"] != m["msg_id"]

            # Blank text shows nothing.
            res = await mcp_call(url, "test-claude", "show_on_glasses", {"text": "  \n "})
            assert "nothing was shown" in res
            await assert_silent(ws)


@pytest.mark.asyncio
async def test_show_on_glasses_offline_is_queued_once(monkeypatch):
    async with running(monkeypatch, CLAUDE_MCP_TOKEN="test-claude") as (url, port, _, _):
        res = await mcp_call(url, "test-claude", "show_on_glasses", {"text": "ตอนออฟไลน์"})
        assert "Saved, but it may be lost" in res and "Shown" not in res
        async with connect(port) as ws:
            assert (await recv(ws))["type"] == "ready"
            m = await recv(ws)
            assert (m["type"], m["via"], m["text"]) == ("reply", "duet", "[Duet] ตอนออฟไลน์")
            assert m["msg_id"].startswith("duet-")
        async with connect(port) as ws2:  # second connect: already delivered, not sent again
            assert (await recv(ws2))["type"] == "ready"
            await assert_silent(ws2)


# ----- Part A: Hub unit tests ----------------------------------------------------------------


def _recorder():
    sent: list[dict] = []

    async def send(msg: dict) -> None:
        sent.append(msg)

    return sent, send


async def _boom(msg: dict) -> None:
    raise RuntimeError("dead socket")


@pytest.mark.asyncio
async def test_hub_queue_keeps_order():
    hub = Hub()
    for i in range(3):
        assert await hub.deliver(f"m{i}", f"t{i}", via="duet") is False
    sent, send = _recorder()
    await hub.flush(send)
    assert [m["msg_id"] for m in sent] == ["m0", "m1", "m2"]
    assert all(m["type"] == "reply" for m in sent)


@pytest.mark.asyncio
async def test_hub_queue_keeps_newest_ten():
    hub = Hub()
    for i in range(13):
        await hub.deliver(f"m{i}", f"t{i}", via="duet")
    sent, send = _recorder()
    await hub.flush(send)
    assert [m["msg_id"] for m in sent] == [f"m{i}" for i in range(3, 13)]


@pytest.mark.asyncio
async def test_hub_queue_drops_entries_older_than_24h():
    hub = Hub()
    await hub.deliver("old", "t", via="duet")
    await hub.deliver("fresh", "t", via="duet")
    when, msg = hub._queue["old"]
    hub._queue["old"] = (when - 24 * 3600 - 5, msg)
    sent, send = _recorder()
    await hub.flush(send)
    assert [m["msg_id"] for m in sent] == ["fresh"]
    sent2, send2 = _recorder()
    await hub.flush(send2)
    assert sent2 == []  # the expired one is gone for good


@pytest.mark.asyncio
async def test_hub_queue_same_msg_id_replaced_by_newer_text():
    hub = Hub()
    await hub.deliver("a", "first", via="claude")
    await hub.deliver("b", "other", via="claude")
    await hub.deliver("a", "second", via="claude")
    sent, send = _recorder()
    await hub.flush(send)
    assert [(m["msg_id"], m["text"]) for m in sent] == [("b", "other"), ("a", "second")]


@pytest.mark.asyncio
async def test_hub_failed_send_stays_queued_for_next_flush():
    hub = Hub()
    await hub.deliver("a", "ta", via="duet")
    await hub.deliver("b", "tb", via="duet")
    await hub.flush(_boom)  # must not raise
    sent, send = _recorder()
    await hub.flush(send)
    assert [m["msg_id"] for m in sent] == ["a", "b"]  # nothing lost, same order
    sent2, send2 = _recorder()
    await hub.flush(send2)
    assert sent2 == []  # and now they are gone


@pytest.mark.asyncio
async def test_hub_deliver_with_dead_session_queues_it():
    hub = Hub()
    hub.add("s1", _boom)
    assert await hub.deliver("a", "ta", via="duet") is False
    sent, send = _recorder()
    await hub.flush(send)
    assert [m["msg_id"] for m in sent] == ["a"]


@pytest.mark.asyncio
async def test_hub_later_deliver_removes_queued_older_text():
    hub = Hub()
    await hub.deliver("a", "older", via="claude")
    sent, send = _recorder()
    hub.add("s1", send)
    assert await hub.deliver("a", "newer", via="claude") is True
    assert [m["text"] for m in sent] == ["newer"]
    sent2, send2 = _recorder()
    await hub.flush(send2)
    assert sent2 == []


# ----- Part A: tokens ------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_mcp_token_rules(monkeypatch):
    async with running(monkeypatch, MCP_TOKEN="test-mcp", CLAUDE_MCP_TOKEN="test-claude") as (url, _, _, _):
        # Both tokens work for a real MCP call.
        for token in ("test-mcp", "test-claude"):
            assert "offline" in await mcp_call(url, token, "show_on_glasses", {"text": "hi"})
        async with httpx.AsyncClient() as hc:
            for header in ({"Authorization": "Bearer wrong"}, {}):
                r = await hc.post(f"{url}/mcp", json={}, headers=header)
                assert r.status_code == 401, header
            assert await raw_mcp_status(url, "Authorization: Bearer ") == 401
            body = {"msg_id": "x", "text": "hi"}
            assert (await hc.post(f"{url}/reply", json=body,
                                  headers={"Authorization": "Bearer test-claude"})).status_code == 401
            ok = await hc.post(f"{url}/reply", json=body, headers={"Authorization": "Bearer test-mcp"})
            assert ok.status_code == 200


@pytest.mark.asyncio
async def test_empty_bearer_refused_when_claude_token_unset(monkeypatch):
    async with running(monkeypatch, MCP_TOKEN="test-mcp") as (url, _, _, _):  # CLAUDE_MCP_TOKEN unset
        async with httpx.AsyncClient() as hc:
            for header in ({"Authorization": "Bearer"}, {}):
                assert (await hc.post(f"{url}/mcp", json={}, headers=header)).status_code == 401, header
            assert await raw_mcp_status(url, "Authorization: Bearer ") == 401
        assert "offline" in await mcp_call(url, "test-mcp", "show_on_glasses", {"text": "hi"})


@pytest.mark.asyncio
async def test_empty_bearer_refused_when_only_claude_token_set(monkeypatch):
    async with running(monkeypatch, CLAUDE_MCP_TOKEN="test-claude") as (url, _, _, _):  # MCP_TOKEN unset
        assert await raw_mcp_status(url, "Authorization: Bearer ") == 401


# ----- Part B: fake routine -------------------------------------------------------------------


class Routine:
    """Fake Claude Code routine /fire endpoint. Records calls; `behavior` decides what happens next."""

    def __init__(self, relay_url_getter, mcp_token="test-claude", behavior="reply", answers=("ตอบจาก Claude",)):
        self.calls: list[dict] = []
        self.relay_url_getter = relay_url_getter
        self.mcp_token = mcp_token
        self.behavior = behavior
        self.answers = list(answers)
        self.tasks: set[asyncio.Task] = set()
        self.app = FastAPI()
        self.app.post("/fire")(self.fire)
        self.app.post("/chat")(self.chat)

    async def chat(self):
        return {"choices": [{"message": {"content": "ตอบจาก Grok โดยตรง"}}]}

    async def fire(self, request: Request):
        body = await request.json()
        self.calls.append({"headers": dict(request.headers), "body": body})
        if self.behavior == "429":
            return JSONResponse({"error": "rate limited"}, status_code=429)
        if self.behavior == "reply":
            msg_id = body["text"].splitlines()[0].removeprefix("msg_id: ")
            task = asyncio.create_task(self.answer(msg_id))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)
        return {"type": "routine_fire", "claude_code_session_id": "s"}

    async def answer(self, msg_id: str) -> None:
        for text in self.answers:
            await mcp_call(self.relay_url_getter(), self.mcp_token, "reply_to_glasses",
                           {"msg_id": msg_id, "text": text})


def claude_env(routine_port: int, **extra: str) -> dict:
    return {"BOT_MODE": "claude", "CLAUDE_ROUTINE_URL": f"http://127.0.0.1:{routine_port}/fire",
            "CLAUDE_ROUTINE_TOKEN": "test-routine", "CLAUDE_MCP_TOKEN": "test-claude",
            "REPLY_TIMEOUT_S": "10", "FALLBACK_TO_XAI": "false"} | extra


@pytest.mark.asyncio
async def test_claude_end_to_end_with_second_reply(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"], answers=("กำลังหาให้ครับ", "พรุ่งนี้ฝนตก 60%"))
    port = free_port()
    async with running(monkeypatch, routine.app, port, **claude_env(port)) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            assert (await recv(ws))["bot_mode"] == "claude"
            await speak(ws)
            seen = await recv_until(ws, "reply")
            sent = next(m for m in seen if m["type"] == "sent")
            first = seen[-1]
            second = await recv(ws)
    assert len(routine.calls) == 1
    call = routine.calls[0]
    assert list(call["body"]) == ["text"]
    assert call["body"]["text"] == f"msg_id: {sent['msg_id']}\nquestion: {QUESTION}"
    assert call["headers"]["authorization"] == "Bearer test-routine"
    assert call["headers"]["anthropic-version"] == "2023-06-01"
    assert (first["via"], first["text"], first["msg_id"]) == ("claude", "กำลังหาให้ครับ", sent["msg_id"])
    assert (second["via"], second["text"], second["msg_id"]) == ("claude", "พรุ่งนี้ฝนตก 60%", sent["msg_id"])


@pytest.mark.asyncio
async def test_claude_429_shows_error_without_fallback(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"], behavior="429")
    port = free_port()
    async with running(monkeypatch, routine.app, port, **claude_env(port, FALLBACK_TO_XAI="false")) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            await recv(ws)
            await speak(ws)
            seen = await recv_until(ws, "error")
            assert seen[-1]["message"].startswith("Claude routine") and "limit" in seen[-1]["message"]
            await assert_silent(ws)  # no fallback reply sneaks in
    assert len(routine.calls) == 1


@pytest.mark.asyncio
async def test_claude_429_falls_back_to_plain_grok(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"], behavior="429")
    port = free_port()
    async with running(monkeypatch, routine.app, port, **claude_env(port, FALLBACK_TO_XAI="true")) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            await recv(ws)
            await speak(ws)
            seen = await recv_until(ws, "reply")
            assert seen[-1]["via"] == "xai-fallback" and seen[-1]["text"] == "ตอบจาก Grok โดยตรง"
            assert not [m for m in seen if m["type"] == "error"]
            await assert_silent(ws)
    assert len(routine.calls) == 1


@pytest.mark.asyncio
async def test_claude_response_lost_one_post_no_error_reply_still_shown(monkeypatch):
    """The routine reads the whole request, then drops the connection without answering."""
    url_box: dict = {}
    posts: list[bytes] = []
    tasks: set[asyncio.Task] = set()
    port = free_port()

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        head = await reader.readuntil(b"\r\n\r\n")
        length = next(int(line.split(b":")[1]) for line in head.split(b"\r\n") if line.lower().startswith(b"content-length"))
        body = json.loads(await reader.readexactly(length))
        posts.append(head)
        writer.close()  # request received, no response
        msg_id = body["text"].splitlines()[0].removeprefix("msg_id: ")

        async def later():
            await asyncio.sleep(0.2)
            await mcp_call(url_box["url"], "test-claude", "reply_to_glasses", {"msg_id": msg_id, "text": "มาช้าแต่มา"})

        t = asyncio.create_task(later())
        tasks.add(t)
        t.add_done_callback(tasks.discard)

    server = await asyncio.start_server(handle, "127.0.0.1", port)
    try:
        async with running(monkeypatch, None, port, **claude_env(port)) as (url, rport, _, _):
            url_box["url"] = url
            async with connect(rport) as ws:
                await recv(ws)
                await speak(ws)
                seen = await recv_until(ws, "reply")
                assert seen[-1]["text"] == "มาช้าแต่มา" and seen[-1]["via"] == "claude"
                assert not [m for m in seen if m["type"] == "error"]
                await assert_silent(ws)
    finally:
        server.close()
    assert len(posts) == 1


@pytest.mark.asyncio
async def test_send_to_claude_read_timeout_is_not_an_error_and_not_retried(monkeypatch):
    """httpx.ReadTimeout after the request went out: returns normally, one attempt."""
    from relay import bot

    attempts = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(request)
        raise httpx.ReadTimeout("slow", request=request)

    set_env(monkeypatch, CLAUDE_ROUTINE_URL="http://routine.test/fire", CLAUDE_ROUTINE_TOKEN="t")
    s = Settings()
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await bot.send_to_claude(s, client, "id1", "q", [])
    assert len(attempts) == 1


@pytest.mark.asyncio
async def test_send_to_claude_connect_error_is_a_bot_error(monkeypatch):
    from relay import bot

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    set_env(monkeypatch, CLAUDE_ROUTINE_URL="http://routine.test/fire", CLAUDE_ROUTINE_TOKEN="t")
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(bot.BotError):
            await bot.send_to_claude(Settings(), client, "id1", "q", [])


@pytest.mark.asyncio
async def test_claude_second_question_carries_earlier_turn(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"], answers=("คำตอบแรก",))
    port = free_port()
    async with running(monkeypatch, routine.app, port, **claude_env(port)) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            await recv(ws)
            await speak(ws)
            await recv_until(ws, "reply")
            await speak(ws)
            await recv_until(ws, "reply")
    first, second = (c["body"]["text"] for c in routine.calls)
    assert "earlier" not in first
    lines = second.splitlines()
    assert lines[1:3] == [f"earlier question: {QUESTION}", "earlier answer: คำตอบแรก"]
    assert lines[-1] == f"question: {QUESTION}"


# ----- Part B: turn memory (Hub unit tests) ---------------------------------------------------


def test_turns_limited_to_last_three_oldest_first():
    hub = Hub()
    for i in range(5):
        hub.remember(f"m{i}", f"q{i}")
        hub._turns[f"m{i}"].answer = f"a{i}"
    assert [t.question for t in hub.recent_turns()] == ["q2", "q3", "q4"]


def test_turns_older_than_15_minutes_left_out():
    hub = Hub()
    hub.remember("old", "q-old")
    hub._turns["old"].answer = "a-old"
    hub._turns["old"].asked = time.time() - 15 * 60 - 5
    hub.remember("new", "q-new")
    hub._turns["new"].answer = "a-new"
    assert [t.question for t in hub.recent_turns()] == ["q-new"]


def test_unanswered_turns_left_out_and_answer_recorded_by_deliver():
    hub = Hub()
    hub.remember("m1", "q1")
    assert hub.recent_turns() == []
    asyncio.run(hub.deliver("m1", "a1", via="claude"))
    assert [(t.question, t.answer) for t in hub.recent_turns()] == [("q1", "a1")]


def test_turns_kept_capped_at_ten():
    hub = Hub()
    for i in range(15):
        hub.remember(f"m{i}", f"q{i}")
    assert len(hub._turns) == 10 and "m4" not in hub._turns and "m5" in hub._turns


# ----- Part B: timeout wording, settings -----------------------------------------------------


@pytest.mark.asyncio
async def test_claude_timeout_status_names_claude_not_grok_bot(monkeypatch):
    url_box: dict = {}
    routine = Routine(lambda: url_box["url"], behavior="silent")  # accepts the run, never replies
    port = free_port()
    env = claude_env(port, REPLY_TIMEOUT_S="0.3", FALLBACK_TO_XAI="false")
    async with running(monkeypatch, routine.app, port, **env) as (url, rport, _, _):
        url_box["url"] = url
        async with connect(rport) as ws:
            await recv(ws)
            await speak(ws)
            seen = await recv_until(ws, "status", timeout=5)
            while seen[-1].get("text") in ("listening", "finalizing"):
                seen += await recv_until(ws, "status", timeout=5)
            text = seen[-1]["text"]
    assert "Claude" in text and "Grok Bot" not in text
    assert len(routine.calls) == 1


def test_settings_missing_names_claude_settings_in_claude_mode(monkeypatch):
    set_env(monkeypatch, BOT_MODE="claude")
    missing = Settings().missing()
    assert {"CLAUDE_ROUTINE_URL", "CLAUDE_ROUTINE_TOKEN", "CLAUDE_MCP_TOKEN"} <= set(missing)
    set_env(monkeypatch, BOT_MODE="claude", CLAUDE_ROUTINE_URL="http://x", CLAUDE_ROUTINE_TOKEN="t",
            CLAUDE_MCP_TOKEN="c")
    assert Settings().missing() == []


@pytest.mark.parametrize("mode,extra", [
    ("xai", {}),
    ("grokbot", {"MCP_TOKEN": "m", "GROKBOT_WEBHOOK_URL": "http://x", "GROKBOT_WEBHOOK_KEY": "k"}),
    ("grokchat", {"CURSOR_API_KEY": "c", "GROKBOT_NAME": "n"}),
])
def test_settings_missing_ignores_claude_settings_in_other_modes(monkeypatch, mode, extra):
    set_env(monkeypatch, BOT_MODE=mode, **extra)
    missing = Settings().missing()
    assert not {"CLAUDE_ROUTINE_URL", "CLAUDE_ROUTINE_TOKEN", "CLAUDE_MCP_TOKEN"} & set(missing)
    assert missing == []
