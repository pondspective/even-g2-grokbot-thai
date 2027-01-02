# Even G2 × Grok Bot, in Thai

Speak Thai into your Even G2. See your words on the glasses as you talk. Your own
Grok Bot (with its memory and tools) answers, and the Thai answer shows up on the glasses.

```
 Even G2 mic ──PCM 16 kHz──▶ Even Hub app (TypeScript, runs on your phone)
                                   │  wss://…/ws
                                   ▼
                           Python relay (Cloud Run)
                 ┌─────────────────┼──────────────────────────┐
                 ▼                 ▼                          ▲
      Grok STT (live text)       POST routine webhook ──▶ Grok Bot
      MAI-Transcribe on Azure (whole clip,
        after release = final text; or Paxa)
                                                              │
                         MCP tool reply_to_glasses ◀──────────┘
                                   │
                                   ▼
             app draws the Thai text on a canvas ▶ 4 image tiles ▶ glasses
```

![Simulator: listening, sent, reply](docs/simulator-flow.png)

## Why it is built this way (decisions and trade-offs)

| Decision | Why | Trade-off |
|---|---|---|
| **Thai is drawn as images, not text** | The glasses' firmware font silently drops Thai. In the official simulator, "Grok Bot · พร้อม" renders as "Grok Bot ·". | Each full-screen change is about 800 ms on hardware (Even docs). Only tiles that changed are sent, so a growing transcript usually costs 1 or 2 tiles. The status line and gesture hints are symbols + English, so they stay native text: the per-second timer is a text update, not an image upload. |
| **Mic level bars are native text** (`● REC 0:07 ▁▃▅▂▁`) | They show that the mic hears you, even with no live text. Flat bars: the mic is on but hears nothing. No bars: no audio is reaching the app. The glasses' font has ▁ to █ at one width, so a change is a small text update. | Up to 4 extra text updates a second over Bluetooth while recording. The loudness range (-60 to -20 dB) is a guess: compare it with the `mic level` line in the phone log and adjust `src/meter.ts`. |
| **"Only my voice" (phone setting, off by default)** checks the voice itself once you record a 15 s sample | The Even app's own "wearer / someone else" tag kept whoever was loudest: in a field test (2026-12-31) another person talking alone still came through. Now the relay compares each half second with your voiceprint (NeMo TitaNet small, on the relay's CPU) and turns what does not match into silence. If nothing matches, nothing is transcribed or sent. On those recordings the other person alone was dropped completely. | Tested with one other speaker so far. Someone who sounds like you may pass, and very short commands score close to the limit (0.31 vs 0.27), so **Strictness** is adjustable and the phone log shows the scores. Live text comes about a second later. The relay needs 1 GB of memory. Without a sample, or with a relay that has no models, the old tag-based muting is used. |
| **One queue for all glasses calls, each with a time limit** | Even's guidance: overlapping render, mic and storage calls can drop the Bluetooth link, and one bad hop can hang a call for ~30 s. | A call that times out frees the queue, but the glasses may still finish it, so it can briefly overlap the next call. |
| **Grok Bot via routine webhook + MCP callback** | Grok Bot has no chat API. A routine webhook *starts* a run but does not return the answer, so the Bot sends the answer back by calling our MCP tool. | You wait for a full Bot run (seconds to tens of seconds, **speculation: not measured yet**). The 200 runs/hour per routine limit is far above personal use. |
| **Two passes: Grok STT live, MAI-Transcribe-2.5 final** (changed 2026-12-14, was Paxa STT Lite) | Push-to-talk means the whole clip exists when you let go, and every model on the Thai ASR leaderboard scores better on whole clips than streaming. On 2026-12-13, MAI-Transcribe-2 ranked 5th (index CER 14.68) and 2.5 ranked 6th (14.71), ahead of Paxa STT Lite (8th, 15.14). MAI is also about 4 to 5x cheaper ($0.10 promo, or the leaderboard's $0.1164, vs about $0.51 per audio hour). 2.5 is the default over 2 because the Thai gap is 0.03 (noise), 2.5 is 2x faster, and it takes 10,000 phrase-list words vs 200. | Microsoft calls $0.10 a promo until 2026-12-31, and the 2027 price is unpublished. MAI is in preview. It adds an Azure account and resource (pick **southeastasia**, next to Cloud Run Singapore). About 1 to 2 s extra after release (**speculation, not measured**). If MAI fails, Paxa STT Lite (preview) is tried when `PAXA_API_KEY` is set, then Grok's text. Paxa also stays a one-line switch (`FINAL_STT=paxa`). PoopeyASR was rejected: Paxa says it is built for clean close-mic all-Thai speech. The leaderboard's top 3 (meawnoi, OpenThai2.1, Chinda ASR Pro v2.7) are not wired in. I found no public API docs for meawnoi. |
| **Grok STT for live text** | Same vendor and key as Grok. Thai (`th`) is supported. Streaming is $0.20 per audio hour. | Its Thai accuracy is not on the Thai ASR leaderboard. VISAI OpenSpeech or Paxa PoopeyASR can be swapped in later (see "Next steps"). |
| **Wake word spotted on the phone (openWakeWord), not by streaming to an STT** | $0 extra per hour and nothing leaves the phone until "Hey Jarvis" is heard. Streaming everything to find the phrase would cost $0.20 (Grok STT), $0.54 (MAI-Transcribe-2-Streaming, intro price) or $0.75 (Paxa STT Lite Realtime) per hour the app is open, and send everything said nearby to a vendor. | English phrase only (no on-device spotter does Thai). The glasses mic stays open while the app is showing: battery cost **not measured yet** (see "Wake word"). The app can't be started by voice: Even Hub apps can only be opened from the phone or the glasses menu. |
| **Relay holds every secret** | The xAI key never sits in the WebView. It also gets around CORS. | One more thing to deploy. |
| **One relay instance** | Pending questions and the last 20 replies live in memory. Fine for one person's glasses. | Not for multiple users without Redis or similar. |

## Repo layout

```
relay/            Python 3.12+ FastAPI relay
  relay/main.py   WebSocket /ws, MCP /mcp, POST /reply, /healthz
  relay/stt.py    Grok STT streaming client
  relay/voice.py  "Only my voice": lets through only speech that sounds like your voice sample
  relay/bot.py    Grok Bot webhook + plain Grok fallback
  tests/          end-to-end tests with fake STT and a fake Grok Bot (no xAI account needed)
  dev/fake_stack.py  run everything locally with fakes, for the simulator
  deploy/cloudrun.sh
app/              Even Hub app (Vite + TypeScript, SDK 0.0.16)
  src/main.ts     state machine, input, mic, drawing
  src/render.ts   Thai word wrap (Intl.Segmenter), canvas → 8-bit grey → 4 body tiles
  src/meter.ts    mic level bars on the status line while recording
  src/link.ts     one-at-a-time queue with time limits for every glasses call
  src/speaker.ts  measures the self / other / unknown speaker tags per recording, for the phone log
  src/mute.ts     "Only my voice": turns other people into silence before the audio is sent
  src/home.ts     what the phone's home page reports; src/report.ts builds the "Copy log" text
  src/relay.ts    WebSocket client: notices a dead link, reconnects
  src/wake.ts     "Hey Jarvis" spotter (openWakeWord ONNX via onnxruntime-web)
  src/engine.ts   runs the models in a Web Worker (src/wake.worker.ts), so they can't hold up the glasses
  src/gate.ts     skips the models while it is quiet, so the phone keeps up
  src/vad.ts      Silero VAD; src/endpoint.ts decides when a wake-started recording ends
  src/handsfree.ts routes mic audio to the spotter or end-of-speech; src/micpolicy.ts opens/closes the mic
  scripts/wake-assets.mjs  fetches the models into public/wake/ before dev, build and test
  app.json        permissions: g2-microphone, phone-microphone, network whitelist
```

## Setup, step by step

### 0. Secrets
```bash
openssl rand -hex 24   # RELAY_APP_TOKEN (glasses app ↔ relay)
openssl rand -hex 24   # MCP_TOKEN (Grok Bot ↔ relay)
```
xAI API key: console.x.ai → API Keys (this is the developer API, billed separately from your Grok subscription).

### 1. Deploy the relay to Cloud Run (phase 1: plain Grok, no Bot yet)
```bash
cd relay
gcloud config set project YOUR_PROJECT
gcloud services enable run.googleapis.com secretmanager.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
printf %s "xai-..."          | gcloud secrets create xai-api-key     --data-file=-
printf %s "<RELAY_APP_TOKEN>" | gcloud secrets create relay-app-token --data-file=-
printf %s "<MCP_TOKEN>"       | gcloud secrets create mcp-token       --data-file=-
printf %s "<Azure key>"       | gcloud secrets create azure-speech-key --data-file=-  # see "Azure for MAI" below
printf %s "<PAXA key>"        | gcloud secrets create paxa-api-key    --data-file=-   # optional, paxalabs.com
printf %s "<OpenAI key>"      | gcloud secrets create openai-api-key  --data-file=-   # optional, for GPT-Transcribe
# let Cloud Run read them (replace PROJECT_NUMBER)
for s in xai-api-key relay-app-token mcp-token azure-speech-key paxa-api-key openai-api-key; do
  gcloud secrets add-iam-policy-binding $s \
    --member=serviceAccount:PROJECT_NUMBER-compute@developer.gserviceaccount.com \
    --role=roles/secretmanager.secretAccessor
done
PROJECT=YOUR_PROJECT BOT_MODE=xai RECORD_LAST=40 \
  AZURE_SPEECH_ENDPOINT=https://YOUR-SPEECH.cognitiveservices.azure.com ./deploy/cloudrun.sh
# FINAL_STT=paxa or FINAL_STT=grok to use those instead of MAI
```
**Azure for MAI:** in the Azure portal, create a "Speech" resource (Azure Speech in Foundry Tools), region
**Southeast Asia**, pricing tier Standard S0 (the MAI quota figures are listed for S0; I did not confirm whether the free F0 tier works). Copy its endpoint (`https://<name>.cognitiveservices.azure.com`) and Key 1.
Quota on S0: 600 requests per minute and 100 audio hours per day, far above personal use.

The script prints the three URLs you need. Phase 1 already works end to end: you talk, plain Grok answers.

Before deploying, check `XAI_MODEL` in `relay/relay/config.py` (default `grok-4.7`) against the current model list on docs.x.ai.

### 2. Build and load the glasses app
```bash
cd app
npm install
# put your relay host into app.json → permissions.network.whitelist (both https:// and wss://)
cp .env.example .env    # fill VITE_RELAY_URL (wss://…/ws) and VITE_RELAY_TOKEN, or type them on the phone screen later
                        # (a token in .env is baked into the bundle: fine for a private sideload, not for a public listing)
npm run dev             # then: npx evenhub qr  → scan with the Even app to sideload
npm run pack            # makes grokbot-th.ehpk for `evenhub create` / `evenhub upload`
```
On the glasses: **tap** to start talking, **tap** again to send (or **press and hold**, talk, release).
**Swipe** to page through long answers. **Double tap** cancels a recording, stops waiting, or goes back.
On the main screen (Ready), double tap **exits**, and the glasses ask you to confirm first (Even Hub requires this).
**Cancel / back** in the system menu (**tap, then long press**) cancels or goes back too, but never exits.
**Close** in that menu always exits.

**Phone page:** the home page shows the connection, a preview of the glasses, **History** (your last 50 answered questions as one chat), **Only my voice** and
**Time to stop a question**. Everything else is in Settings (top right): voice sample, transcription, wake word,
display, microphone, relay, and the log under **Diagnostics**, where **Copy log** copies the last 500 lines with
the app version and settings for a bug report (your questions are in it; the token and voiceprint are not). A problem in any of them shows as a notice on the
home page. Wake word, display, microphone and relay changes need **Save and restart**; the rest apply at once.

In Settings, **Transcription engine** chooses the whole-clip pass and **Streaming model** chooses the live
model (Grok STT or MAI-Transcribe-2-Streaming), or **Off** to skip live text and keep only the final pass.
Both are saved on the phone and apply to the next utterance.

**Only my voice:** turn it on, then open Settings → Voice, tap **Record my voice** and read the text aloud for 15 seconds, alone, with
the same microphone you normally use. The relay turns the sample into a voiceprint and sends it back. The
voiceprint is saved only on your phone and goes to the relay with each recording; the relay does not store it.
**Delete sample** removes it. If some of your words are cut, lower **Strictness**. If other people get through,
raise it. The log shows a score per half second.

**Time to stop a question** (off by default): the glasses show the final transcript with `กำลังจะส่ง ปัดเพื่อหยุด`
(about to send, swipe to stop) for 2 seconds before anything goes to the Bot. **Swipe**, **double tap** or **Cancel / back** stops it, and the
glasses show `Not sent`. A tap does nothing in those 2 seconds, because the menu gesture starts with a tap.
Opening the menu pauses the 2 seconds. The relay sends a question only after the app confirms it, so a lost
connection, a sleeping phone or leaving the app means it is not sent. The time starts when the text is on the
glasses, so each question takes about 2 seconds plus one screen change longer. It needs a relay with this
feature; the phone page says so if yours is too old. Change `WINDOW_MS` in `app/src/convo.ts` to tune the time.

**Screen sleep:** a reply stays on screen for 60 s after it arrives or after your last touch, then the
screen goes dark. The app draws an all-black frame, and black emits no light on the G2. The SDK has no real
display-off call. **Tap, swipe or double tap** to bring the same reply and page back; that touch does
nothing else, so it won't start a recording. **Press and hold** wakes it and starts talking. A new reply or
a Bot follow-up lights the screen by itself. Only the reply screen sleeps: Ready, recording and waiting
stay lit. Change `SLEEP_AFTER_MS` in `app/src/convo.ts` to tune the time.

**Wake word (hands-free):** while the app is open on the glasses (also when its reply screen is dark),
say **"Hey Jarvis"** and then your request in Thai. It works like press and hold, but sends by itself when
you stop talking for **1.5 s**. If you say nothing within **6 s** it cancels, and it sends at **30 s**.
A tap still sends early, and double tap cancels. It does not open Even AI. Detection runs on the phone
(openWakeWord); audio goes to the relay only after the wake word, as with a tap.
- **Turn it off:** phone page → Settings → Glasses → turn off **Listen for “Hey Jarvis”** → **Save and restart**. Off, the mic only opens while you
  tap or hold, exactly as before, and the models are not loaded.
- **The app must be open.** Even Hub apps can't be started by voice; "Hey Even" is a system feature.
- **Battery:** the log (Settings → Diagnostics) shows the glasses' battery level. To measure, keep the app open for one hour with
  the wake word on, then one hour with it off, and compare the drops.
- **"Hey Grok" instead:** train a model with openWakeWord's training notebook, add its `.onnx` to
  `app/scripts/wake-assets.mjs`, and change `WAKE_LABEL` and `WAKE_MODEL_FILE` in `app/src/wake.ts`.
- Tune in code: `WAKE_THRESHOLD` (`app/src/wake.ts`), `GATE_RMS` (`app/src/handsfree.ts`, how loud a sound must be to be checked), the 1.5 s / 6 s / 30 s in `app/src/endpoint.ts`.
- The models add about 6 MB and the ONNX runtime about 15 MB to the app (`.ehpk` is 8.2 MB compressed).

**Lost connection:** the app pings the relay every 20 s. If the relay goes silent, the app notices 60 to
80 s after its last message, shows `x Relay offline` and reconnects by itself. A recording in progress is
dropped with a message, so say it again. While you wait for an answer, the app keeps waiting. If nothing
has come 3 minutes after you asked, it says so. On every connect, the app asks the relay for its last 20
replies and adds the ones it doesn't have, oldest first. Those 20 live in the relay's memory, so a relay
restart loses them.

**If double tap opens Even AI instead:** a double-tap shortcut set in the Even app takes the gesture
before this app sees it, even while the app is open. Use **Cancel / back** from the menu instead.
Apps can't claim or remap system gestures (SDK 0.0.16). Open the app from the glasses menu or the
Even app. Even app 2.3.2 added a customisable long-press shortcut for G2 and R1. If your version
lets you bind it to an Even Hub app, that's a one-gesture way in. I haven't confirmed this.

**Dashboard widget** (needs Even app 2.5.0+). Add it from the Even app's Dashboard. Every 5 minutes the
phone calls `GET /widget?token=…` on the deployed relay and shows three English lines:

```
Relay OK 14:05 · app on        ← time of the last successful refresh; stale time = relay unreachable
Today: 4 chats, 3.2 min        ← "Since 09:12" when the relay restarted today (counts are in memory)
14:02 Tomorrow there is a 60% chance of rain in Bangkok…   ← Grok's English summary of the last reply
```

English only: the firmware font drops Thai. The summary costs one short xAI call per new reply, made only
when the widget asks. The relay URL is fixed in `app/public/widget/manifest.json` (change it there if you
redeploy elsewhere). The app copies your token to the `g2grok.widgetToken` storage key on start and on
**Save**, so open the app once after installing. Preview it with `evenhub qr` → Even Hub → profile →
Developer hub → **Widget preview**. The simulator does not show widgets.

### 3. Connect Grok Bot (phase 2)
These steps follow the Grok Bot docs (Routine triggers, MCP support). The exact buttons may differ.

1. **Add the relay as a connector** (Grok Bot desktop app → Use the computer and apps → Connect an app):
   - URL: `https://YOUR-RELAY/mcp`, transport: Streamable HTTP
   - Custom header: `Authorization: Bearer <MCP_TOKEN>`
   - It should list one tool: `reply_to_glasses`.
2. **Create a routine** named "Glasses" with this instruction:
   > When this routine runs, the request body has `msg_id` and `text`. `text` is Pond speaking Thai
   > through his Even G2 glasses. Treat it as a normal message from Pond and use your usual memory and tools.
   > Answer in Thai unless he asks otherwise: at most about 300 characters, plain text, no markdown, emoji or links.
   > Then call `reply_to_glasses` from the even-g2-glasses connector **exactly once**, with the same `msg_id` and your answer.
   > If the job needs longer work, first send a short Thai acknowledgement through `reply_to_glasses`, then continue in chat.
3. **Ask the Bot to add a webhook trigger** to that routine. Open the routine on desktop and copy **POST to** (URL) and **key**.
4. Store them and redeploy:
   ```bash
   printf %s "<POST to URL>" | gcloud secrets create grokbot-webhook-url --data-file=-
   printf %s "<key>"         | gcloud secrets create grokbot-webhook-key --data-file=-
   # (grant secretAccessor on both, as in step 1)
   PROJECT=YOUR_PROJECT BOT_MODE=grokbot ./deploy/cloudrun.sh
   ```
5. Test without the glasses:
   ```bash
   curl -X POST "<POST to URL>" -H "Authorization: Bearer <key>" -H "Content-Type: application/json" \
        -d '{"msg_id":"test1","text":"สวัสดี ทดสอบระบบ"}'
   ```
   The Bot's chat should show the run, and the relay logs should show a `reply_to_glasses` call.

**Not yet verified (check on the first real run):**
- that a webhook-started routine run can call a custom MCP connector. If it can't, set `FALLBACK_TO_XAI=true` so plain Grok answers after `REPLY_TIMEOUT_S`. Then ask the Bot for another way back, such as the HTTP `POST /reply` endpoint (same Bearer `MCP_TOKEN`, body `{"msg_id","text"}`).
- MAI's exact response for Thai: the code reads `combinedPhrases[].text` (shown in Azure's REST reference). The MAI page
  itself shows no response example.
- that Paxa accepts `vocabulary` as a repeated multipart field (the docs list the parameter but show no multipart example). If Paxa rejects it, leave `STT_KEYTERMS` empty for the Paxa pass.
- whether Grok STT's `is_final` events carry only the new chunk (assumed) or the whole text so far. If the transcript repeats itself, set `STT_CUMULATIVE_FINALS=true`.

### Grok Bot chat mode (BOT_MODE=grokchat)
An alternative to the routine webhook in step 3. The relay sends your glasses transcript into your Grok Bot chat and reads the Bot's reply back from that chat.

Measured latency (time to reply): 6.3 to 8.4 s, versus 38 to 68 s for the routine webhook (`BOT_MODE=grokbot`).

If the Bot sends an acknowledgement first and the real answer afterwards, follow-up Bot messages arriving within the quiet window (`GROKCHAT_FOLLOWUP_QUIET_S`) are appended to the answer on the glasses. A reply that arrives much later (the Bot finished a long background task) is still appended, for up to `GROKCHAT_LATE_MAX_S`, unless you ask a new question first.

**Caveat:** this uses undocumented Cursor RPCs at `api2.cursor.sh`, the same calls the Grok Bot phone app makes. They may break without notice. When that happens, plain Grok answers instead (`FALLBACK_TO_XAI` defaults to `true` in this mode).

Key setup:
1. In the Cursor dashboard, go to API Keys and create a **User** key.
2. Store it and let Cloud Run read it (as in step 1):
   ```bash
   printf %s "<cursor key>" | gcloud secrets create cursor-api-key --data-file=-
   # grant secretAccessor on cursor-api-key, as in step 1
   ```
3. Deploy, with `GROKBOT_NAME` set to the exact name of your Bot:
   ```bash
   PROJECT=YOUR_PROJECT BOT_MODE=grokchat GROKBOT_NAME=YourBot ./deploy/cloudrun.sh
   ```

### AWS instead of GCP
App Runner doesn't support WebSockets and is closed to new customers, so use a small EC2 or Lightsail instance:
`docker build -t relay relay && docker run -d --env-file relay.env -p 8080:8080 relay`, with Caddy in front for automatic HTTPS
(`your.domain { reverse_proxy localhost:8080 }`).

## Score speech-to-text on your own voice (do this before step 3)
The leaderboard is someone else's audio. This scores Grok live, Grok whole-clip, Paxa Transcribe and
(optionally) PoopeyASR on your voice, through the G2 mic, with your Thai-English mixing.

```bash
export RELAY=https://YOUR-RELAY  TOKEN=<RELAY_APP_TOKEN>
curl -X DELETE -H "Authorization: Bearer $TOKEN" $RELAY/debug/recordings     # start clean
# on the glasses: read relay/tools/sentences_th.txt in order, tap-speak-tap per line (20 lines)
curl -H "Authorization: Bearer $TOKEN" $RELAY/debug/recordings.zip -o recordings.zip   # download right after
cd relay && export XAI_API_KEY=... AZURE_SPEECH_ENDPOINT=... AZURE_SPEECH_KEY=... PAXA_API_KEY=...
python tools/score_stt.py ../recordings.zip tools/sentences_th.txt --mai --mai2 --paxa --grok-batch
#   add --poopey after `pip install paxa-poopeyasr` and `hf auth login` (accept the model terms on Hugging Face first)
#   --skip 7 drops a botched take; --vocab "FrontRunnr,Even G2" sets boost words for re-runs
```
Clips live only in the relay's memory (max `RECORD_LAST`). Cloud Run can scale to zero about 15 minutes after the
last request, so download soon after reading, or deploy with `--min-instances 1` for the session.
It prints CER per engine (lower is better), a "no digits" column (PoopeyASR spells numbers as words), and the
3 worst sentences per engine. All re-run engines hear the exact same saved WAVs.
Decision rule (suggested): pick the lowest-CER whole-clip engine, but keep a second vendor only if it beats Grok
whole-clip by more than about 2 CER points on your voice. Otherwise set `FINAL_STT=grok` and keep one vendor.
With 20 sentences (about 400 Thai characters), differences under about 2 points are mostly noise.

## Run and test locally (no xAI account)
```bash
cd relay && pip install -r requirements.txt -r requirements-dev.txt
python -m pytest -q                 # 10 tests: Bot reply via MCP, fallback to plain Grok, MAI and Paxa final passes,
                                    # their failures fall back to Grok text, phrase-list caps, recordings zip, scorer
python dev/fake_stack.py            # relay on ws://localhost:8099/ws?token=dev with fake STT + fake Bot
cd ../app && printf 'VITE_RELAY_URL=ws://localhost:8099/ws\nVITE_RELAY_TOKEN=dev\n' > .env.local
npm run dev && npm run sim          # Even Hub simulator; automation API on :9898
```

## Settings (relay environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `RELAY_APP_TOKEN` | required | token the glasses app sends |
| `XAI_API_KEY` | required | xAI key for STT (and plain Grok) |
| `BOT_MODE` | `grokbot` | `grokbot`, `grokchat` or `xai` (see "Grok Bot chat mode" above) |
| `MCP_TOKEN` | required for grokbot | Bearer Grok Bot uses on `/mcp` and `/reply` |
| `GROKBOT_WEBHOOK_URL` / `_KEY` | required for grokbot | from the routine's Webhook section |
| `CURSOR_API_KEY` | required for grokchat | Cursor User API key, used for the Grok Bot chat calls |
| `GROKBOT_NAME` | required for grokchat | exact name of your Grok Bot |
| `GROKCHAT_PREFIX` | `[แว่น G2 · ตอบสั้น ≤300 ตัวอักษร ไม่ใช้ markdown] ` | text added before each transcript sent to the Bot (asks for a short, plain answer) |
| `GROKCHAT_POLL_S` | `1` | seconds between checks for the Bot's reply |
| `GROKCHAT_FOLLOWUP_QUIET_S` | `30` | after the first reply, stop watching for more Bot messages after this many quiet seconds (a tool-using answer can arrive 10+ s after the Bot's acknowledgement) |
| `GROKCHAT_FOLLOWUP_MAX_S` | `60` | longest time to keep watching for follow-up messages after the first reply |
| `GROKCHAT_LATE_MAX_S` | `1800` | after that window, keep watching (slower) this long for a reply to a long background task, and show it on the glasses; `0` turns it off |
| `GROKCHAT_LATE_POLL_S` | `5` | poll interval during that late watch |
| `REPLY_TIMEOUT_S` | `120` (`30` with grokchat) | how long to wait for the Bot |
| `FALLBACK_TO_XAI` | `false` (`true` with grokchat) | ask plain Grok if the Bot is late or fails |
| `STT_LANGUAGE` | `th` | Grok STT language code |
| `STT_KEYTERMS` | empty | comma-separated words to bias STT (names, brands: `FrontRunnr,Even G2`); sent to Grok as `keyterm` and Paxa as `vocabulary` |
| `LIVE_STT` | `grok` | live text while you talk: `grok` (default), `mai` (MAI-Transcribe-2-Streaming through the Azure Speech SDK, **public preview, no SLA**; reuses `AZURE_SPEECH_KEY`), or `off` (no live text; the whole clip goes to the final pass). The phone's **Streaming model** menu overrides this for the next utterance and is saved on the phone. It takes the region from a regional endpoint like `https://southeastasia.api.cognitive.microsoft.com`, or set `AZURE_SPEECH_REGION`. No phrase list: `STT_KEYTERMS` is not used. On one 12 s Thai clip it was clean but misheard one phrase ("Cinema Land"), so compare on your voice with `score_stt.py` before switching |
| `AZURE_SPEECH_REGION` | from the endpoint | only for `LIVE_STT=mai` with a custom-domain endpoint |
| `FINAL_STT` | `mai` | whole-clip pass after release: `mai` (MAI-Transcribe-2.5, default), `paxa` (Paxa Transcribe, `paxa-transcribe-v1`), or `grok`. With `mai` and `PAXA_API_KEY` set, Paxa is tried if MAI fails, then Grok |
| `AZURE_SPEECH_ENDPOINT` / `AZURE_SPEECH_KEY` | empty | Azure Speech resource for MAI (Southeast Asia) |
| `MAI_MODEL` | `MAI-Transcribe-2.5` | or `MAI-Transcribe-2` (exact casing) |
| `MAI_STYLE` | API default (`verbatim`) | `clean` drops fillers |
| `PAXA_API_KEY` | empty | Paxa Labs key (paxalabs.com) |
| `OPENAI_API_KEY` | empty | OpenAI key, only for GPT-Transcribe (`OPENAI_STT_MODEL`, default `gpt-transcribe`). Pick the engine in the phone app: Settings → Transcription engine |
| `PAXA_STYLE` / `PAXA_CONVENTION` | API defaults | `clean` drops fillers; `written` changes Thai output form |
| `RECORD_LAST` | `0` | keep last N clips + transcripts for `/debug/recordings.zip` |
| `XAI_MODEL` | `grok-4.7` | model for plain Grok mode |
| `MCP_ALLOWED_HOSTS` | empty | set to your relay host to turn on the MCP Host check |

## Next steps
- Run the 20-sentence score above, then decide `FINAL_STT`.
- Measure time from release to reply on hardware (STT finalize + MAI + Bot run).
- If the live text itself is too wrong to be useful, swap the live engine: VISAI OpenSpeech's Docker `/stream` takes the
  same 16 kHz PCM16 mono the glasses send.

Credits: speech-to-text by xAI Grok STT. Wake word by [openWakeWord](https://github.com/dscripka/openWakeWord) (code Apache-2.0; the pre-trained "hey jarvis" model is CC BY-NC-SA 4.0, so non-commercial use only: fine for a personal sideload or beta, not a paid listing). Voice matching by NVIDIA [NeMo](https://github.com/NVIDIA/NeMo) [TitaNet small](https://catalog.ngc.nvidia.com/orgs/nvidia/teams/nemo/models/titanet_small) (covered by the NeMo Toolkit license) and [Silero VAD](https://github.com/snakers4/silero-vad) (MIT, also used on the phone to end wake word recordings), run on the relay with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0). If you switch to VISAI OpenSpeech or Paxa PoopeyASR, follow their CC BY-SA 4.0 credit rules.
