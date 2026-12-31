"""Live (streaming) Thai speech to text with MAI-Transcribe-2-Streaming, through the Azure Speech SDK.

Same interface as stt.SttSession (open / feed / finish / close / text), so main.py can use either.
Pick it with LIVE_STT=mai, or live_stt "mai" on the phone's start message. Grok stays the default. Off skips it.

How (learn.microsoft.com .../mai-transcribe-2-streaming-speech-sdk, checked 2026-12-14):
    speech_config.model = "mai-transcribe-2-streaming"      # on a normal Speech resource + key + region
Events: `recognizing` = the open phrase so far, `recognized` = a closed phrase. Public preview, no SLA,
one hour per session. The docs mention no phrase list for streaming, so STT_KEYTERMS is not used here.

The SDK runs its callbacks on its own threads; they are handed to the asyncio loop with
call_soon_threadsafe so all state is touched on one thread.
"""

from __future__ import annotations

import asyncio
import logging
from urllib.parse import urlparse

from .config import Settings
from .stt import OnText, SttError

log = logging.getLogger("relay.mai_live")

MODEL = "mai-transcribe-2-streaming"
_LOCALES = {"th": "th-TH", "en": "en-US", "zh": "zh-CN", "ja": "ja-JP", "ko": "ko-KR"}


def region_of(s: Settings) -> str:
    """Region from AZURE_SPEECH_REGION, else from a regional endpoint like https://southeastasia.api.cognitive...."""
    if s.azure_speech_region:
        return s.azure_speech_region
    host = urlparse(s.azure_speech_endpoint).hostname or ""
    if host.endswith(".api.cognitive.microsoft.com"):
        return host.split(".")[0]
    return ""


def locale_of(language: str) -> str:
    return language if "-" in language else _LOCALES.get(language, language)


class MaiLiveSession:
    """One push-to-talk utterance: open, feed PCM16 16 kHz mono, finish, get the text."""

    def __init__(self, settings: Settings, on_text: OnText):
        self._s = settings
        self._on_text = on_text
        self._loop: asyncio.AbstractEventLoop | None = None
        self._speechsdk = None
        self._rec = None
        self._push = None
        self._locked: list[str] = []  # phrases the model has closed
        self._interim = ""  # the phrase still open
        self._done = asyncio.Event()
        self._error: str | None = None
        self._started = False

    # ----- public -----------------------------------------------------------
    @property
    def text(self) -> str:
        parts = [*self._locked, self._interim] if self._interim else list(self._locked)
        return " ".join(p.strip() for p in parts if p.strip())

    async def open(self) -> None:
        try:
            import azure.cognitiveservices.speech as speechsdk  # heavy import, only for LIVE_STT=mai
        except ImportError as exc:
            raise SttError("MAI live STT needs the azure-cognitiveservices-speech package") from exc
        region = region_of(self._s)
        if not (self._s.azure_speech_key and region):
            raise SttError("MAI live STT needs AZURE_SPEECH_KEY and AZURE_SPEECH_REGION (or a regional endpoint)")
        self._loop = asyncio.get_running_loop()
        self._speechsdk = speechsdk
        cfg = speechsdk.SpeechConfig(subscription=self._s.azure_speech_key, region=region)
        cfg.model = MODEL
        cfg.speech_recognition_language = locale_of(self._s.stt_language)
        fmt = speechsdk.audio.AudioStreamFormat(samples_per_second=16000, bits_per_sample=16, channels=1)
        self._push = speechsdk.audio.PushAudioInputStream(fmt)
        self._rec = speechsdk.SpeechRecognizer(
            speech_config=cfg, audio_config=speechsdk.audio.AudioConfig(stream=self._push))
        self._rec.recognizing.connect(lambda e: self._post(self._on_recognizing, e.result.text))
        self._rec.recognized.connect(lambda e: self._post(self._on_recognized, e.result.text))
        self._rec.canceled.connect(self._canceled)
        self._rec.session_stopped.connect(lambda e: self._post(self._done.set))
        try:
            await asyncio.to_thread(self._rec.start_continuous_recognition)
        except Exception as exc:  # noqa: BLE001 - surface any start failure to the caller
            raise SttError(f"MAI live STT start failed: {exc}") from exc
        self._started = True

    async def feed(self, pcm: bytes) -> None:
        if self._error:
            raise SttError(self._error)
        if self._push is not None:
            self._push.write(pcm)

    async def finish(self, timeout: float = 15.0) -> str:
        """Stop the utterance and return the final transcript."""
        if self._push is not None:
            self._push.close()  # end of audio: the service flushes the last phrase
        try:
            await asyncio.wait_for(self._done.wait(), timeout=timeout)
        except TimeoutError:
            log.warning("MAI live STT finish timed out; using text so far")
        finally:
            await self.close()
        if self._error and not self.text:
            raise SttError(self._error)
        return self.text

    async def close(self) -> None:
        rec, self._rec, self._push = self._rec, None, None
        if rec is not None and self._started:
            self._started = False
            try:
                await asyncio.to_thread(rec.stop_continuous_recognition)
            except Exception as exc:  # noqa: BLE001
                log.debug("stop_continuous_recognition: %s", exc)

    # ----- internals (SDK threads -> loop) -----------------------------------
    def _post(self, fn, *args) -> None:
        if self._loop is not None and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(fn, *args)

    def _canceled(self, e) -> None:
        details = e.cancellation_details
        reason = details.reason.name
        if reason == "Error":  # EndOfStream is the normal end after push.close()
            msg = f"MAI live STT error: {details.error_details}"
            log.error(msg)
            self._post(self._set_error, msg)
        self._post(self._done.set)

    def _set_error(self, msg: str) -> None:
        self._error = msg

    def _on_recognizing(self, text: str) -> None:
        self._interim = text.strip()
        self._notify()

    def _on_recognized(self, text: str) -> None:
        text = text.strip()
        if text:
            self._locked.append(text)
        self._interim = ""
        self._notify()

    def _notify(self) -> None:
        asyncio.ensure_future(self._on_text(self.text))
