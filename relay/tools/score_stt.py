"""Score Thai speech-to-text engines on YOUR voice through the G2 mic.

1. Deploy the relay with RECORD_LAST=40 (and PAXA_API_KEY set).
2. Clear old clips:   curl -X DELETE -H "Authorization: Bearer $RELAY_APP_TOKEN" $RELAY/debug/recordings
3. On the glasses, read tools/sentences_th.txt in order, one sentence per tap-speak-tap.
   (If you fluff one, finish the 20 anyway and fix the order with --skip.)
4. Download:          curl -H "Authorization: Bearer $RELAY_APP_TOKEN" $RELAY/debug/recordings.zip -o recordings.zip
5. Score:             python tools/score_stt.py recordings.zip tools/sentences_th.txt --mai --mai2 --paxa --grok-batch

Engines
  grok_stream  Grok STT streaming, as the glasses saw it live      (already in the zip)
  <x>_live     the relay's final pass, whatever FINAL_STT was       (already in the zip, e.g. mai_live)
  mai2.5       Azure MAI-Transcribe-2.5 on the whole clip          (--mai,  needs AZURE_SPEECH_ENDPOINT + AZURE_SPEECH_KEY)
  mai2         Azure MAI-Transcribe-2 on the whole clip            (--mai2, same)
  paxa         Paxa STT Lite on the whole clip                     (--paxa, needs PAXA_API_KEY)
  grok_batch   Grok STT REST on the whole clip                     (--grok-batch, needs XAI_API_KEY)
  poopey       Paxa PoopeyASR locally, int8 on CPU                 (--poopey, needs `pip install paxa-poopeyasr`
                                                                    and the Hugging Face terms accepted + `hf auth login`)
Everything except the live columns re-runs on the saved WAVs, so all engines hear the exact same audio.

Metric: character error rate (CER) after removing spaces and punctuation and lowercasing.
Thai has no spaces between words, so CER (not WER) is the standard. Lower is better.
Numbers: PoopeyASR spells numbers as words while the references use digits, so it is
penalised on the 2 sentences with digits. The "no digits" column removes that bias.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
import sys
import tempfile
import unicodedata
import zipfile
from pathlib import Path

GROK_URL = "https://api.x.ai/v1/stt"
PAXA_URL = "https://api.paxalabs.com/v1/stt"


# ---------------------------------------------------------------- metric
def normalize(text: str) -> str:
    """NFC, lowercase, drop whitespace / punctuation / symbols. Thai vowels and tone marks (Mn) stay."""
    text = unicodedata.normalize("NFC", text).lower()
    return "".join(ch for ch in text if unicodedata.category(ch)[0] not in "PZSC")


def edit_distance(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def cer_parts(ref: str, hyp: str) -> tuple[int, int]:
    r, h = normalize(ref), normalize(hyp)
    return edit_distance(r, h), len(r)


# ---------------------------------------------------------------- engines
def grok_batch(wav: bytes, lang: str) -> str:
    import httpx
    r = httpx.post(
        GROK_URL,
        headers={"Authorization": f"Bearer {os.environ['XAI_API_KEY']}"},
        data={"model": "grok-voice-transcribe-2.0", "language": lang},
        files={"file": ("clip.wav", wav, "audio/wav")},
        timeout=60,
    )
    r.raise_for_status()
    return str(r.json().get("text", "")).strip()


def paxa_batch(wav: bytes, lang: str, vocab: list[str]) -> str:
    import httpx
    data: dict = {"model": "paxa-stt-lite-v1-preview", "language": lang}
    if vocab:
        data["vocabulary"] = vocab[:50]
    r = httpx.post(
        PAXA_URL,
        headers={"Authorization": f"Bearer {os.environ['PAXA_API_KEY']}"},
        data=data,
        files={"audio": ("clip.wav", wav, "audio/wav")},
        timeout=120,
    )
    body = r.json()
    if r.status_code != 200 or "title" in body:
        raise RuntimeError(f"Paxa: {body.get('title', r.status_code)}")
    return str(body.get("text", "")).strip()


def mai_batch(wav: bytes, lang: str, vocab: list[str], model: str) -> str:
    import httpx
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from relay.azure_mai import definition, endpoint_url

    r = httpx.post(
        endpoint_url(os.environ["AZURE_SPEECH_ENDPOINT"]),
        headers={"Ocp-Apim-Subscription-Key": os.environ["AZURE_SPEECH_KEY"]},
        files={"audio": ("clip.wav", wav, "audio/wav"),
               "definition": (None, json.dumps(definition(model, lang, vocab)), "application/json")},
        timeout=120,
    )
    body = r.json()
    if r.status_code != 200:
        raise RuntimeError(f"Azure {r.status_code}: {body.get('error', body)}")
    return " ".join(p.get("text", "") for p in body.get("combinedPhrases") or []).strip()


class Poopey:
    def __init__(self, vocab: list[str]):
        import poopeyasr  # pip install paxa-poopeyasr

        self.model = poopeyasr.load(weights="int8")
        self.vocab = vocab

    def __call__(self, wav: bytes) -> str:
        with tempfile.NamedTemporaryFile(suffix=".wav") as f:
            f.write(wav)
            f.flush()
            result = self.model.transcribe(f.name, boost=self.vocab) if self.vocab else self.model.transcribe(f.name)
        return str(result.get("text", "")).strip()


# ---------------------------------------------------------------- main
def load_clips(path: Path) -> list[dict]:
    with zipfile.ZipFile(path) as z:
        rows = [json.loads(line) for line in z.read("transcripts.jsonl").decode().splitlines() if line.strip()]
        for row in rows:
            row["wav"] = z.read(row["file"])
    return rows


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("recordings", type=Path, help="recordings.zip from GET /debug/recordings.zip")
    ap.add_argument("sentences", type=Path, help="reference sentences, one per line, in reading order")
    ap.add_argument("--skip", default="", help="comma-separated clip numbers (1-based) to drop, e.g. botched takes")
    ap.add_argument("--grok-batch", action="store_true")
    ap.add_argument("--mai", action="store_true", help="MAI-Transcribe-2.5")
    ap.add_argument("--mai2", action="store_true", help="MAI-Transcribe-2")
    ap.add_argument("--paxa", "--paxa-rerun", dest="paxa", action="store_true")
    ap.add_argument("--poopey", action="store_true")
    ap.add_argument("--vocab", default=os.environ.get("STT_KEYTERMS", ""), help="comma-separated boost words")
    ap.add_argument("--lang", default="th")
    ap.add_argument("--out", type=Path, default=Path("stt_scores.csv"))
    args = ap.parse_args(argv)

    refs = [line.strip() for line in args.sentences.read_text(encoding="utf-8").splitlines() if line.strip()]
    skip = {int(x) for x in args.skip.split(",") if x.strip()}
    clips = [c for i, c in enumerate(load_clips(args.recordings), 1) if i not in skip]
    if len(clips) != len(refs):
        print(f"warning: {len(clips)} clips vs {len(refs)} sentences; scoring the first {min(len(clips), len(refs))}",
              file=sys.stderr)
    pairs = list(zip(refs, clips))
    vocab = [t.strip() for t in args.vocab.split(",") if t.strip()]

    engines: dict[str, object] = {"grok_stream": lambda c: c.get("grok_stream", "")}
    # The relay's own final pass, as recorded live (older zips only have a "paxa" field).
    live = {c.get("final_engine") or ("paxa" if c.get("paxa") else "") for _, c in pairs} - {"", "grok"}
    for name in sorted(live):
        engines[f"{name}_live"] = (lambda n: lambda c: c.get("final") or c.get(n, "") if (c.get("final_engine") or "paxa") == n else "")(name)
    if args.mai:
        engines["mai2.5"] = lambda c: mai_batch(c["wav"], args.lang, vocab, "MAI-Transcribe-2.5")
    if args.mai2:
        engines["mai2"] = lambda c: mai_batch(c["wav"], args.lang, vocab, "MAI-Transcribe-2")
    if args.paxa:
        engines["paxa"] = lambda c: paxa_batch(c["wav"], args.lang, vocab)
    if args.grok_batch:
        engines["grok_batch"] = lambda c: grok_batch(c["wav"], args.lang)
    if args.poopey:
        poopey = Poopey(vocab)
        engines["poopey"] = lambda c: poopey(c["wav"])

    rows: list[dict] = []
    totals = {name: {"err": 0, "len": 0, "err_nd": 0, "len_nd": 0, "n": 0, "fail": 0} for name in engines}
    for idx, (ref, clip) in enumerate(pairs, 1):
        has_digit = any(ch.isdigit() for ch in ref)
        for name, run in engines.items():
            try:
                hyp = run(clip)  # type: ignore[operator]
            except Exception as exc:  # noqa: BLE001 - one engine failing should not stop the run
                hyp, totals[name]["fail"] = f"<error: {exc}>", totals[name]["fail"] + 1
            if not hyp and name.endswith("_live"):
                continue  # that final pass was off (or failed) for this clip
            err, n = cer_parts(ref, "" if hyp.startswith("<error") else hyp)
            t = totals[name]
            t["err"] += err
            t["len"] += n
            t["n"] += 1
            if not has_digit:
                t["err_nd"] += err
                t["len_nd"] += n
            rows.append({"clip": idx, "engine": name, "reference": ref, "hypothesis": hyp,
                         "cer": round(100 * err / max(n, 1), 1), "seconds": clip.get("seconds", "")})

    with args.out.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]) if rows else ["clip"])
        w.writeheader()
        w.writerows(rows)

    print(f"\n{len(pairs)} sentences, CER % (lower is better)\n")
    print(f"{'engine':<12} {'clips':>5} {'CER':>7} {'no digits':>10} {'failed':>7}")
    ranked = sorted(totals.items(), key=lambda kv: kv[1]["err"] / max(kv[1]["len"], 1) if kv[1]["n"] else 1e9)
    for name, t in ranked:
        if not t["n"]:
            print(f"{name:<12} {0:>5} {'-':>7} {'-':>10} {t['fail']:>7}")
            continue
        cer = 100 * t["err"] / max(t["len"], 1)
        cer_nd = 100 * t["err_nd"] / max(t["len_nd"], 1)
        print(f"{name:<12} {t['n']:>5} {cer:>7.1f} {cer_nd:>10.1f} {t['fail']:>7}")
    print(f"\nPer-sentence detail: {args.out}")
    for name in totals:
        worst = sorted((r for r in rows if r["engine"] == name), key=lambda r: -r["cer"])[:3]
        if worst:
            print(f"\nworst for {name}:")
            for r in worst:
                print(f"  {r['cer']:>5.1f}%  ref: {r['reference']}\n          got: {r['hypothesis']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
