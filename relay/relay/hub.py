"""Tracks connected glasses sessions and which question is waiting for which reply.

State lives in memory, so run exactly one relay instance (Cloud Run: --max-instances=1).
That is fine for one person's glasses.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

Send = Callable[[dict], Awaitable[None]]

QUEUE_MAX = 10  # replies kept while no glasses are connected, newest win
QUEUE_TTL_S = 24 * 3600
TURNS_MAX = 3  # earlier questions and answers sent along with a new one
TURNS_TTL_S = 15 * 60
TURNS_KEPT = 10  # includes questions still waiting for their answer


@dataclass
class Pending:
    msg_id: str
    text: str
    session_id: str
    bot: str = ""  # where the question went (grokchat, claude, grokbot, xai)
    created: float = field(default_factory=time.time)
    timeout_task: asyncio.Task | None = None


@dataclass
class Turn:
    question: str
    answer: str = ""
    asked: float = field(default_factory=time.time)


class Hub:
    def __init__(self) -> None:
        self._sessions: dict[str, Send] = {}
        self._order: list[str] = []  # most recent last
        self.pending: dict[str, Pending] = {}
        self.last_reply: dict | None = None
        self.last_reply_at: float | None = None
        self._queue: dict[str, tuple[float, dict]] = {}  # msg_id -> (when, message), oldest first
        self._turns: dict[str, Turn] = {}  # msg_id -> turn, oldest first

    def add(self, session_id: str, send: Send) -> None:
        self._sessions[session_id] = send
        self._order = [s for s in self._order if s != session_id] + [session_id]

    def remove(self, session_id: str) -> None:
        self._sessions.pop(session_id, None)
        self._order = [s for s in self._order if s != session_id]

    def track(self, p: Pending) -> None:
        self.pending[p.msg_id] = p

    def remember(self, msg_id: str, question: str) -> None:
        """Keep this question, and later its answer, as context for follow-up questions."""
        self._turns[msg_id] = Turn(question)
        for old in list(self._turns)[:-TURNS_KEPT]:
            del self._turns[old]

    def recent_turns(self) -> list[Turn]:
        since = time.time() - TURNS_TTL_S
        return [t for t in self._turns.values() if t.answer and t.asked >= since][-TURNS_MAX:]

    def _enqueue(self, message: dict) -> None:
        self._queue.pop(message["msg_id"], None)  # a newer text for the same question replaces the old one
        self._queue[message["msg_id"]] = (time.time(), message)
        for old in list(self._queue)[:-QUEUE_MAX]:
            del self._queue[old]

    async def flush(self, send: Send) -> None:
        """Send what arrived while no glasses were connected. An entry goes away only after its send worked."""
        for msg_id, entry in list(self._queue.items()):
            if self._queue.get(msg_id) is not entry:
                continue  # replaced or delivered while we were sending the others
            if time.time() - entry[0] <= QUEUE_TTL_S:
                try:
                    await send(entry[1])
                except Exception:  # noqa: BLE001 - dead socket: keep the rest for the next connect
                    return
            if self._queue.get(msg_id) is entry:
                del self._queue[msg_id]

    async def deliver(self, msg_id: str, text: str, via: str) -> bool:
        """Send a reply to the session that asked; if it is gone, to the newest session.

        Returns False when no glasses are connected. The reply is then queued, and flush()
        sends it on the next connect.
        """
        p = self.pending.pop(msg_id, None)
        if p and p.timeout_task and not p.timeout_task.done():
            p.timeout_task.cancel()
        message = {"type": "reply", "msg_id": msg_id, "text": text, "via": via}
        self.last_reply = message
        self.last_reply_at = time.time()
        if msg_id in self._turns:
            self._turns[msg_id].answer = text
        self._queue.pop(msg_id, None)  # this text is newer than a queued one
        targets = self._order[::-1]
        if p and p.session_id in targets:
            targets.sort(key=lambda sid: sid != p.session_id)  # the asking session first, then the newest
        for sid in targets:
            send = self._sessions.get(sid)
            if send is None:
                continue  # disconnected while we tried the one before
            try:
                await send(message)
                return True
            except Exception:  # noqa: BLE001 - a dead socket should not crash the MCP call
                self.remove(sid)
        self._enqueue(message)
        return False
