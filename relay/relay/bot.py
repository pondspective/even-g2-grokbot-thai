"""Hand the transcript to Grok Bot (or to the plain Grok model).

Grok Bot has no chat API. What it does have (docs.grok.com, "Routine triggers"):
a routine can carry a webhook trigger. A POST with `Authorization: Bearer <key>`
starts a run, and the JSON body reaches the Bot with the routine's instruction.
A 200 only means "run started"; the answer is NOT in the HTTP response.

So the reply comes back a different way: the routine's instruction tells the Bot
to call the `reply_to_glasses` tool on this relay's MCP server (see mcp_reply.py).
"""

from __future__ import annotations

import logging

import httpx

from .config import Settings

log = logging.getLogger("relay.bot")

SYSTEM_PROMPT = (
    "You are Pond's personal assistant, answering through his smart glasses. "
    "He speaks Thai. Reply in Thai unless he asks otherwise. "
    "Keep it short: at most 3 short sentences, plain text, no markdown, no emoji."
)


class BotError(RuntimeError):
    pass


async def send_to_grokbot(s: Settings, client: httpx.AsyncClient, msg_id: str, text: str) -> None:
    body = {
        "msg_id": msg_id,
        "text": text,
        "lang": s.stt_language,
        "source": "even-g2-glasses",
        "reply_with": "Call the reply_to_glasses tool with this msg_id and your answer.",
    }
    headers = {"Authorization": f"Bearer {s.grokbot_webhook_key}", "Content-Type": "application/json"}
    try:
        r = await client.post(s.grokbot_webhook_url, json=body, headers=headers, timeout=20)
    except httpx.HTTPError as exc:
        raise BotError(f"Grok Bot webhook unreachable: {exc}") from exc
    if r.status_code != 200:
        # Docs: any non-200 means no run started (paused routine, wrong key, or hourly limit).
        raise BotError(f"Grok Bot webhook returned {r.status_code}: {r.text[:200]}")
    log.info("Grok Bot run started for %s", msg_id)


async def ask_xai(s: Settings, client: httpx.AsyncClient, text: str, system: str = SYSTEM_PROMPT,
                  max_tokens: int = 400) -> str:
    """Direct Grok model call (OpenAI-compatible). Fast, but has none of Grok Bot's memory or tools."""
    payload = {
        "model": s.xai_model,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": text}],
        "max_tokens": max_tokens,
    }
    headers = {"Authorization": f"Bearer {s.xai_api_key}"}
    try:
        r = await client.post(s.xai_chat_url, json=payload, headers=headers, timeout=60)
        r.raise_for_status()
        return r.json()["choices"][0]["message"]["content"].strip()
    except (httpx.HTTPError, KeyError, IndexError, ValueError) as exc:
        raise BotError(f"Grok API call failed: {exc}") from exc
