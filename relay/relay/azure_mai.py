"""Final pass with Microsoft MAI-Transcribe on Azure Speech (fast transcription API, synchronous).

Thai ASR leaderboard (thai-asr-leaderboard.visai.ai, checked 2026-12-13):
  MAI-Transcribe-2   rank 5, index CER 14.68
  MAI-Transcribe-2.5 rank 6, index CER 14.71   (2x faster than 2, phrase list up to 10,000 words vs 200)
  Paxa STT Lite      rank 8, index CER 15.14
Price: $0.10 per audio hour, listed by Microsoft as a promo until 2026-12-31; 2027 price unpublished.

API (learn.microsoft.com, MAI-Transcribe REST pivot, api-version 2025-10-15):
  POST {endpoint}/speechtotext/transcriptions:transcribe?api-version=2025-10-15
  Ocp-Apim-Subscription-Key: <key>
  multipart: audio (WAV/MP3/FLAC/Ogg-Opus) + definition (JSON string):
    {"locales": ["th"], "enhancedMode": {"enabled": true, "model": "MAI-Transcribe-2.5"},
     "phraseList": {"phrases": [...]}, "modelOptions": {"transcribeStyle": "verbatim"|"clean"}}
  200 -> {"durationMilliseconds": ..., "combinedPhrases": [{"text": ...}], "phrases": [...]}
  Regions with MAI: centralindia, centralus, eastus, northeurope, southeastasia, swedencentral,
  westeurope, westus, westus2. Use southeastasia (Singapore), next to Cloud Run asia-southeast1.
"""

from __future__ import annotations

import json
import logging

import httpx

from .config import Settings

log = logging.getLogger("relay.mai")

API_VERSION = "2025-10-15"
# Phrase list limits per the MAI docs (words, not phrases; we cap the phrase count conservatively).
PHRASE_CAP = {"MAI-Transcribe-2.5": 10000, "MAI-Transcribe-2": 200}


class MaiError(RuntimeError):
    pass


def definition(model: str, language: str, phrases: list[str], style: str = "") -> dict:
    d: dict = {"locales": [language], "enhancedMode": {"enabled": True, "model": model}}
    if phrases:
        cap = PHRASE_CAP.get(model, 200)
        kept, words = [], 0
        for p in phrases:
            n = len(p.split()) or 1
            if words + n > cap:
                break
            kept.append(p)
            words += n
        d["phraseList"] = {"phrases": kept}
    if style:
        d["modelOptions"] = {"transcribeStyle": style}
    return d


def endpoint_url(endpoint: str) -> str:
    return f"{endpoint.rstrip('/')}/speechtotext/transcriptions:transcribe?api-version={API_VERSION}"


async def transcribe(s: Settings, client: httpx.AsyncClient, wav: bytes, model: str | None = None) -> str:
    model = model or s.mai_model
    files = {
        "audio": ("utterance.wav", wav, "audio/wav"),
        "definition": (None, json.dumps(definition(model, s.stt_language, list(s.stt_keyterms), s.mai_style)), "application/json"),
    }
    headers = {"Ocp-Apim-Subscription-Key": s.azure_speech_key}
    try:
        r = await client.post(endpoint_url(s.azure_speech_endpoint), files=files, headers=headers, timeout=s.mai_timeout_s)
    except httpx.HTTPError as exc:
        raise MaiError(f"Azure unreachable: {exc}") from exc
    try:
        body = r.json()
    except ValueError as exc:
        raise MaiError(f"Azure returned {r.status_code} with a non-JSON body") from exc
    if r.status_code != 200:
        err = body.get("error") or {}
        raise MaiError(f"Azure {r.status_code}: {err.get('code', '')} {err.get('message', str(body)[:200])}".strip())
    phrases = body.get("combinedPhrases") or []
    text = " ".join(str(p.get("text", "")).strip() for p in phrases if p.get("text")).strip()
    log.info("MAI %s: %.1fs audio", model, (body.get("durationMilliseconds") or 0) / 1000)
    return text
