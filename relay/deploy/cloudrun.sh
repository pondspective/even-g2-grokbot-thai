#!/usr/bin/env bash
# Deploy the relay to Google Cloud Run (Singapore, closest region to Bangkok).
# Usage:  PROJECT=my-gcp-project ./deploy/cloudrun.sh
# Needs:  gcloud logged in, and these secrets in Secret Manager:
#         xai-api-key, relay-app-token, mcp-token            (always)
#         grokbot-webhook-url, grokbot-webhook-key           (only for BOT_MODE=grokbot)
#         azure-speech-key                                   (only for FINAL_STT=mai, the default)
#         paxa-api-key                                       (FINAL_STT=paxa, or optional 2nd choice behind MAI)
# For FINAL_STT=mai also set AZURE_SPEECH_ENDPOINT=https://<name>.cognitiveservices.azure.com (southeastasia resource).
# Optional: RECORD_LAST=40 keeps your last 40 clips for tools/score_stt.py (in memory, lost on restart).
# First deploy with BOT_MODE=xai (no Grok Bot yet), then rerun with BOT_MODE=grokbot.
set -euo pipefail

PROJECT="${PROJECT:?set PROJECT=your-gcp-project-id}"
REGION="${REGION:-asia-southeast1}"
SERVICE="${SERVICE:-g2-grokbot-relay}"
BOT_MODE="${BOT_MODE:-xai}"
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
  # Paxa STT Lite (preview) is the 2nd choice if MAI fails: attach its key when the secret exists.
  if gcloud secrets describe paxa-api-key --project "$PROJECT" >/dev/null 2>&1; then
    SECRETS="$SECRETS,PAXA_API_KEY=paxa-api-key:latest"
  fi
  : "${AZURE_SPEECH_ENDPOINT:?set AZURE_SPEECH_ENDPOINT=https://<name>.cognitiveservices.azure.com, or FINAL_STT=grok|paxa}"
  SECRETS="$SECRETS,AZURE_SPEECH_KEY=azure-speech-key:latest"
  EXTRA_ENV=",AZURE_SPEECH_ENDPOINT=$AZURE_SPEECH_ENDPOINT,MAI_MODEL=$MAI_MODEL"
fi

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
  --set-env-vars "BOT_MODE=$BOT_MODE,FINAL_STT=$FINAL_STT,LIVE_STT=$LIVE_STT,RECORD_LAST=$RECORD_LAST,STT_LANGUAGE=th,REPLY_TIMEOUT_S=120,FALLBACK_TO_XAI=false$EXTRA_ENV" \
  --set-secrets "$SECRETS"

URL="$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format 'value(status.url)')"
echo
echo "Relay:          $URL/healthz"
echo "Glasses app:    ${URL/https:/wss:}/ws"
echo "Grok Bot MCP:   $URL/mcp   (header  Authorization: Bearer <MCP_TOKEN>)"
