"""The scoring script: Thai-aware normalisation and CER on a synthetic recordings.zip."""

import io
import json
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import score_stt  # noqa: E402


def test_normalize_keeps_thai_marks_and_drops_spaces_punctuation():
    assert score_stt.normalize("พรุ่งนี้ ฝนตก ไหม?") == "พรุ่งนี้ฝนตกไหม"
    assert score_stt.normalize("Even G2, OK!") == "eveng2ok"
    # tone mark difference is a real error, not normalised away
    assert score_stt.cer_parts("ไม้", "ไม")[0] == 1


def test_scores_a_recordings_zip(tmp_path, capsys):
    rows = [
        {"file": "001.wav", "grok_stream": "พรุ่งนี้เช้าฝนจะตกไหม", "paxa": "พรุ่งนี้เช้าฝนจะตกไหม", "seconds": 1.2},
        {"file": "002.wav", "grok_stream": "ซ้อมลองรันวันอาทิตย์", "paxa": "ซ้อม long run วันอาทิตย์", "seconds": 1.5},
    ]
    zpath = tmp_path / "recordings.zip"
    with zipfile.ZipFile(zpath, "w") as z:
        for r in rows:
            z.writestr(r["file"], b"RIFF")
        z.writestr("transcripts.jsonl", "\n".join(json.dumps(r, ensure_ascii=False) for r in rows))
    refs = tmp_path / "refs.txt"
    refs.write_text("พรุ่งนี้เช้าฝนจะตกไหม\nซ้อม long run วันอาทิตย์\n", encoding="utf-8")
    out = tmp_path / "scores.csv"
    assert score_stt.main([str(zpath), str(refs), "--out", str(out)]) == 0
    printed = capsys.readouterr().out
    lines = {l.split()[0]: l.split() for l in printed.splitlines() if l.startswith(("paxa", "grok_stream"))}
    assert lines["paxa_live"][2] == "0.0"       # perfect (old zip format: "paxa" field, no final_engine)
    assert float(lines["grok_stream"][2]) > 10  # transliterated English counts as errors
    assert out.read_text(encoding="utf-8").count("\n") == 5  # header + 2 clips x 2 engines


def test_new_zip_format_labels_live_engine(tmp_path, capsys):
    rows = [{"file": "001.wav", "grok_stream": "ราคา Bitcoin ตอนนี้เท่าไร", "final_engine": "mai",
             "final": "ราคา Bitcoin ตอนนี้เท่าไหร่", "mai": "ราคา Bitcoin ตอนนี้เท่าไหร่", "seconds": 1.0}]
    zpath = tmp_path / "r.zip"
    with zipfile.ZipFile(zpath, "w") as z:
        z.writestr("001.wav", b"RIFF")
        z.writestr("transcripts.jsonl", json.dumps(rows[0], ensure_ascii=False))
    refs = tmp_path / "refs.txt"
    refs.write_text("ราคา Bitcoin ตอนนี้เท่าไหร่\n", encoding="utf-8")
    assert score_stt.main([str(zpath), str(refs), "--out", str(tmp_path / "o.csv")]) == 0
    out = capsys.readouterr().out
    assert any(l.startswith("mai_live") and l.split()[2] == "0.0" for l in out.splitlines())
    assert any(l.startswith("grok_stream") and float(l.split()[2]) > 0 for l in out.splitlines())
