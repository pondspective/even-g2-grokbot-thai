"""Second pass: re-transcribe the whole utterance with Paxa STT Lite (recordings API).

Why: push-to-talk means the full clip exists the moment you let go, and on the
Thai ASR leaderboard every model scores better on whole clips than streaming.
Paxa STT Lite (batch) ranks 3rd and, per Paxa, handles Thai-English mixing and
writes numbers as digits. Grok's streaming text is still used for the live view
and as the fallback if this call fails.

API (paxalabs.com/docs/speech-to-text):
  POST https://api.paxalabs.com/v1/stt   Authorization: Bearer <key>
  multipart: model, audio (file; format read from the bytes), language hint, vocabulary
  200 -> {"text": ..., "usage": {...}}; errors are problem documents with "title".
  Long requests can return 200 with the failure in the body, so check "title".
"""

from __future__ import annotations

import io
import logging
import wave

import httpx

from .config import Settings

log = logging.getLogger("relay.paxa")


class PaxaError(RuntimeError):
    pass


def pcm16_to_wav(pcm: bytes, sample_rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm)
    return buf.getvalue()


async def transcribe(s: Settings, client: httpx.AsyncClient, wav: bytes) -> str:
    data: dict[str, str | list[str]] = {"model": s.paxa_model, "language": s.stt_language}
    if s.paxa_style:
        data["style"] = s.paxa_style
    if s.paxa_convention:
        data["convention"] = s.paxa_convention
    if s.stt_keyterms:
        # Paxa allows up to 50 vocabulary terms of 50 characters each (repeated form field).
        data["vocabulary"] = [t[:50] for t in s.stt_keyterms[:50]]
    files = {"audio": ("utterance.wav", wav, "audio/wav")}
    headers = {"Authorization": f"Bearer {s.paxa_api_key}"}
    try:
        r = await client.post(s.paxa_url, data=data, files=files, headers=headers, timeout=s.paxa_timeout_s)
    except httpx.HTTPError as exc:
        raise PaxaError(f"Paxa unreachable: {exc}") from exc
    try:
        body = r.json()
    except ValueError as exc:
        raise PaxaError(f"Paxa returned {r.status_code} with a non-JSON body") from exc
    if r.status_code != 200 or "title" in body:
        raise PaxaError(f"Paxa {body.get('status', r.status_code)}: {body.get('title', r.text[:200])}")
    text = str(body.get("text", "")).strip()
    usage = body.get("usage") or {}
    log.info("Paxa: %.1fs audio, %s credits", usage.get("seconds", 0), usage.get("credits", "?"))
    return text
