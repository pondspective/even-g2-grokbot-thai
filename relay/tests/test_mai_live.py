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


def test_live_engine_phone_choice_or_relay_default():
    grok = _settings(LIVE_STT="grok")
    assert grok.live_engine(None) == "grok"
    assert grok.live_engine("nope") == "grok"
    assert grok.live_engine("mai") == "mai"
    assert grok.live_engine("off") == "off"
    assert _settings(LIVE_STT="OFF").live_engine(None) == "off"
    assert _settings(LIVE_STT="MAI").live_engine("grok") == "grok"
    # An unknown relay default still streams with Grok rather than going silent.
    assert _settings(LIVE_STT="something").live_engine(None) == "grok"


def test_live_off_does_not_require_azure():
    base = {
        "RELAY_APP_TOKEN": "t", "XAI_API_KEY": "k", "BOT_MODE": "xai", "FINAL_STT": "grok",
        "AZURE_SPEECH_KEY": "", "AZURE_SPEECH_REGION": "",
    }
    off = _settings(LIVE_STT="off", **base).missing()
    assert "AZURE_SPEECH_KEY" not in off and "AZURE_SPEECH_REGION" not in off
    mai = _settings(LIVE_STT="mai", AZURE_SPEECH_ENDPOINT="https://x.cognitiveservices.azure.com", **base).missing()
    assert "AZURE_SPEECH_KEY" in mai and "AZURE_SPEECH_REGION" in mai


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
