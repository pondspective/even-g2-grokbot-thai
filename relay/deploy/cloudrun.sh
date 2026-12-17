#!/usr/bin/env bash
# Deploy the relay to Google Cloud Run (Singapore, closest region to Bangkok).
# Usage:  PROJECT=my-gcp-project ./deploy/cloudrun.sh
# Needs:  gcloud logged in, and these secrets in Secret Manager:
#         xai-api-key, relay-app-token, mcp-token            (always)
#         grokbot-webhook-url, grokbot-webhook-key           (BOT_MODE=grokbot)
#         cursor-api-key (BOT_MODE=grokchat; also needs GROKBOT_NAME=<exact bot name>)
#         claude-routine-url, claude-routine-token, claude-mcp-token   (BOT_MODE=claude)
#         Bots other than BOT_MODE get their secrets attached when they exist, so the phone can pick them
#         (grokchat also needs GROKBOT_NAME). BOT_MODE is the default when the phone picks none.
#         claude-mcp-token                                   (any other mode, optional: attached when it exists, so Claude Duet can call show_on_glasses)
#         azure-speech-key                                   (only for FINAL_STT=mai, the default)
#         paxa-api-key                                       (FINAL_STT=paxa, or optional 2nd choice behind MAI)
# For FINAL_STT=mai also set AZURE_SPEECH_ENDPOINT=https://<name>.cognitiveservices.azure.com (southeastasia resource).
# Optional: RECORD_LAST=40 keeps your last 40 clips for tools/score_stt.py (in memory, lost on restart).
# First deploy with BOT_MODE=xai (no Grok Bot yet), then rerun with BOT_MODE=grokbot.
# BOT_MODE=grokchat sends glasses text into the Grok Bot chat via Cursor (fast, undocumented API; xAI fallback on by default).
# BOT_MODE=claude starts a Claude Code routine (claude.ai/code/routines); the routine answers through the relay's /mcp.
set -euo pipefail

PROJECT="${PROJECT:?set PROJECT=your-gcp-project-id}"
REGION="${REGION:-asia-southeast1}"
SERVICE="${SERVICE:-g2-grokbot-relay}"
BOT_MODE="${BOT_MODE:-xai}"
if [ "$BOT_MODE" = "grokchat" ]; then
  DEFAULT_REPLY_TIMEOUT_S=30
  DEFAULT_FALLBACK_TO_XAI=true
else
  DEFAULT_REPLY_TIMEOUT_S=120
  DEFAULT_FALLBACK_TO_XAI=false
fi
REPLY_TIMEOUT_S="${REPLY_TIMEOUT_S:-$DEFAULT_REPLY_TIMEOUT_S}"
FALLBACK_TO_XAI="${FALLBACK_TO_XAI:-$DEFAULT_FALLBACK_TO_XAI}"
FINAL_STT="${FINAL_STT:-mai}"
LIVE_STT="${LIVE_STT:-grok}"   # grok (default) or mai (MAI-Transcribe-2-Streaming, preview)
MAI_MODEL="${MAI_MODEL:-MAI-Transcribe-2.5}"
RECORD_LAST="${RECORD_LAST:-0}"
SECRETS="XAI_API_KEY=xai-api-key:latest,RELAY_APP_TOKEN=relay-app-token:latest,MCP_TOKEN=mcp-token:latest"
if [ "$BOT_MODE" = "grokbot" ]; then
  SECRETS="$SECRETS,GROKBOT_WEBHOOK_URL=grokbot-webhook-url:latest,GROKBOT_WEBHOOK_KEY=grokbot-webhook-key:latest"
fi
EXTRA_ENV=""
if [ "$FINAL_STT" = "paxa" ]; then
  SECRETS="$SECRETS,PAXA_API_KEY=paxa-api-key:latest"
fi
if [ "$LIVE_STT" = "mai" ] && [ "$FINAL_STT" != "mai" ]; then
  : "${AZURE_SPEECH_ENDPOINT:?LIVE_STT=mai needs AZURE_SPEECH_ENDPOINT (or AZURE_SPEECH_REGION)}"
  SECRETS="$SECRETS,AZURE_SPEECH_KEY=azure-speech-key:latest"
  EXTRA_ENV=",AZURE_SPEECH_ENDPOINT=$AZURE_SPEECH_ENDPOINT"
fi
if [ "$FINAL_STT" = "mai" ]; then
  # Paxa Transcribe is the 2nd choice if MAI fails: attach its key when the secret exists.
  if gcloud secrets describe paxa-api-key --project "$PROJECT" >/dev/null 2>&1; then
    SECRETS="$SECRETS,PAXA_API_KEY=paxa-api-key:latest"
  fi
  : "${AZURE_SPEECH_ENDPOINT:?set AZURE_SPEECH_ENDPOINT=https://<name>.cognitiveservices.azure.com, or FINAL_STT=grok|paxa}"
  SECRETS="$SECRETS,AZURE_SPEECH_KEY=azure-speech-key:latest"
  EXTRA_ENV=",AZURE_SPEECH_ENDPOINT=$AZURE_SPEECH_ENDPOINT,MAI_MODEL=$MAI_MODEL"
fi
if [ "$BOT_MODE" = "grokchat" ]; then
  # Appended after the MAI blocks above, which assign EXTRA_ENV.
  : "${GROKBOT_NAME:?BOT_MODE=grokchat needs GROKBOT_NAME=<exact Grok Bot name>}"
  SECRETS="$SECRETS,CURSOR_API_KEY=cursor-api-key:latest"
  EXTRA_ENV="$EXTRA_ENV,GROKBOT_NAME=$GROKBOT_NAME"
fi
if [ "$BOT_MODE" = "claude" ]; then
  SECRETS="$SECRETS,CLAUDE_ROUTINE_URL=claude-routine-url:latest,CLAUDE_ROUTINE_TOKEN=claude-routine-token:latest,CLAUDE_MCP_TOKEN=claude-mcp-token:latest"
elif gcloud secrets describe claude-mcp-token --project "$PROJECT" >/dev/null 2>&1; then
  # Lets Claude Duet call show_on_glasses in every mode. Skipped in claude mode, which attaches it above.
  SECRETS="$SECRETS,CLAUDE_MCP_TOKEN=claude-mcp-token:latest"
fi

# Bots picked on the phone: attach each one's keys whose secrets exist (BOT_MODE's were attached above).
has_secret() { gcloud secrets describe "$1" --project "$PROJECT" >/dev/null 2>&1; }
case "$SECRETS" in *GROKBOT_WEBHOOK_URL=*) ;; *)
  if has_secret grokbot-webhook-url && has_secret grokbot-webhook-key; then
    SECRETS="$SECRETS,GROKBOT_WEBHOOK_URL=grokbot-webhook-url:latest,GROKBOT_WEBHOOK_KEY=grokbot-webhook-key:latest"
  fi ;;
esac
case "$SECRETS" in *CURSOR_API_KEY=*) ;; *)
  if [ -n "${GROKBOT_NAME:-}" ] && has_secret cursor-api-key; then
    SECRETS="$SECRETS,CURSOR_API_KEY=cursor-api-key:latest"
    EXTRA_ENV="$EXTRA_ENV,GROKBOT_NAME=$GROKBOT_NAME"
  fi ;;
esac
case "$SECRETS" in *CLAUDE_ROUTINE_URL=*) ;; *)
  if has_secret claude-routine-url && has_secret claude-routine-token; then
    SECRETS="$SECRETS,CLAUDE_ROUTINE_URL=claude-routine-url:latest,CLAUDE_ROUTINE_TOKEN=claude-routine-token:latest"
  fi ;;
esac

# Engines picked on the phone's settings page need their keys on the relay: attach each key whose secret exists.
case "$SECRETS" in *PAXA_API_KEY=*) ;; *)
  gcloud secrets describe paxa-api-key --project "$PROJECT" >/dev/null 2>&1 && SECRETS="$SECRETS,PAXA_API_KEY=paxa-api-key:latest" ;;
esac
gcloud secrets describe openai-api-key --project "$PROJECT" >/dev/null 2>&1 && SECRETS="$SECRETS,OPENAI_API_KEY=openai-api-key:latest"

cd "$(dirname "$0")/.."

gcloud run deploy "$SERVICE" \
  --project "$PROJECT" --region "$REGION" \
  --source . \
  --allow-unauthenticated \
  --timeout 3600 \
  --max-instances 1 \
  --min-instances 0 \
  --concurrency 20 \
  --session-affinity \
  --memory 512Mi --cpu 1 \
  --set-env-vars "BOT_MODE=$BOT_MODE,FINAL_STT=$FINAL_STT,LIVE_STT=$LIVE_STT,RECORD_LAST=$RECORD_LAST,STT_LANGUAGE=th,REPLY_TIMEOUT_S=$REPLY_TIMEOUT_S,FALLBACK_TO_XAI=$FALLBACK_TO_XAI$EXTRA_ENV" \
  --set-secrets "$SECRETS"

URL="$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format 'value(status.url)')"
echo
echo "Relay:          $URL/healthz"
echo "Glasses app:    ${URL/https:/wss:}/ws"
echo "Grok Bot MCP:   $URL/mcp   (header  Authorization: Bearer <MCP_TOKEN>)"
echo "Bots:           BOT_MODE=$BOT_MODE is the default; the phone lists the others it can pick"
echo "Claude MCP:     $URL/mcp   (same URL; sign-in method API key = CLAUDE_MCP_TOKEN)"
