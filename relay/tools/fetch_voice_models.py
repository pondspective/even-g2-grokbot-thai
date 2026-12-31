"""Download the two voice matching models into relay/models (or VOICE_MODEL_DIR), checked by SHA-256.

    python tools/fetch_voice_models.py
"""
import hashlib
import os
import sys
import urllib.request
from pathlib import Path

BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
MODELS = {
    "nemo_en_titanet_small.onnx": (f"{BASE}/speaker-recongition-models/nemo_en_titanet_small.onnx",  # sic
                                   "ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e"),
    "silero_vad.onnx": (f"{BASE}/asr-models/silero_vad.onnx",
                        "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"),
}

target = Path(os.environ.get("VOICE_MODEL_DIR") or Path(__file__).resolve().parent.parent / "models")
target.mkdir(parents=True, exist_ok=True)
for name, (url, want) in MODELS.items():
    path = target / name
    if not path.is_file():
        with urllib.request.urlopen(url, timeout=120) as r:
            data = r.read()
        if hashlib.sha256(data).hexdigest() != want:
            sys.exit(f"{name}: checksum does not match, not saved")
        path.write_bytes(data)
    elif hashlib.sha256(path.read_bytes()).hexdigest() != want:
        sys.exit(f"{path}: checksum does not match; delete it and run again")
    print(f"{name} ok")
