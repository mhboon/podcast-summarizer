#!/usr/bin/env python3
"""faster-whisper transcription worker.

Reads an audio file, writes JSON {language, duration, model, segments[], timings}.
Progress goes to stderr as `PROGRESS <0..1>` lines so the caller can report it.
"""
import argparse
import json
import sys
import time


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
    p.add_argument("--clip", type=float, default=0, help="only transcribe the first N seconds (testing)")
    a = p.parse_args()

    from faster_whisper import WhisperModel

    prompt = None
    if a.initial_prompt_file:
        with open(a.initial_prompt_file, encoding="utf-8") as f:
            prompt = f.read().strip() or None

    t0 = time.time()
    model = WhisperModel(a.model, device=a.device, compute_type=a.compute_type, cpu_threads=a.threads)
    t_load = time.time() - t0

    t1 = time.time()
    segments, info = model.transcribe(
        a.audio,
        language=a.language,
        vad_filter=True,
        initial_prompt=prompt,
        # initial_prompt only conditions the first 30 s window; hotwords is applied to every window.
        hotwords=prompt,
        word_timestamps=False,
        clip_timestamps="0" if not a.clip else f"0,{a.clip}",
    )
    out = []
    for s in segments:
        out.append(
            {
                "start": round(s.start, 2),
                "end": round(s.end, 2),
                "text": s.text.strip(),
                "avg_logprob": round(s.avg_logprob, 3),
                "no_speech_prob": round(s.no_speech_prob, 3),
                "compression_ratio": round(s.compression_ratio, 2),
            }
        )
        print(f"PROGRESS {min(1.0, s.end / info.duration):.4f}", file=sys.stderr, flush=True)
    t_done = time.time() - t1

    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(
            {
                "language": info.language,
                "language_probability": round(info.language_probability, 3),
                "duration": info.duration,
                "model": a.model,
                "compute_type": a.compute_type,
                "device": a.device,
                "segments": out,
                "timings": {"model_load_s": round(t_load, 1), "transcribe_s": round(t_done, 1)},
            },
            f,
            ensure_ascii=False,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
