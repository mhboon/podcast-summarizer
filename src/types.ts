export interface Word {
  start: number;
  end: number;
  text: string;
  /** Diarization label, e.g. "spk_3". Absent when the engine gave no speakers. */
  speaker?: string;
  /** 0..1, from engines that report it (Amazon Transcribe). */
  confidence?: number;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
  /** Diarization label, e.g. "spk_3". */
  speaker?: string;
  /** Mean word confidence, 0..1 (Amazon Transcribe). */
  confidence?: number;
  avg_logprob?: number;
  no_speech_prob?: number;
  compression_ratio?: number;
}

export interface Transcript {
  language: string;
  duration: number;
  model: string;
  segments: Segment[];
  /** Word-level timings; what audio clips are cut from. */
  words?: Word[];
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

/**
 * One line per segment: `[HH:MM:SS] text`, or `[HH:MM:SS] Name: text` when the segment has a speaker.
 * `names` maps a diarization label to a real name; unmapped labels are shown as they are.
 */
export function formatTranscript(segments: Segment[], names: Record<string, string> = {}): string {
  return segments.map((s) => `[${stamp(s.start)}] ${s.speaker ? `${names[s.speaker] ?? s.speaker}: ` : ''}${s.text}`).join('\n') + '\n';
}
