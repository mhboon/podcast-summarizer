#!/usr/bin/env python3
"""faster-whisper transcription worker.

Reads an audio file, writes JSON {language, duration, model, segments[], timings}.

The audio is split at silences into ~10 minute chunks that are transcribed one by one
(VAD on, timestamps offset back to the whole episode). Finished chunks are kept in
`<out>.chunks/` so an interrupted run resumes, and the same split is what lets the AWS
version fan out. Progress goes to stderr as `PROGRESS <0..1>` lines.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

CHUNK_TARGET = 600.0  # seconds
SNAP_WINDOW = 60.0  # look for a silence within +-60 s of the target boundary


def probe_duration(path: str) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
        capture_output=True, text=True, check=True,
    ).stdout
    return float(out.strip())


def silences(path: str):
    """(start, end) of silences >= 0.4 s."""
    r = subprocess.run(
        ["ffmpeg", "-nostats", "-i", path, "-af", "silencedetect=noise=-35dB:d=0.4", "-f", "null", "-"],
        capture_output=True, text=True,
    )
    starts = [float(m) for m in re.findall(r"silence_start: ([\d.]+)", r.stderr)]
    ends = [float(m) for m in re.findall(r"silence_end: ([\d.]+)", r.stderr)]
    return list(zip(starts, ends))


def boundaries(duration: float, sil) -> list:
    cuts = [0.0]
    t = CHUNK_TARGET
    while t < duration - 120:
        near = [(abs((s + e) / 2 - t), (s + e) / 2) for s, e in sil if abs((s + e) / 2 - t) <= SNAP_WINDOW]
        cut = min(near)[1] if near else t
        cuts.append(round(cut, 2))
        t = cut + CHUNK_TARGET
    cuts.append(duration)
    return cuts


def words(text: str) -> list:
    import unicodedata

    t = unicodedata.normalize("NFD", text.lower())
    t = "".join(c for c in t if not unicodedata.combining(c))
    return re.findall(r"[a-z0-9]+", t)


def close(a: str, b: str) -> bool:
    """Equal, or one edit apart for words of 4+ letters (Whisper writes "Jury" for "Jiry")."""
    if a == b:
        return True
    if min(len(a), len(b)) < 4 or abs(len(a) - len(b)) > 1:
        return False
    if len(a) == len(b):
        return sum(x != y for x, y in zip(a, b)) <= 1
    short, long_ = (a, b) if len(a) < len(b) else (b, a)
    return any(long_[:i] + long_[i + 1 :] == short for i in range(len(long_)))


def is_echo(text: str, vocab: set) -> bool:
    """Whisper sometimes repeats its initial prompt over silence/music (and then skips real speech)."""
    w = words(text)
    return len(w) >= 3 and sum(1 for x in w if any(close(x, v) for v in vocab)) / len(w) >= 0.9


def repair_echoes(model, audio: str, segments: list, prompt: str, language, work: str) -> tuple:
    """Re-transcribes the time span of every echo segment WITHOUT the prompt. Returns (segments, repaired_count)."""
    vocab = set(words(prompt or ""))
    if not vocab:
        return segments, 0
    out, n = [], 0
    for seg in segments:
        if not is_echo(seg["text"], vocab):
            out.append(seg)
            continue
        a, b = max(0.0, seg["start"] - 1.5), seg["end"] + 1.5
        wav = os.path.join(work, "repair.wav")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-ss", str(a), "-to", str(b), "-i", audio, "-ac", "1", "-ar", "16000", wav], check=True)
        segs, _ = model.transcribe(wav, language=language, vad_filter=True, condition_on_previous_text=False)
        os.remove(wav)
        n += 1
        for s in segs:
            if s.start + a < seg["start"] - 1.5 or s.end + a > seg["end"] + 1.5:
                continue
            out.append(
                {
                    "start": round(a + s.start, 2),
                    "end": round(a + s.end, 2),
                    "text": s.text.strip(),
                    "avg_logprob": round(s.avg_logprob, 3),
                    "no_speech_prob": round(s.no_speech_prob, 3),
                    "compression_ratio": round(s.compression_ratio, 2),
                    "repaired": True,
                }
            )
    out.sort(key=lambda x: x["start"])
    return out, n


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("audio")
    p.add_argument("--out", required=True)
    p.add_argument("--model", default="small")
    p.add_argument("--device", default="cpu")
    p.add_argument("--compute-type", default="int8")
    p.add_argument("--language", default=None, help="e.g. nl; omit for auto-detect")
    p.add_argument("--initial-prompt-file", default=None, help="text file: names/vocabulary")
    p.add_argument("--threads", type=int, default=0)
    p.add_argument("--repair-existing", default=None, help="only repair echo segments in this finished transcript JSON (rewrites --out)")
    a = p.parse_args()

    from faster_whisper import WhisperModel

    prompt = None
    if a.initial_prompt_file:
        with open(a.initial_prompt_file, encoding="utf-8") as f:
            prompt = f.read().strip() or None

    t0 = time.time()
    model = WhisperModel(a.model, device=a.device, compute_type=a.compute_type, cpu_threads=a.threads)
    t_load = time.time() - t0

    if a.repair_existing:
        with open(a.repair_existing, encoding="utf-8") as f:
            doc = json.load(f)
        work = a.out + ".chunks"
        os.makedirs(work, exist_ok=True)
        t2 = time.time()
        doc["segments"], n = repair_echoes(model, a.audio, doc["segments"], prompt, doc.get("language"), work)
        doc["repaired_echoes"] = n
        doc.setdefault("timings", {})["repair_s"] = round(time.time() - t2, 1)
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False)
        print(f"repaired {n} echo segments", file=sys.stderr)
        return 0

    duration = probe_duration(a.audio)
    cuts = boundaries(duration, silences(a.audio))
    work = a.out + ".chunks"
    os.makedirs(work, exist_ok=True)

    t1 = time.time()
    segments_out = []
    language = a.language
    lang_prob = 1.0 if a.language else 0.0
    for i in range(len(cuts) - 1):
        start, end = cuts[i], cuts[i + 1]
        cache = os.path.join(work, f"{i:03d}_{int(start)}_{int(end)}.json")
        if os.path.exists(cache):
            with open(cache, encoding="utf-8") as f:
                part = json.load(f)
        else:
            wav = os.path.join(work, f"{i:03d}.wav")
            subprocess.run(
                ["ffmpeg", "-loglevel", "error", "-y", "-ss", str(start), "-to", str(end), "-i", a.audio, "-ac", "1", "-ar", "16000", wav],
                check=True,
            )
            segs, info = model.transcribe(
                wav,
                language=language,
                vad_filter=True,
                initial_prompt=prompt,
                # initial_prompt only conditions the first 30 s window; hotwords is applied to every window.
                hotwords=prompt,
                condition_on_previous_text=False,
            )
            part = {
                "language": info.language,
                "language_probability": info.language_probability,
                "segments": [
                    {
                        "start": round(start + s.start, 2),
                        "end": round(start + s.end, 2),
                        "text": s.text.strip(),
                        "avg_logprob": round(s.avg_logprob, 3),
                        "no_speech_prob": round(s.no_speech_prob, 3),
                        "compression_ratio": round(s.compression_ratio, 2),
                    }
                    for s in segs
                ],
            }
            with open(cache, "w", encoding="utf-8") as f:
                json.dump(part, f, ensure_ascii=False)
            os.remove(wav)
        language = language or part["language"]
        if not lang_prob:
            lang_prob = part["language_probability"]
        segments_out.extend(part["segments"])
        print(f"PROGRESS {end / duration:.4f}", file=sys.stderr, flush=True)
    segments_out, n_repaired = repair_echoes(model, a.audio, segments_out, prompt, language, work)
    t_done = time.time() - t1

    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(
            {
                "language": language,
                "language_probability": round(float(lang_prob), 3),
                "duration": duration,
                "model": a.model,
                "compute_type": a.compute_type,
                "device": a.device,
                "chunk_boundaries": cuts,
                "repaired_echoes": n_repaired,
                "segments": segments_out,
                "timings": {"model_load_s": round(t_load, 1), "transcribe_s": round(t_done, 1)},
            },
            f,
            ensure_ascii=False,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
