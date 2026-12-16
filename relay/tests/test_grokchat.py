import asyncio
import base64
import json

import httpx
import pytest

from relay.bot import BotError
from relay.config import Settings
from relay.grokchat import GrokChat, reply_text

PREFIX = "[glasses] "


def b64(obj) -> str:
    raw = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False)
    return base64.b64encode(raw.encode()).decode()


class FakeCursor:
    """Stateful stand-in for api2.cursor.sh."""

    def __init__(self, delivery: dict | None = None, fail_agents_once: bool = False, fail_poll_once: bool = False):
        self.fail_poll_once = fail_poll_once
        self.updated_old = False
        self.exchanges = 0
        self.sent: list[dict] = []
        self.polls_after_send = 0
        self.fail_agents_once = fail_agents_once
        self.delivery = delivery or {"dispatched": True}
        self.entries = [{"seq": "5", "entryKind": "send-message", "body": b64({"message": {"content": "เก่า"}})}]

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/auth/exchange_user_api_key":
            assert request.headers["authorization"] == "Bearer key-1"
            self.exchanges += 1
            return httpx.Response(200, json={"accessToken": f"tok-{self.exchanges}"})
        assert request.headers["authorization"] == f"Bearer tok-{self.exchanges}"
        body = json.loads(request.content or b"{}")
        method = path.rsplit("/", 1)[-1]
        if method == "ListGrokBotAgents":
            if self.fail_agents_once:
                self.fail_agents_once = False
                return httpx.Response(401, json={"code": "unauthenticated"})
            return httpx.Response(
                200, json={"agents": [{"name": "Jarvis", "agentId": "a1", "viewerSessionId": "s1"}]}
            )
        if method == "SendGrokBotUserMessage":
            self.sent.append(body)
            return httpx.Response(200, json=self.delivery)
        if method == "ListGrokBotTranscriptEntries":
            if self.sent:
                self.polls_after_send += 1
                if self.fail_poll_once:
                    self.fail_poll_once = False
                    return httpx.Response(503)
                if self.updated_old:
                    self.entries[0]["updatedSeq"] = 9
                if self.polls_after_send == 2:
                    self.entries.append(
                        {"seq": 7, "entryKind": "send-message", "body": b64({"message": {"content": "สวัสดีครับ"}})}
                    )
            return httpx.Response(200, json={"entries": self.entries, "generation": "g"})
        return httpx.Response(404)


def make(monkeypatch, fake: FakeCursor, name: str = "Jarvis") -> tuple[GrokChat, httpx.AsyncClient]:
    for k, v in {
        "CURSOR_API_KEY": "key-1",
        "CURSOR_API_URL": "http://cursor.test",
        "GROKBOT_NAME": name,
        "GROKCHAT_PREFIX": PREFIX,
        "GROKCHAT_POLL_S": "0.01",
    }.items():
        monkeypatch.setenv(k, v)
    client = httpx.AsyncClient(transport=httpx.MockTransport(fake.handler))
    return GrokChat(Settings(), client), client


@pytest.mark.asyncio
async def test_ask_returns_first_new_reply(monkeypatch):
    fake = FakeCursor()
    gc, client = make(monkeypatch, fake)
    async with client:
        assert await gc.ask("หวัดดี") == "สวัสดีครับ"
    sent = fake.sent[0]
    assert sent["text"] == PREFIX + "หวัดดี"
    assert sent["agentId"] == "a1"
    assert sent["sessionId"] == "s1"
    assert sent["source"] == "GROK_BOT_CLIENT_SURFACE_MOBILE"


@pytest.mark.asyncio
async def test_reexchanges_token_on_401(monkeypatch):
    fake = FakeCursor(fail_agents_once=True)
    gc, client = make(monkeypatch, fake)
    async with client:
        assert await gc.ask("หวัดดี") == "สวัสดีครับ"
    assert fake.exchanges == 2


@pytest.mark.asyncio
async def test_unknown_bot_raises(monkeypatch):
    gc, client = make(monkeypatch, FakeCursor(), name="Nope")
    async with client:
        with pytest.raises(BotError, match="Nope"):
            await gc.ask("hi")


@pytest.mark.asyncio
async def test_refused_delivery_raises(monkeypatch):
    fake = FakeCursor(delivery={"delivery": "GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED"})
    gc, client = make(monkeypatch, fake)
    async with client:
        with pytest.raises(BotError):
            await gc.ask("hi")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "delivery",
    [{"delivery": 2}, {"delivery": "GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE"}],
)
async def test_accepted_delivery_without_dispatched(monkeypatch, delivery):
    gc, client = make(monkeypatch, FakeCursor(delivery=delivery))
    async with client:
        assert await gc.ask("hi") == "สวัสดีครับ"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "delivery",
    [{"dispatched": True, "refusal": "nope"}, {"dispatched": True, "delivery": 4}],
)
async def test_refusal_wins_over_dispatched(monkeypatch, delivery):
    gc, client = make(monkeypatch, FakeCursor(delivery=delivery))
    async with client:
        with pytest.raises(BotError):
            await gc.ask("hi")


@pytest.mark.asyncio
async def test_updated_older_entry_not_returned(monkeypatch):
    fake = FakeCursor()
    fake.updated_old = True  # old seq-5 entry gets updatedSeq 9 after the send
    gc, client = make(monkeypatch, fake)
    async with client:
        assert await gc.ask("hi") == "สวัสดีครับ"


@pytest.mark.asyncio
async def test_transient_poll_error_is_tolerated(monkeypatch):
    gc, client = make(monkeypatch, FakeCursor(fail_poll_once=True))
    async with client:
        assert await gc.ask("hi") == "สวัสดีครับ"


@pytest.mark.asyncio
async def test_rpc_headers_and_sent_at_is_string(monkeypatch):
    fake = FakeCursor()
    seen = {}
    orig = fake.handler

    def spy(request):
        if request.url.path.endswith("SendGrokBotUserMessage"):
            seen.update(request.headers)
        return orig(request)

    gc, client = make(monkeypatch, fake)
    client._transport = httpx.MockTransport(spy)
    async with client:
        await gc.ask("hi")
    assert seen["accept"] == "application/json"
    assert seen["content-type"] == "application/json"
    assert seen["connect-protocol-version"] == "1"
    assert isinstance(fake.sent[0]["sentAtMs"], str)


def test_reply_text_variants():
    assert reply_text({"body": b64({"text": "a"})}) == "a"
    assert reply_text({"body": b64({"content": "b"})}) == "b"
    assert reply_text({"body": b64("plain ไทย")}) == "plain ไทย"
    assert reply_text({"body": "!!not base64!!"}) is None


def test_missing_requires_cursor_settings_for_grokchat(monkeypatch):
    monkeypatch.setenv("BOT_MODE", "grokchat")
    monkeypatch.delenv("CURSOR_API_KEY", raising=False)
    monkeypatch.delenv("GROKBOT_NAME", raising=False)
    assert {"CURSOR_API_KEY", "GROKBOT_NAME"} <= set(Settings().missing())


def _scripted(entries: list, on_send=None, agents=None, calls=None):
    """Handler with a mutable entries list; `on_send(body)` may append replies."""

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/auth/exchange_user_api_key":
            return httpx.Response(200, json={"accessToken": "t"})
        method = path.rsplit("/", 1)[-1]
        if calls is not None:
            calls.append(method)
        if method == "ListGrokBotAgents":
            if agents is not None:
                return httpx.Response(200, json=agents)
            return httpx.Response(200, json={"agents": [{"name": "Jarvis", "agentId": "a1", "viewerSessionId": "s1"}]})
        if method == "SendGrokBotUserMessage":
            if on_send:
                on_send(json.loads(request.content))
            return httpx.Response(200, json={"dispatched": True})
        if method == "ListGrokBotTranscriptEntries":
            return httpx.Response(200, json={"entries": list(entries)})
        return httpx.Response(404)

    return handler


def _client(monkeypatch, handler) -> tuple[GrokChat, httpx.AsyncClient]:
    for k, v in {"CURSOR_API_KEY": "key-1", "CURSOR_API_URL": "http://cursor.test", "GROKBOT_NAME": "Jarvis",
                 "GROKCHAT_POLL_S": "0.01"}.items():
        monkeypatch.setenv(k, v)
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return GrokChat(Settings(), client), client


@pytest.mark.asyncio
async def test_json_list_response_raises_boterror(monkeypatch):
    gc, client = _client(monkeypatch, _scripted([], agents=[]))
    async with client:
        with pytest.raises(BotError):
            await gc.ask("x")


@pytest.mark.asyncio
async def test_non_dict_entries_are_skipped(monkeypatch):
    entries = [{"seq": 5, "entryKind": "user-message"}]

    def on_send(_body):
        entries.extend(["junk", 3, None, {"seq": 6, "entryKind": "send-message", "body": b64({"message": {"content": "ok"}})}])

    gc, client = _client(monkeypatch, _scripted(entries, on_send=on_send))
    async with client:
        assert await gc.ask("x") == "ok"


@pytest.mark.asyncio
async def test_overlapping_asks_get_distinct_replies(monkeypatch):
    import asyncio

    entries: list = []
    sends: list = []
    seq = [10]

    def on_send(body):
        seq[0] += 1
        sends.append(body["text"])
        entries.append({"seq": seq[0], "entryKind": "user-message"})

    base = _scripted(entries, on_send=on_send)

    def handler(request):
        if request.url.path.endswith("ListGrokBotTranscriptEntries") and len(sends) == 2 and not any(
            e["entryKind"] == "send-message" for e in entries
        ):
            for name in ("answer to A", "answer to B"):
                seq[0] += 1
                entries.append({"seq": seq[0], "entryKind": "send-message", "body": b64({"message": {"content": name}})})
        return base(request)

    gc, client = _client(monkeypatch, handler)
    async with client:
        a = asyncio.create_task(gc.ask("A"))
        await asyncio.sleep(0.005)
        b = asyncio.create_task(gc.ask("B"))
        ra, rb = await asyncio.wait_for(asyncio.gather(a, b), 3)
    assert (ra, rb) == ("answer to A", "answer to B")


@pytest.mark.asyncio
async def test_chat_ref_refreshed_after_error(monkeypatch):
    calls: list = []
    state = {"fail": True}
    entries: list = []

    base = _scripted(entries, calls=calls)

    def handler(request):
        if request.url.path.endswith("SendGrokBotUserMessage") and state["fail"]:
            state["fail"] = False
            return httpx.Response(500, text="boom")
        return base(request)

    gc, client = _client(monkeypatch, handler)
    async with client:
        with pytest.raises(BotError):
            await gc.ask("x")
        assert gc._chat is None


def _msg(seq: int, content: str) -> dict:
    return {"seq": seq, "entryKind": "send-message", "body": b64({"message": {"content": content}})}


def _followup_env(monkeypatch, quiet="0.2", max_s="5"):
    monkeypatch.setenv("GROKCHAT_FOLLOWUP_QUIET_S", quiet)
    monkeypatch.setenv("GROKCHAT_FOLLOWUP_MAX_S", max_s)
    monkeypatch.setenv("GROKCHAT_LATE_MAX_S", "0")  # tests that want the late watch set it themselves


@pytest.mark.asyncio
async def test_converse_yields_followups(monkeypatch):
    _followup_env(monkeypatch)
    entries: list = [{"seq": 5, "entryKind": "user-message"}]
    state = {"sent": False, "polls": 0}

    def on_send(_body):
        state["sent"] = True
        entries.append(_msg(6, "ack"))

    base = _scripted(entries, on_send=on_send)

    def handler(request):
        if request.url.path.endswith("ListGrokBotTranscriptEntries") and state["sent"]:
            state["polls"] += 1
            if state["polls"] == 4:
                entries.append(_msg(7, "answer"))
        return base(request)

    gc, client = _client(monkeypatch, handler)
    async with client:
        got = [t async for t in gc.converse("x")]
    assert got == ["ack", "answer"]


@pytest.mark.asyncio
async def test_converse_stops_when_newer_turn_starts(monkeypatch):
    _followup_env(monkeypatch, quiet="5", max_s="30")
    entries: list = []
    sends: list = []

    def on_send(body):
        sends.append(body)
        entries.append(_msg(10 + len(sends), f"reply {len(sends)}"))

    gc, client = _client(monkeypatch, _scripted(entries, on_send=on_send))
    async with client:
        first = gc.converse("one")
        assert await first.__anext__() == "reply 1"
        second = gc.converse("two")
        assert await asyncio.wait_for(second.__anext__(), 3) == "reply 2"
        with pytest.raises(StopAsyncIteration):
            await asyncio.wait_for(first.__anext__(), 3)
        await second.aclose()


@pytest.mark.asyncio
async def test_followup_poll_error_stops_quietly(monkeypatch):
    _followup_env(monkeypatch, quiet="5", max_s="30")
    entries: list = []
    state = {"sent": False, "after_first": False}

    def on_send(_body):
        state["sent"] = True
        entries.append(_msg(6, "ack"))

    base = _scripted(entries, on_send=on_send)

    def handler(request):
        if request.url.path.endswith("ListGrokBotTranscriptEntries") and state["after_first"]:
            return httpx.Response(503)
        return base(request)

    gc, client = _client(monkeypatch, handler)
    async with client:
        gen = gc.converse("x")
        assert await gen.__anext__() == "ack"
        state["after_first"] = True
        with pytest.raises(StopAsyncIteration):
            await asyncio.wait_for(gen.__anext__(), 3)


@pytest.mark.asyncio
async def test_converse_yields_reply_after_followup_window(monkeypatch):
    """Issue #7: a reply sent after the quiet/max follow-up window (background task) must still arrive."""
    _followup_env(monkeypatch, quiet="0.1", max_s="0.2")
    monkeypatch.setenv("GROKCHAT_LATE_MAX_S", "5")
    monkeypatch.setenv("GROKCHAT_LATE_POLL_S", "0.02")
    entries: list = [{"seq": 5, "entryKind": "user-message"}]
    state = {"sent": False}

    def on_send(_body):
        state["sent"] = True
        entries.append(_msg(6, "ack"))

    gc, client = _client(monkeypatch, _scripted(entries, on_send=on_send))
    async with client:
        gen = gc.converse("x")
        assert await gen.__anext__() == "ack"
        nxt = asyncio.create_task(gen.__anext__())  # like main.py: keep consuming while the Bot works
        await asyncio.sleep(0.6)  # well past quiet/max windows
        entries.append(_msg(7, "done saving"))
        assert await asyncio.wait_for(nxt, 3) == "done saving"
        await gen.aclose()


@pytest.mark.asyncio
async def test_late_watch_ends_after_late_max(monkeypatch):
    _followup_env(monkeypatch, quiet="0.05", max_s="0.1")
    monkeypatch.setenv("GROKCHAT_LATE_MAX_S", "0.3")
    monkeypatch.setenv("GROKCHAT_LATE_POLL_S", "0.02")
    entries: list = []
    gc, client = _client(monkeypatch, _scripted(entries, on_send=lambda _b: entries.append(_msg(6, "ack"))))
    async with client:
        gen = gc.converse("x")
        assert await gen.__anext__() == "ack"
        with pytest.raises(StopAsyncIteration):
            await asyncio.wait_for(gen.__anext__(), 3)
