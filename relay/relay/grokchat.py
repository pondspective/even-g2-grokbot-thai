"""Send the transcript into the user's Grok Bot chat and wait for the Bot's reply.

This uses the RPCs the Grok Bot phone app uses, served by Cursor at api2.cursor.sh
(GrokBotService, Connect protocol with JSON bodies). They are undocumented and may
change without notice, so callers should keep a fallback (see BOT_MODE=grokchat).

Flow: exchange the Cursor API key for an access token, find the Bot by name, note the
newest transcript sequence number, send the message, then poll the transcript for the
first new `send-message` entry (the Bot's reply).
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import time
import uuid
from collections.abc import AsyncIterator

import httpx

from .bot import BotError
from .config import Settings

log = logging.getLogger("relay.grokchat")

SERVICE = "aiserver.v1.GrokBotService"
SOURCE = "GROK_BOT_CLIENT_SURFACE_MOBILE"
REFUSED = {4, "GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED"}
ACCEPTED = {
    1,
    2,
    3,
    "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_BOX",
    "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL",
    "GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE",
}


def _num(entry: dict, key: str) -> int:
    """Sequence numbers arrive as strings or ints and may be absent (= 0)."""
    try:
        return int(entry.get(key) or 0)
    except (TypeError, ValueError):
        return 0


def reply_text(entry: dict) -> str | None:
    """Text of a transcript entry: base64 `body` holding JSON (or plain text). None if not decodable."""
    try:
        raw = base64.b64decode(entry.get("body") or "", validate=True).decode("utf-8")
    except (binascii.Error, ValueError, TypeError):
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return raw.strip() or None
    if isinstance(data, str):
        return data.strip() or None
    if not isinstance(data, dict):
        return None
    message = data.get("message")
    for container in (message if isinstance(message, dict) else {}, data):
        for key in ("content", "text"):
            value = container.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


class GrokChat:
    def __init__(self, s: Settings, client: httpx.AsyncClient):
        self.s = s
        self.client = client
        self._token: str | None = None
        self._chat: dict | None = None
        self._claimed: set[int] = set()  # reply seqs already returned to an ask (overlapping asks)
        self._turn = 0  # incremented per converse; an older one stops following up once a newer starts

    async def _exchange(self) -> str:
        url = f"{self.s.cursor_api_url}/auth/exchange_user_api_key"
        try:
            r = await self.client.post(
                url, headers={"Authorization": f"Bearer {self.s.cursor_api_key}", "Accept": "application/json"},
                json={}, timeout=20
            )
        except httpx.HTTPError as exc:
            raise BotError(f"Cursor token exchange failed: {exc}") from exc
        if r.status_code != 200:
            raise BotError(f"Cursor token exchange returned {r.status_code}")
        try:
            data = r.json()
            token = data.get("accessToken") or data.get("access_token")
        except (ValueError, AttributeError):
            token = None
        if not token:
            raise BotError("Cursor token exchange returned no access token")
        self._token = token
        return token

    async def _post(self, method: str, body: dict) -> httpx.Response:
        token = self._token or await self._exchange()
        try:
            return await self.client.post(
                f"{self.s.cursor_api_url}/{SERVICE}/{method}",
                json=body,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "Connect-Protocol-Version": "1",
                },
                timeout=20,
            )
        except httpx.HTTPError as exc:
            raise BotError(f"Grok Bot {method} unreachable: {exc}") from exc

    async def _rpc(self, method: str, body: dict) -> dict:
        r = await self._post(method, body)
        if r.status_code in (401, 403):
            self._token = None  # expired or revoked: exchange once more
            r = await self._post(method, body)
        if r.status_code != 200:
            raise BotError(f"Grok Bot {method} returned {r.status_code}: {r.text[:200]}")
        try:
            data = r.json()
        except ValueError as exc:
            raise BotError(f"Grok Bot {method} returned invalid JSON") from exc
        if not isinstance(data, dict):
            raise BotError(f"Grok Bot {method} returned an unexpected response shape")
        return data

    async def _find_chat(self) -> dict:
        if self._chat:
            return self._chat
        data = await self._rpc("ListGrokBotAgents", {"includeTeamAgents": False})
        for agent in data.get("agents") or []:
            if isinstance(agent, dict) and agent.get("name") == self.s.grokbot_name:
                agent_id = agent.get("agentId") or agent.get("legacyAgentId") or agent.get("id")
                if not agent_id:
                    break
                self._chat = {"agentId": agent_id, "sessionId": agent.get("viewerSessionId") or ""}
                return self._chat
        raise BotError(f"Grok Bot named {self.s.grokbot_name!r} not found in the account")

    async def _entries(self, chat: dict) -> list[dict]:
        data = await self._rpc("ListGrokBotTranscriptEntries", {**chat, "limit": 16})
        return [e for e in data.get("entries") or [] if isinstance(e, dict)]

    async def ask(self, text: str) -> str:
        """Send `prefix + text` to the Bot and return its first reply. No timeout here: the caller bounds it."""
        gen = self.converse(text)
        try:
            return await gen.__anext__()
        except StopAsyncIteration:  # converse yields at least once or raises
            raise BotError("Grok Bot chat ended without a reply") from None
        finally:
            await gen.aclose()

    async def converse(self, text: str) -> AsyncIterator[str]:
        """Send `prefix + text`; yield the Bot's first reply, then any follow-up messages.

        The first reply has no timeout here (the caller bounds it). Follow-ups stop after
        GROKCHAT_FOLLOWUP_QUIET_S without a new Bot message, GROKCHAT_FOLLOWUP_MAX_S after the
        first reply, when a newer converse starts, or on a transcript error (never raised).
        """
        self._turn += 1
        turn = self._turn
        chat = await self._find_chat()
        try:
            baseline = max(
                [max(_num(e, "seq"), _num(e, "updatedSeq")) for e in await self._entries(chat)], default=0
            )
            self._claimed = {c for c in self._claimed if c > baseline}  # older claims can never match again
            sent = await self._rpc(
                "SendGrokBotUserMessage",
                {
                    **chat,
                    "text": self.s.grokchat_prefix + text,
                    "messageId": str(uuid.uuid4()),
                    "sentAtMs": str(int(time.time() * 1000)),
                    "source": SOURCE,
                },
            )
        except BotError:
            self._chat = None  # re-resolve the bot on the next turn
            raise
        delivery = sent.get("delivery")
        if sent.get("refusal") or delivery in REFUSED:
            raise BotError(f"Grok Bot refused the message: {sent.get('refusal') or delivery}")
        if sent.get("dispatched") is not True and delivery not in ACCEPTED:
            raise BotError(f"Grok Bot refused the message: {delivery or sent}")
        log.info("Sent message to Grok Bot chat, waiting for reply after seq %d", baseline)
        failures = 0
        while True:
            await asyncio.sleep(self.s.grokchat_poll_s)
            try:
                entries = await self._entries(chat)
            except BotError as exc:
                failures += 1
                if failures >= 3:
                    raise
                log.warning("Transcript poll failed (%d/3), retrying: %s", failures, exc)
                continue
            failures = 0
            # Oldest unclaimed reply first, so overlapping asks each get their own answer.
            for entry in sorted(entries, key=lambda e: _num(e, "seq")):
                seq = _num(entry, "seq")
                if entry.get("entryKind") != "send-message" or seq <= baseline or seq in self._claimed:
                    continue
                reply = reply_text(entry)
                if reply is not None:
                    self._claimed.add(seq)
                    first_seq = seq
                    yield reply
                    break
            else:
                continue
            break
        async for more in self._followups(chat, turn, first_seq):
            yield more

    async def _followups(self, chat: dict, turn: int, last_seq: int) -> AsyncIterator[str]:
        """Tight polling right after the first reply, then slow polling for late (background-task) replies."""
        first_at = last_at = time.monotonic()
        late = False
        late_until = 0.0
        while True:
            await asyncio.sleep(max(self.s.grokchat_poll_s, self.s.grokchat_late_poll_s) if late else self.s.grokchat_poll_s)
            now = time.monotonic()
            if self._turn != turn:
                return
            if not late and (
                now - last_at >= self.s.grokchat_followup_quiet_s
                or now - first_at >= self.s.grokchat_followup_max_s
            ):
                # Issue #7: a long background task replies well after this window; keep watching, slower.
                late = True
                late_until = now + self.s.grokchat_late_max_s
            if late and now >= late_until:
                return
            try:
                entries = await self._entries(chat)
            except BotError as exc:
                if late:
                    log.warning("Late-reply poll failed, will retry: %s", exc)
                    continue
                log.warning("Follow-up poll failed, stopping follow-ups: %s", exc)
                return
            for entry in sorted(entries, key=lambda e: _num(e, "seq")):
                seq = _num(entry, "seq")
                if entry.get("entryKind") != "send-message" or seq <= last_seq or seq in self._claimed:
                    continue
                if self._turn != turn:
                    return
                reply = reply_text(entry)
                if reply is not None:
                    self._claimed.add(seq)
                    last_seq = seq
                    last_at = time.monotonic()
                    yield reply
