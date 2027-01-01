"""Voice matching for "Only my voice" (issue #23): lets through only speech that sounds like the wearer.

The phone keeps the voiceprint (a speaker embedding) and sends it with every recording; nothing about a
voice is stored here. Each half second is judged by the speech in it and CONTEXT_S on both sides, so audio
comes out about that much later. What does not match becomes silence of the same length.

Models: NeMo TitaNet small (speaker embedding) and Silero VAD, through sherpa-onnx. Fetch them with
`python tools/fetch_voice_models.py`. Without them the relay runs, but says it cannot match voices.
"""

from __future__ import annotations

import base64
import binascii
import functools
import os
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Protocol

import numpy as np

RATE = 16000
FRAME = 512  # samples per speech / no speech decision (Silero's size)
CHUNK = RATE // 2  # what is kept or silenced as one piece
# On 11 recordings from a G2 (2026-12-31), with this context, the other person alone scored up to 0.22
# and the wearer's shortest command 0.31.
CONTEXT_S = 0.75
DEFAULT_MIN = 0.27
MIN_SPEECH = int(0.3 * RATE)  # less speech than this around a chunk is too little to judge: silence
ENROLL_MIN_S = 5
ENROLL_SAME_VOICE = 0.45  # the two halves of a voice sample must be at least this alike

MODEL_DIR = Path(os.environ.get("VOICE_MODEL_DIR") or Path(__file__).resolve().parent.parent / "models")
EMBED_MODEL = "nemo_en_titanet_small.onnx"
VAD_MODEL = "silero_vad.onnx"


class VoiceError(ValueError):
    pass


class Engine(Protocol):
    def speech_detector(self) -> Callable[[np.ndarray], bool]: ...  # fed FRAME int16 samples at a time
    def embed(self, samples: np.ndarray) -> np.ndarray: ...  # int16 samples -> unit vector


def encode_print(v: np.ndarray) -> str:
    return base64.b64encode(np.asarray(v, dtype="<f4").tobytes()).decode()


def decode_print(raw: object) -> np.ndarray:
    try:
        v = np.frombuffer(base64.b64decode(raw, validate=True), dtype="<f4")  # type: ignore[arg-type]
    except (TypeError, ValueError, binascii.Error) as exc:
        raise VoiceError("unreadable voiceprint") from exc
    norm = float(np.linalg.norm(v)) if v.size else 0.0
    if not np.isfinite(norm) or norm == 0:
        raise VoiceError("unreadable voiceprint")
    return v / norm


def _speech_mask(detect: Callable[[np.ndarray], bool], samples: np.ndarray) -> np.ndarray:
    mask = np.zeros(len(samples), dtype=bool)
    for i in range(0, len(samples), FRAME):
        frame = samples[i:i + FRAME]
        mask[i:i + FRAME] = detect(np.pad(frame, (0, FRAME - len(frame))))
    return mask


def enroll(engine: Engine, pcm: bytes) -> np.ndarray:
    """A voice sample -> voiceprint. VoiceError "too_short" or "mixed" when it would not work well."""
    samples = np.frombuffer(pcm[:len(pcm) // 2 * 2], dtype="<i2")
    speech = samples[_speech_mask(engine.speech_detector(), samples)]
    if len(speech) < ENROLL_MIN_S * RATE:
        raise VoiceError("too_short")
    half = len(speech) // 2
    if float(engine.embed(speech[:half]) @ engine.embed(speech[half:])) < ENROLL_SAME_VOICE:
        raise VoiceError("mixed")
    return engine.embed(speech)


class VoiceFilter:
    """One recording. feed() and flush() return audio that is ready, in order; together the same length as the input."""

    def __init__(self, engine: Engine, voiceprint: np.ndarray, threshold: float) -> None:
        self._engine, self._print, self._threshold = engine, voiceprint, threshold
        self._detect = engine.speech_detector()
        self._samples = np.zeros(0, dtype="<i2")
        self._speech = np.zeros(0, dtype=bool)  # shorter than _samples by less than a frame, until flush()
        self._odd = b""  # half a sample left over between feeds
        self._done = 0  # samples already judged
        self.scores: list[float | None] = []  # one per half second; None = too little speech to judge
        self.kept_ms = 0
        self.dropped_ms = 0

    def feed(self, pcm: bytes) -> bytes:
        pcm = self._odd + pcm
        whole = len(pcm) // 2 * 2
        self._odd = pcm[whole:]
        self._samples = np.concatenate([self._samples, np.frombuffer(pcm[:whole], dtype="<i2")])
        self._detect_until((len(self._samples) - len(self._speech)) // FRAME * FRAME + len(self._speech))
        out = b""
        while self._done + CHUNK + int(CONTEXT_S * RATE) <= len(self._speech):
            out += self._judge()
        return out

    def flush(self) -> bytes:
        self._detect_until(len(self._samples))
        out = b""
        while self._done < len(self._samples):
            out += self._judge()
        return out + b"\x00" * len(self._odd)

    def report(self) -> dict:
        """For the phone log, to tune the threshold."""
        return {"type": "voice", "kept_ms": self.kept_ms, "dropped_ms": self.dropped_ms, "min": self._threshold,
                "scores": [None if s is None else round(s, 2) for s in self.scores]}

    def _detect_until(self, end: int) -> None:
        new = self._samples[len(self._speech):end]
        if len(new):
            self._speech = np.concatenate([self._speech, _speech_mask(self._detect, new)])

    def _judge(self) -> bytes:
        start, end = self._done, min(self._done + CHUNK, len(self._samples))
        around = slice(max(0, start - int(CONTEXT_S * RATE)), start + CHUNK + int(CONTEXT_S * RATE))
        speech = self._samples[around][self._speech[around]]
        score = float(self._engine.embed(speech) @ self._print) if len(speech) >= MIN_SPEECH else None
        self.scores.append(score)
        self._done = end
        ms = (end - start) * 1000 // RATE
        if score is not None and score >= self._threshold:
            self.kept_ms += ms
            return self._samples[start:end].tobytes()
        self.dropped_ms += ms
        return b"\x00\x00" * (end - start)


# ---- the real models

def available() -> bool:
    return (MODEL_DIR / EMBED_MODEL).is_file() and (MODEL_DIR / VAD_MODEL).is_file()


class SherpaEngine:
    def __init__(self) -> None:
        import sherpa_onnx  # here, so the relay starts fast and runs without it when nobody uses this

        self._so = sherpa_onnx
        self._embedder = sherpa_onnx.SpeakerEmbeddingExtractor(
            sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(MODEL_DIR / EMBED_MODEL), num_threads=1))
        self._lock = threading.Lock()

    def speech_detector(self) -> Callable[[np.ndarray], bool]:
        c = self._so.VadModelConfig()
        c.silero_vad.model = str(MODEL_DIR / VAD_MODEL)
        c.silero_vad.min_silence_duration = 0.1
        c.silero_vad.min_speech_duration = 0.1
        c.sample_rate = RATE
        vad = self._so.VoiceActivityDetector(c, buffer_size_in_seconds=30)

        def detect(frame: np.ndarray) -> bool:
            vad.accept_waveform(frame.astype(np.float32) / 32768)
            while not vad.empty():
                vad.pop()  # only the live yes/no is used, not its segments
            return vad.is_speech_detected()

        return detect

    def embed(self, samples: np.ndarray) -> np.ndarray:
        with self._lock:
            s = self._embedder.create_stream()
            s.accept_waveform(RATE, samples.astype(np.float32) / 32768)
            s.input_finished()
            v = np.array(self._embedder.compute(s), dtype=np.float32)
        return v / np.linalg.norm(v)


@functools.lru_cache(maxsize=1)
def load_engine() -> Engine:
    return SherpaEngine()
