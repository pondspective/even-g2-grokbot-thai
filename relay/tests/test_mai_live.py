"""MaiLiveSession text assembly and settings helpers (no network, no Azure SDK needed)."""

import asyncio

from relay.config import Settings
from relay.mai_live import MaiLiveSession, locale_of, region_of


def _settings(**env) -> Settings:
    import os
    old = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    try:
        return Settings()
    finally:
        for k, v in old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def test_region_from_regional_endpoint_or_override():
    assert region_of(_settings(AZURE_SPEECH_ENDPOINT="https://southeastasia.api.cognitive.microsoft.com")) == "southeastasia"
    assert region_of(_settings(AZURE_SPEECH_ENDPOINT="https://x.cognitiveservices.azure.com")) == ""
    assert region_of(_settings(AZURE_SPEECH_ENDPOINT="https://x.cognitiveservices.azure.com",
                               AZURE_SPEECH_REGION="eastus2")) == "eastus2"


def test_locale_mapping():
    assert locale_of("th") == "th-TH"
    assert locale_of("th-TH") == "th-TH"


def test_live_stt_defaults_to_grok():
    assert _settings().live_stt == "grok"
    assert _settings(LIVE_STT="MAI").live_stt == "mai"


def test_phrases_assemble_without_duplicates():
    async def go() -> tuple[str, list[str]]:
        seen: list[str] = []

        async def on_text(t: str) -> None:
            seen.append(t)

        s = MaiLiveSession(Settings(), on_text)
        s._on_recognizing("โอเค")
        s._on_recognizing("โอเคคราวนี้")
        s._on_recognized("โอเคคราวนี้เดี๋ยวเรา")
        s._on_recognizing("ที่ผมบอก")
        await asyncio.sleep(0)  # let the scheduled on_text callbacks run
        return s.text, seen

    text, seen = asyncio.run(go())
    assert text == "โอเคคราวนี้เดี๋ยวเรา ที่ผมบอก"
    assert seen[-1] == text
