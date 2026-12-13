import { UserError } from '../errors';
import type { Segment, Transcript, Word } from '../types';

/** The parts of an Amazon Transcribe batch result this code reads. Everything else (job name, account ID, …) is ignored on purpose. */
interface TranscribeItem {
  type: 'pronunciation' | 'punctuation';
  start_time?: string;
  end_time?: string;
  alternatives: { content: string; confidence: string }[];
}
interface TranscribeResult {
  results: {
    items: TranscribeItem[];
    speaker_labels?: { segments: { items: { start_time: string; speaker_label: string }[] }[] };
  };
}

export interface ParseOptions {
  language: string;
  /** Start a new segment when the pause between two words is at least this long (seconds). Default 1.5. */
  maxPause?: number;
  /** Segments longer than this are split at the next small pause (seconds). Default 40. */
  maxSegmentSeconds?: number;
}

const SMALL_PAUSE = 0.25;

/**
 * Turns an Amazon Transcribe result into a transcript with speaker labels, word timings and per-segment
 * confidence. Segments follow speaker turns and are kept short enough to cite and to read in slices.
 * Nothing but words, times, speakers and confidence is copied from the input.
 */
export function parseTranscribeResult(raw: unknown, opts: ParseOptions): Transcript {
  const data = raw as TranscribeResult;
  const items = data?.results?.items;
  if (!Array.isArray(items)) throw new UserError('That is not an Amazon Transcribe result (no results.items).');

  const speakerAt = new Map<string, string>();
  for (const seg of data.results.speaker_labels?.segments ?? []) {
    for (const it of seg.items) speakerAt.set(it.start_time, it.speaker_label);
  }

  const words: Word[] = [];
  for (const it of items) {
    const alt = it.alternatives?.[0];
    if (!alt) continue;
    if (it.type === 'punctuation') {
      // Punctuation has no time; it belongs to the word before it.
      if (words.length) words[words.length - 1].text += alt.content;
      continue;
    }
    if (it.start_time === undefined || it.end_time === undefined) continue;
    const w: Word = { start: Number(it.start_time), end: Number(it.end_time), text: alt.content, confidence: Number(alt.confidence) };
    const spk = speakerAt.get(it.start_time);
    if (spk) w.speaker = spk;
    words.push(w);
  }

  const maxPause = opts.maxPause ?? 1.5;
  const maxLen = opts.maxSegmentSeconds ?? 40;
  const segments: Segment[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    const conf = cur.reduce((a, w) => a + (w.confidence ?? 0), 0) / cur.length;
    const seg: Segment = { start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map((w) => w.text).join(' '), confidence: Math.round(conf * 1000) / 1000 };
    if (cur[0].speaker) seg.speaker = cur[0].speaker;
    segments.push(seg);
    cur = [];
  };
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev) {
      const gap = w.start - prev.end;
      const len = prev.end - cur[0].start;
      if (w.speaker !== prev.speaker || gap >= maxPause || (len >= maxLen && gap >= SMALL_PAUSE) || len >= 2 * maxLen) flush();
    }
    cur.push(w);
  }
  flush();

  return {
    language: opts.language,
    duration: words.length ? words[words.length - 1].end : 0,
    model: 'amazon-transcribe',
    segments,
    words,
  };
}

/** Distinct speaker labels with their total speaking time in seconds, longest first. */
export function speakerTotals(words: Word[]): { speaker: string; seconds: number }[] {
  const t = new Map<string, number>();
  for (const w of words) if (w.speaker) t.set(w.speaker, (t.get(w.speaker) ?? 0) + (w.end - w.start));
  return [...t].map(([speaker, seconds]) => ({ speaker, seconds })).sort((a, b) => b.seconds - a.seconds);
}
