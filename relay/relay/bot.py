"""Hand the transcript to Grok Bot, to a Claude Code routine, or to the plain Grok model.

Grok Bot has no chat API. What it does have (docs.grok.com, "Routine triggers"):
a routine can carry a webhook trigger. A POST with `Authorization: Bearer <key>`
starts a run, and the JSON body reaches the Bot with the routine's instruction.
A 200 only means "run started"; the answer is NOT in the HTTP response.

So the reply comes back a different way: the routine's instruction tells the Bot
to call the `reply_to_glasses` tool on this relay's MCP server (see mcp_reply.py).

A Claude Code routine (BOT_MODE=claude) works the same way: its /fire endpoint only starts a run.
"""

from __future__ import annotations

import logging

import httpx

from .config import Settings
from .hub import Turn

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


def claude_text(msg_id: str, question: str, turns: list[Turn]) -> str:
    """What the routine reads. Every run is a new session, so a follow-up question needs the earlier turns."""
    lines = [f"msg_id: {msg_id}"]
    for t in turns:
        lines += [f"earlier question: {t.question}", f"earlier answer: {t.answer}"]
    return "\n".join([*lines, f"question: {question}"])


async def send_to_claude(s: Settings, client: httpx.AsyncClient, msg_id: str, text: str, turns: list[Turn]) -> None:
    """Start one run of the Claude Code routine. Never retried: every accepted POST starts another run.

    Raises BotError only when no run started. If the request went out but no response came back, a run may
    have started, so this returns normally and the caller keeps waiting for the reply.
    """
    headers = {"Authorization": f"Bearer {s.claude_routine_token}", "anthropic-version": "2023-06-01"}
    try:
        r = await client.post(s.claude_routine_url, json={"text": claude_text(msg_id, text, turns)},
                              headers=headers, timeout=20)
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout, httpx.UnsupportedProtocol,
            httpx.InvalidURL) as exc:
        raise BotError(f"Claude routine unreachable: {exc}") from exc
    except httpx.HTTPError as exc:
        log.warning("No response from the Claude routine for %s (%r); a run may have started, still waiting",
                    msg_id, exc)
        return
    if r.status_code == 429:
        raise BotError("Claude routine: hourly limit reached, try again later")
    if not r.is_success:
        raise BotError(f"Claude routine returned {r.status_code}: {r.text[:200]}")
    log.info("Claude run started for %s", msg_id)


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
