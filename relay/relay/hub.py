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
        """Send a reply to the session that asked; if it is gone, to the newest session.

        Returns False when no glasses are connected (the reply is kept as last_reply
        and sent on the next connect).
        """
        p = self.pending.pop(msg_id, None)
        if p and p.timeout_task and not p.timeout_task.done():
            p.timeout_task.cancel()
        message = {"type": "reply", "msg_id": msg_id, "text": text, "via": via}
        self.last_reply = message
        self.last_reply_at = time.time()
        targets = []
        if p and p.session_id in self._sessions:
            targets.append(p.session_id)
        elif self._order:
            targets.append(self._order[-1])
        for sid in targets:
            try:
                await self._sessions[sid](message)
                return True
            except Exception:  # noqa: BLE001 - a dead socket should not crash the MCP call
                self.remove(sid)
        return False
