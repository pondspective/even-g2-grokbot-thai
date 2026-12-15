"""Data for the Even Hub Dashboard widget (GET /widget).

The phone app polls this every few minutes and shows three English lines on the glasses
Dashboard. The firmware font drops Thai, so the last Thai reply is summarized in English by Grok,
once per reply and only when the widget asks.

Counts live in memory like the rest of the relay. Cloud Run restarts (deploys, scale to zero)
reset them, so the usage line says "Since HH:MM" until the relay has been up since midnight.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

log = logging.getLogger("relay.widget")

BANGKOK = timezone(timedelta(hours=7))  # Thailand has no daylight saving time
SUMMARY_WAIT_S = 8.0  # the phone gives up on the request after 15 s
SUMMARY_PROMPT = (
    "Summarize this Thai message in plain English in at most 150 characters. "
    "One or two short sentences, no quotes, no markdown, no emoji. Reply with the summary only."
)

Summarize = Callable[[str], Awaitable[str]]


def _clock(ts: float) -> str:
    return datetime.fromtimestamp(ts, BANGKOK).strftime("%H:%M")


def _midnight(ts: float) -> float:
    d = datetime.fromtimestamp(ts, BANGKOK)
    return d.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


@dataclass
class Usage:
    started: float = field(default_factory=time.time)
    day_start: float = 0.0
    chats: int = 0
    audio_s: float = 0.0

    def _roll(self, now: float) -> None:
        today = _midnight(now)
        if self.day_start != today:
            self.day_start, self.chats, self.audio_s = today, 0, 0.0

    def add_audio(self, seconds: float, now: float | None = None) -> None:
        self._roll(now or time.time())
        self.audio_s += seconds

    def add_chat(self, now: float | None = None) -> None:
        self._roll(now or time.time())
        self.chats += 1

    def line(self, now: float) -> str:
        self._roll(now)
        since = "Today" if self.started <= self.day_start else f"Since {_clock(self.started)}"
        chats = "1 chat" if self.chats == 1 else f"{self.chats} chats"
        return f"{since}: {chats}, {self.audio_s / 60:.1f} min"


class Summaries:
    """English summaries of Thai replies, one Grok call per distinct text."""

    def __init__(self, summarize: Summarize) -> None:
        self._summarize = summarize
        self._text = ""
        self._task: asyncio.Task[str] | None = None

    async def get(self, text: str, wait_s: float = SUMMARY_WAIT_S) -> str | None:
        if text != self._text or (self._task and self._task.done() and self._task.exception()):
            # A Grok Bot chat reply can grow (follow-up messages), so the key is the text itself.
            self._text = text
            self._task = asyncio.create_task(self._summarize(text))
        task = self._task
        assert task is not None
        # asyncio.wait neither raises nor cancels: a slow summary keeps running for the next poll.
        await asyncio.wait({task}, timeout=wait_s)
        if not task.done():
            return None
        if task.exception():
            log.warning("Widget summary failed: %s", task.exception())
            return None
        return " ".join(task.result().split())[:170] or None  # about 6 of the card's 7 lines


def payload(*, now: float, glasses_online: bool, usage: Usage, reply_text: str | None,
            reply_at: float | None, summary: str | None) -> dict:
    """Formatted display strings; the widget layout binds them as they are."""
    status = f"Relay OK {_clock(now)} · {'app on' if glasses_online else 'app off'}"
    if not reply_text or reply_at is None:
        reply = "No reply yet. Tap the glasses and talk to Grok Bot."
    elif summary:
        reply = f"{_clock(reply_at)} {summary}"
    else:
        reply = f"{_clock(reply_at)} Reply in Thai ({len(reply_text)} chars). English summary is on its way."
    return {"status": status, "usage": usage.line(now), "reply": reply}
