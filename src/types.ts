export interface Segment {
  start: number;
  end: number;
  text: string;
  avg_logprob?: number;
  no_speech_prob?: number;
  compression_ratio?: number;
}

export interface Transcript {
  language: string;
  duration: number;
  model: string;
  segments: Segment[];
  timings?: { model_load_s: number; transcribe_s: number };
}

export function stamp(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [h, m, s % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

export function parseStamp(s: string): number {
  return s.split(':').map(Number).reduce((a, n) => a * 60 + n, 0);
}

/** One line per segment: `[HH:MM:SS] text`. */
export function formatTranscript(segments: Segment[]): string {
  return segments.map((s) => `[${stamp(s.start)}] ${s.text}`).join('\n') + '\n';
}
