"""Settings, read once from environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass, field


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _poll_s(raw: str) -> float:
    """GROKCHAT_POLL_S; zero or negative would hot-loop, so fall back to 0.2s (small positive values are kept)."""
    value = float(raw)
    return value if value > 0 else 0.2


# Bots a question can go to, in the order the phone lists them. BOT_MODE is the default; the phone can pick another.
BOTS = ("grokchat", "claude", "grokbot", "xai")
# Reply timeout for a bot picked on the phone that is not BOT_MODE (REPLY_TIMEOUT_S is set for BOT_MODE).
BOT_TIMEOUT_S = {"grokchat": 30.0, "claude": 120.0, "grokbot": 120.0}


@dataclass(frozen=True)
class Settings:
    # Shared secret the glasses app sends as ?token=... (a WebView WebSocket cannot set headers).
    app_token: str = field(default_factory=lambda: _env("RELAY_APP_TOKEN"))
    # Bearer token Grok Bot sends when it calls our MCP server or POST /reply.
    mcp_token: str = field(default_factory=lambda: _env("MCP_TOKEN"))

    # xAI speech to text (streaming).
    xai_api_key: str = field(default_factory=lambda: _env("XAI_API_KEY"))
    stt_url: str = field(default_factory=lambda: _env("XAI_STT_URL", "wss://api.x.ai/v1/stt"))
    stt_model: str = field(default_factory=lambda: _env("STT_MODEL", "grok-voice-transcribe-2.0"))
    stt_language: str = field(default_factory=lambda: _env("STT_LANGUAGE", "th"))
    # Comma separated words to bias recognition (names, brands). Max 100 terms, 50 chars each.
    stt_keyterms: tuple[str, ...] = field(
        default_factory=lambda: tuple(t.strip() for t in _env("STT_KEYTERMS").split(",") if t.strip())
    )

    # Live text while you talk: "grok" (default, xAI streaming STT), "mai" (MAI-Transcribe-2-Streaming
    # through the Azure Speech SDK, public preview), or "off" (no live text; the whole clip goes to the
    # final pass). "mai" reuses AZURE_SPEECH_KEY and needs a region. The phone can override this per utterance.
    live_stt: str = field(default_factory=lambda: _env("LIVE_STT", "grok").lower())

    # Second pass on the whole clip after you let go: "mai" (Azure MAI-Transcribe), "paxa" (Paxa STT Lite)
    # or "grok" (keep Grok's streaming text). Default: "mai" (MAI-Transcribe-2.5). If it fails and
    # PAXA_API_KEY is set, Paxa STT Lite (preview) is tried as the second choice, then Grok's text.
    final_stt: str = field(default_factory=lambda: _env("FINAL_STT", "mai").lower())

    # Azure Speech resource (region with MAI, e.g. southeastasia): https://<name>.cognitiveservices.azure.com
    azure_speech_endpoint: str = field(default_factory=lambda: _env("AZURE_SPEECH_ENDPOINT"))
    azure_speech_key: str = field(default_factory=lambda: _env("AZURE_SPEECH_KEY"))
    # Only for LIVE_STT=mai. Empty = taken from a regional endpoint (https://southeastasia.api.cognitive.microsoft.com).
    azure_speech_region: str = field(default_factory=lambda: _env("AZURE_SPEECH_REGION"))
    mai_model: str = field(default_factory=lambda: _env("MAI_MODEL", "MAI-Transcribe-2.5"))
    mai_style: str = field(default_factory=lambda: _env("MAI_STYLE"))  # "verbatim" (API default) or "clean"
    mai_timeout_s: float = field(default_factory=lambda: float(_env("MAI_TIMEOUT_S", "20")))

    paxa_api_key: str = field(default_factory=lambda: _env("PAXA_API_KEY"))
    paxa_url: str = field(default_factory=lambda: _env("PAXA_URL", "https://api.paxalabs.com/v1/stt"))
    paxa_model: str = field(default_factory=lambda: _env("PAXA_MODEL", "paxa-transcribe-v1"))
    # Optional Paxa knobs: style "verbatim"|"clean", convention "spoken"|"written" (Thai only). Empty = API default.
    paxa_style: str = field(default_factory=lambda: _env("PAXA_STYLE"))
    paxa_convention: str = field(default_factory=lambda: _env("PAXA_CONVENTION"))
    # OpenAI gpt-transcribe (final pass, optional).
    openai_api_key: str = field(default_factory=lambda: _env("OPENAI_API_KEY") or _env("OPEN_AI_API_KEY"))
    openai_url: str = field(default_factory=lambda: _env("OPENAI_STT_URL", "https://api.openai.com/v1/audio/transcriptions"))
    openai_model: str = field(default_factory=lambda: _env("OPENAI_STT_MODEL", "gpt-transcribe"))
    openai_timeout_s: float = field(default_factory=lambda: float(_env("OPENAI_STT_TIMEOUT_S", "20")))
    paxa_timeout_s: float = field(default_factory=lambda: float(_env("PAXA_TIMEOUT_S", "20")))

    # Keep the last N utterances (audio + both transcripts) in memory for GET /debug/recordings.zip.
    # 0 = off. Used to score STT on your own voice through the G2 mic.
    record_last: int = field(default_factory=lambda: int(_env("RECORD_LAST", "0")))

    # Where the transcript goes: "grokbot" (routine webhook), "grokchat" (the Bot's chat), "claude" (a Claude Code
    # routine) or "xai" (plain Grok model call).
    bot_mode: str = field(default_factory=lambda: _env("BOT_MODE", "grokbot").lower())
    grokbot_webhook_url: str = field(default_factory=lambda: _env("GROKBOT_WEBHOOK_URL"))
    grokbot_webhook_key: str = field(default_factory=lambda: _env("GROKBOT_WEBHOOK_KEY"))
    # BOT_MODE=claude: the routine's API trigger (claude.ai/code/routines). The token can only start that routine.
    claude_routine_url: str = field(default_factory=lambda: _env("CLAUDE_ROUTINE_URL"))
    claude_routine_token: str = field(
        default_factory=lambda: _env("CLAUDE_ROUTINE_TOKEN") or _env("CLAUDE_ROUTINE_API_KEY")
    )
    # Bearer token Claude (the routine, or Claude Duet) sends to /mcp, separate from Grok Bot's MCP_TOKEN so either
    # can be cut off alone. Optional outside BOT_MODE=claude. Not accepted on POST /reply.
    claude_mcp_token: str = field(default_factory=lambda: _env("CLAUDE_MCP_TOKEN"))
    # Seconds to wait for the Bot's reply before telling the wearer (and falling back if enabled).
    reply_timeout_s: float = field(default_factory=lambda: float(_env("REPLY_TIMEOUT_S", "120")))
    # If the Bot does not answer in time, ask the plain Grok model instead.
    fallback_to_xai: bool = field(default_factory=lambda: _env("FALLBACK_TO_XAI", "false").lower() == "true")

    # BOT_MODE=grokchat: send into the Grok Bot chat through Cursor's (undocumented) GrokBotService RPCs.
    cursor_api_key: str = field(default_factory=lambda: _env("CURSOR_API_KEY"))
    cursor_api_url: str = field(default_factory=lambda: _env("CURSOR_API_URL", "https://api2.cursor.sh"))
    grokbot_name: str = field(default_factory=lambda: _env("GROKBOT_NAME"))
    # Prepended to every transcript: without the routine's instruction the Bot answers long and formatted.
    grokchat_prefix: str = field(
        default_factory=lambda: os.environ.get(
            "GROKCHAT_PREFIX", "[แว่น G2 · ตอบสั้น ≤300 ตัวอักษร ไม่ใช้ markdown] "
        )
    )
    grokchat_poll_s: float = field(default_factory=lambda: _poll_s(_env("GROKCHAT_POLL_S", "1")))
    # After the Bot's first reply, keep appending its follow-up messages (it often sends an ack first).
    grokchat_followup_quiet_s: float = field(default_factory=lambda: float(_env("GROKCHAT_FOLLOWUP_QUIET_S", "30")))
    grokchat_followup_max_s: float = field(default_factory=lambda: float(_env("GROKCHAT_FOLLOWUP_MAX_S", "60")))
    # After that window, keep watching (slower) for a reply to a long background task. 0 = off.
    grokchat_late_max_s: float = field(default_factory=lambda: float(_env("GROKCHAT_LATE_MAX_S", "1800")))
    grokchat_late_poll_s: float = field(default_factory=lambda: _poll_s(_env("GROKCHAT_LATE_POLL_S", "5")))

    xai_chat_url: str = field(
        default_factory=lambda: _env("XAI_CHAT_URL", "https://api.x.ai/v1/chat/completions")
    )
    # Check the current model name at https://docs.x.ai before deploying.
    xai_model: str = field(default_factory=lambda: _env("XAI_MODEL", "grok-4.7"))

    # Comma separated Host values the MCP endpoint accepts. Empty = no host check (token still required).
    mcp_allowed_hosts: tuple[str, ...] = field(
        default_factory=lambda: tuple(h.strip() for h in _env("MCP_ALLOWED_HOSTS").split(",") if h.strip())
    )

    def keyed(self, name: str) -> bool:
        return bool({
            "mai": self.azure_speech_key and self.azure_speech_endpoint,
            "paxa": self.paxa_api_key,
            "gpt": self.openai_api_key,
        }.get(name))

    def bot_ready(self, name: str) -> bool:
        """Whether this relay has the keys to send a question to that bot."""
        return bool({
            "grokchat": self.cursor_api_key and self.grokbot_name,
            "claude": self.claude_routine_url and self.claude_routine_token and self.claude_mcp_token,
            "grokbot": self.mcp_token and self.grokbot_webhook_url and self.grokbot_webhook_key,
            "xai": self.xai_api_key,
        }.get(name))

    def bots(self) -> dict[str, bool]:
        """Every bot and whether it can be picked on the phone (sent in the ready message)."""
        return {name: self.bot_ready(name) for name in BOTS}

    def bot_for(self, pick: str | None = None) -> str:
        """The bot for one question: the phone's pick when this relay has its keys, else BOT_MODE."""
        return pick if pick in BOTS and self.bot_ready(pick) else self.bot_mode

    def reply_timeout_for(self, bot: str) -> float:
        """REPLY_TIMEOUT_S is set for BOT_MODE; a bot picked on the phone keeps its own default."""
        return self.reply_timeout_s if bot == self.bot_mode else BOT_TIMEOUT_S.get(bot, self.reply_timeout_s)

    def final_chain_for(self, pick: str | None = None) -> list[str]:
        """Engines to try on the whole clip, in order. `pick` is the phone's choice (mai, paxa, gpt, grok);
        anything else means the relay default. The chosen engine goes first; for mai/paxa the other is a keyed backup."""
        choice = pick if pick in ("mai", "paxa", "gpt", "grok") else self.final_stt
        if choice == "gpt":
            return ["gpt"]
        if choice in ("mai", "paxa"):
            other = "paxa" if choice == "mai" else "mai"
            return [choice] + ([other] if other == "paxa" and self.keyed(other) else [])
        return []

    @property
    def final_chain(self) -> list[str]:
        return self.final_chain_for(None)

    def live_engine(self, pick: str | None = None) -> str:
        """Streaming model for one utterance. `pick` is the phone's choice (grok, mai, off);
        anything else means the relay default. Unknown defaults count as grok. off opens no live session."""
        choice = pick if pick in ("grok", "mai", "off") else self.live_stt
        if choice == "mai":
            return "mai"
        if choice == "off":
            return "off"
        return "grok"

    def missing(self) -> list[str]:
        """Names of required settings that are empty, for a clear startup error."""
        need = {"RELAY_APP_TOKEN": self.app_token, "XAI_API_KEY": self.xai_api_key}
        if self.bot_mode == "grokbot":
            need |= {
                "MCP_TOKEN": self.mcp_token,
                "GROKBOT_WEBHOOK_URL": self.grokbot_webhook_url,
                "GROKBOT_WEBHOOK_KEY": self.grokbot_webhook_key,
            }
        if self.bot_mode == "grokchat":
            need |= {"CURSOR_API_KEY": self.cursor_api_key, "GROKBOT_NAME": self.grokbot_name}
        if self.bot_mode == "claude":
            need |= {
                "CLAUDE_ROUTINE_URL": self.claude_routine_url,
                "CLAUDE_ROUTINE_TOKEN": self.claude_routine_token,
                "CLAUDE_MCP_TOKEN": self.claude_mcp_token,
            }
        if self.live_stt == "mai":
            need["AZURE_SPEECH_KEY"] = self.azure_speech_key
            if not self.azure_speech_region and ".api.cognitive.microsoft.com" not in self.azure_speech_endpoint:
                need["AZURE_SPEECH_REGION"] = ""
        if self.final_stt == "paxa":
            need["PAXA_API_KEY"] = self.paxa_api_key
        if self.final_stt == "mai":
            need["AZURE_SPEECH_KEY"] = self.azure_speech_key
            need["AZURE_SPEECH_ENDPOINT"] = self.azure_speech_endpoint
        return [k for k, v in need.items() if not v]
