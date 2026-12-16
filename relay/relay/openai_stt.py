"""Final pass with OpenAI gpt-transcribe (POST /v1/audio/transcriptions, multipart, Bearer key).

Docs: developers.openai.com/api/docs/models/gpt-transcribe ($0.0045 per audio minute).
The page does not list accepted formats; WAV is accepted by this endpoint family.
"""

from __future__ import annotations

import logging

import httpx

from .config import Settings

log = logging.getLogger("relay.openai_stt")


class OpenAiSttError(RuntimeError):
    pass


async def transcribe(s: Settings, client: httpx.AsyncClient, wav: bytes) -> str:
    data = {"model": s.openai_model, "language": s.stt_language, "response_format": "json"}
    files = {"file": ("utterance.wav", wav, "audio/wav")}
    headers = {"Authorization": f"Bearer {s.openai_api_key}"}
    try:
        r = await client.post(s.openai_url, data=data, files=files, headers=headers, timeout=s.openai_timeout_s)
    except httpx.HTTPError as exc:
        raise OpenAiSttError(f"OpenAI unreachable: {exc}") from exc
    try:
        body = r.json()
    except ValueError as exc:
        raise OpenAiSttError(f"OpenAI returned {r.status_code} with a non-JSON body") from exc
    if r.status_code != 200:
        msg = (body.get("error") or {}).get("message", r.text[:200]) if isinstance(body, dict) else r.text[:200]
        raise OpenAiSttError(f"OpenAI {r.status_code}: {msg}")
    return str(body.get("text", "")).strip()
