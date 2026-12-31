"""Tracks connected glasses sessions and which question is waiting for which reply.

State lives in memory, so run exactly one relay instance (Cloud Run: --max-instances=1).
That is fine for one person's glasses.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

MAX_RECENT = 20  # replies kept for an app that was offline; it stores its own longer history

Send = Callable[[dict], Awaitable[None]]

QUEUE_MAX = 10  # replies kept while no glasses are connected, newest win
QUEUE_TTL_S = 24 * 3600
TURNS_MAX = 3  # earlier questions and answers sent along with a new one
TURNS_TTL_S = 15 * 60
TURNS_KEPT = 10  # includes questions still waiting for their answer
HISTORY_MAX = 10  # glasses questions kept for the glasses_history tool (in memory, lost on restart)
BOT_NAMES = {"grokchat": "Grok Bot chat", "claude": "Claude", "grokbot": "Grok Bot routine", "xai": "Plain Grok"}


@dataclass
class Pending:
    msg_id: str
    text: str
    session_id: str
    bot: str = ""  # where the question went (grokchat, claude, grokbot, xai)
    created: float = field(default_factory=time.time)
    timeout_task: asyncio.Task | None = None


@dataclass
class Asked:
    """One question asked on the glasses, for glasses_history."""
    question: str
    bot: str
    asked: float = field(default_factory=time.time)
    answer: str = ""
    via: str = ""


def _ago(seconds: float) -> str:
    if seconds < 60:
        return "just now"
    if seconds < 3600:
        return f"{int(seconds // 60)} min ago"
    if seconds < 86400:
        return f"{int(seconds // 3600)} h ago"
    return f"{int(seconds // 86400)} d ago"


def format_history(entries: list[Asked], now: float) -> str:
    """Plain text for the glasses_history tool, oldest first."""
    if not entries:
        return ("No glasses questions since the relay last started. It keeps the last "
                f"{HISTORY_MAX} in memory and loses them when it restarts or goes idle.")
    n = len(entries)
    lines = [f"Last {n} glasses question{'s' if n != 1 else ''}, oldest first "
             f"(the relay keeps {HISTORY_MAX}, in memory, lost on restart):"]
    for i, e in enumerate(entries, 1):
        who = BOT_NAMES.get(e.bot, e.bot)
        if e.via == "xai-fallback":
            who += ", answered by Plain Grok (fallback)"
        lines += [f"{i}. {_ago(now - e.asked)} · {who}", f"   Q: {e.question}", f"   A: {e.answer or '(no answer)'}"]
    return "\n".join(lines)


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
        self.recent: dict[str, dict] = {}  # msg_id -> reply message, oldest first
        self.last_reply: dict | None = None
        self.last_reply_at: float | None = None
        self._queue: dict[str, tuple[float, dict]] = {}  # msg_id -> (when, message), oldest first
        self._turns: dict[str, Turn] = {}  # msg_id -> turn, oldest first
        self._history: dict[str, Asked] = {}  # msg_id -> question asked on the glasses, oldest first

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

    def log_question(self, msg_id: str, question: str, bot: str) -> None:
        self._history[msg_id] = Asked(question, bot)
        for old in list(self._history)[:-HISTORY_MAX]:
            del self._history[old]

    def history(self, limit: int = HISTORY_MAX) -> list[Asked]:
        """The newest `limit` questions, oldest first."""
        return list(self._history.values())[-max(1, min(limit, HISTORY_MAX)):]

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
        """Send a reply to the newest session, and to the one that asked if that is another one.

        Both, because after a reconnect the old connection can look alive for a while: sending into
        it seems to work, but the glasses never get it. The app ignores a reply it already has.

        Returns False when no glasses are connected. Either way the reply is kept in `recent`, which
        newer apps ask for with {"type":"last"}. An undelivered one is also queued: flush() sends it on
        the next connect, for older apps. The app ignores the repeat.
        """
        p = self.pending.pop(msg_id, None)
        if p and p.timeout_task and not p.timeout_task.done():
            p.timeout_task.cancel()
        message = {"type": "reply", "msg_id": msg_id, "text": text, "via": via}
        question = p.text if p else self.recent.get(msg_id, {}).get("question")
        if question:
            message["question"] = question
        self.recent[msg_id] = message  # a follow-up replaces the text and keeps its place
        if len(self.recent) > MAX_RECENT:
            del self.recent[next(iter(self.recent))]
        self.last_reply = message
        self.last_reply_at = time.time()
        if msg_id in self._turns:
            self._turns[msg_id].answer = text
        if msg_id in self._history:
            self._history[msg_id].answer, self._history[msg_id].via = text, via
        self._queue.pop(msg_id, None)  # this text is newer than a queued one
        delivered = False
        for sid in reversed(self._order.copy()):  # newest first; older ones only if they asked or the newer are dead
            if delivered and not (p and sid == p.session_id):
                continue
            send = self._sessions.get(sid)
            if send is None:
                continue  # disconnected while we tried the one before
            try:
                await send(message)
                delivered = True
            except Exception:  # noqa: BLE001 - a dead socket should not crash the MCP call
                self.remove(sid)
        if not delivered:
            self._enqueue(message)
        return delivered
