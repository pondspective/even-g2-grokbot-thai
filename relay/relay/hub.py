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


@dataclass
class Pending:
    msg_id: str
    text: str
    session_id: str
    created: float = field(default_factory=time.time)
    timeout_task: asyncio.Task | None = None


class Hub:
    def __init__(self) -> None:
        self._sessions: dict[str, Send] = {}
        self._order: list[str] = []  # most recent last
        self.pending: dict[str, Pending] = {}
        self.recent: dict[str, dict] = {}  # msg_id -> reply message, oldest first
        self.last_reply: dict | None = None
        self.last_reply_at: float | None = None

    def add(self, session_id: str, send: Send) -> None:
        self._sessions[session_id] = send
        self._order = [s for s in self._order if s != session_id] + [session_id]

    def remove(self, session_id: str) -> None:
        self._sessions.pop(session_id, None)
        self._order = [s for s in self._order if s != session_id]

    def track(self, p: Pending) -> None:
        self.pending[p.msg_id] = p

    async def deliver(self, msg_id: str, text: str, via: str) -> bool:
        """Send a reply to the newest session, and to the one that asked if that is another one.

        Both, because after a reconnect the old connection can look alive for a while: sending into
        it seems to work, but the glasses never get it. The app ignores a reply it already has.

        Returns False when no glasses are connected. Either way the reply is kept in `recent`, and
        the app asks for those with {"type":"last"} on every connect.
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
        delivered = False
        for sid in reversed(self._order.copy()):  # newest first; older ones only if they asked or the newer are dead
            if delivered and not (p and sid == p.session_id):
                continue
            try:
                await self._sessions[sid](message)
                delivered = True
            except Exception:  # noqa: BLE001 - a dead socket should not crash the MCP call
                self.remove(sid)
        return delivered
