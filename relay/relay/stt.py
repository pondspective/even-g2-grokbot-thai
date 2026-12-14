"""Streaming Thai speech to text through xAI Grok STT (wss://api.x.ai/v1/stt).

Protocol (docs.x.ai, speech-to-text page):
  * config goes in query parameters, auth in the Authorization header on the handshake
  * wait for `transcript.created`, then send raw PCM16 binary frames (about 100 ms each)
  * server sends `transcript.partial` with `text`, `is_final`, `speech_final`
  * client sends {"type": "audio.done"}, server answers `transcript.done` and closes

Verified on a real Thai clip (2026-12-14): a phrase arrives as several `is_final` chunks,
then one `speech_final=true` message that repeats the whole phrase. `SttSession.text` keeps the
speech_final text and drops the chunks it repeats. If a future Grok version sends cumulative
text, set STT_CUMULATIVE_FINALS=true and the latest locked text replaces the old one.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from collections.abc import Awaitable, Callable
from urllib.parse import urlencode

import websockets

from .config import Settings

log = logging.getLogger("relay.stt")

OnText = Callable[[str], Awaitable[None]]

# Buffer at most ~10 s of audio while the STT socket is still opening.
_MAX_PENDING_BYTES = 16000 * 2 * 10


class SttError(RuntimeError):
    pass


class SttSession:
    """One push-to-talk utterance: open, feed PCM, finish, get the text."""

    def __init__(self, settings: Settings, on_text: OnText):
        self._s = settings
        self._on_text = on_text
        self._ws: websockets.ClientConnection | None = None
        self._ready = asyncio.Event()
        self._done = asyncio.Event()
        self._pending: list[bytes] = []
        self._pending_bytes = 0
        self._locked: list[str] = []   # phrases closed by speech_final
        self._segment: list[str] = []  # is_final chunks of the phrase still open
        self._interim = ""
        self._reader: asyncio.Task | None = None
        self._error: str | None = None
        self._cumulative = os.environ.get("STT_CUMULATIVE_FINALS", "false").lower() == "true"

    # ----- public -----------------------------------------------------------
    @property
    def text(self) -> str:
        parts = [*self._locked, *self._segment, *([self._interim] if self._interim else [])]
        return " ".join(p.strip() for p in parts if p.strip())

    async def open(self) -> None:
        params: list[tuple[str, str]] = [
            ("model", self._s.stt_model),
            ("sample_rate", "16000"),
            ("encoding", "pcm"),
            ("interim_results", "true"),
            ("language", self._s.stt_language),
        ]
        params += [("keyterm", t[:50]) for t in self._s.stt_keyterms[:100]]
        url = f"{self._s.stt_url}?{urlencode(params)}"
        headers = {"Authorization": f"Bearer {self._s.xai_api_key}"}
        try:
            self._ws = await websockets.connect(url, additional_headers=headers, max_size=2**22)
        except Exception as exc:  # noqa: BLE001 - surface any handshake failure to the wearer
            raise SttError(f"STT connect failed: {exc}") from exc
        self._reader = asyncio.create_task(self._read_loop())

    async def feed(self, pcm: bytes) -> None:
        if self._error:
            raise SttError(self._error)
        if not self._ready.is_set():
            # Hold audio until transcript.created, as the API asks.
            if self._pending_bytes + len(pcm) <= _MAX_PENDING_BYTES:
                self._pending.append(pcm)
                self._pending_bytes += len(pcm)
            return
        assert self._ws is not None
        await self._ws.send(pcm)

    async def finish(self, timeout: float = 15.0) -> str:
        """Stop the utterance and return the final transcript."""
        if self._ws is None:
            return self.text
        try:
            await asyncio.wait_for(self._ready.wait(), timeout=timeout)
            if not self._done.is_set():
                await self._flush_pending()
                await self._ws.send(json.dumps({"type": "audio.done"}))
                await asyncio.wait_for(self._done.wait(), timeout=timeout)
        except TimeoutError:
            log.warning("STT finish timed out; using text so far")
        except websockets.ConnectionClosed:
            log.warning("STT socket closed before audio.done; using text so far")
        finally:
            await self.close()
        if self._error and not self.text:
            raise SttError(self._error)
        return self.text

    async def close(self) -> None:
        if self._ws is not None:
            await self._ws.close()
        if self._reader is not None:
            self._reader.cancel()
            try:
                await self._reader
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
            self._reader = None

    # ----- internals --------------------------------------------------------
    async def _flush_pending(self) -> None:
        assert self._ws is not None
        # Loop: feed() may queue more audio while we are awaiting sends.
        while self._pending:
            pending, self._pending, self._pending_bytes = self._pending, [], 0
            for chunk in pending:
                await self._ws.send(chunk)

    async def _read_loop(self) -> None:
        assert self._ws is not None
        try:
            async for raw in self._ws:
                if isinstance(raw, bytes):
                    continue
                msg = json.loads(raw)
                kind = msg.get("type")
                if kind == "transcript.created":
                    await self._flush_pending()
                    self._ready.set()  # set only after the backlog is out, so order is kept
                elif kind == "transcript.partial":
                    await self._on_partial(msg)
                elif kind == "transcript.done":
                    self._done.set()
                    return
                elif kind == "error":
                    self._error = str(msg.get("message", "unknown STT error"))
                    log.error("STT error: %s", self._error)
        except websockets.ConnectionClosed as exc:
            if not self._done.is_set() and exc.rcvd is not None and exc.rcvd.code != 1000:
                self._error = self._error or f"STT closed: {exc.rcvd.code} {exc.rcvd.reason}"
        finally:
            # Unblock anyone waiting even if the server hung up early.
            self._ready.set()
            self._done.set()

    async def _on_partial(self, msg: dict) -> None:
        text = str(msg.get("text", "")).strip()
        if msg.get("is_final"):
            if self._cumulative:
                self._locked = [text] if text else self._locked
            elif msg.get("speech_final"):
                # Grok closes a phrase with one message repeating the whole phrase, after sending it
                # in is_final chunks. Keep the repeat, drop the chunks, or every phrase shows twice.
                self._locked.append(text or " ".join(self._segment))
                self._segment = []
            elif text:
                self._segment.append(text)
            self._interim = ""
        else:
            self._interim = text
        await self._on_text(self.text)
