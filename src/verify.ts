import type { Llm } from './llm';
import type { Segment } from './types';
import { parseStamp, stamp } from './types';

const STAMP_RE = /\[(\d{1,2}:\d{2}:\d{2})\]/g;
const words = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g) ?? [];

export interface Finding {
  kind: 'timestamp' | 'order' | 'quote' | 'claim';
  at?: string;
  text: string;
}

/** Transcript text within `radius` seconds of `t`. */
export function around(segments: Segment[], t: number, radius: number): string {
  return segments
    .filter((s) => s.end >= t - radius && s.start <= t + radius)
    .map((s) => `[${stamp(s.start)}] ${s.text}`)
    .join('\n');
}

/** Stamps outside the episode, and stamps that go backwards inside a section that must be in order. */
export function checkTimestamps(markdown: string, durationSec: number, orderedHeading = /questions and answers/i): Finding[] {
  const out: Finding[] = [];
  for (const m of markdown.matchAll(STAMP_RE)) {
    if (parseStamp(m[1]) > durationSec + 5) out.push({ kind: 'timestamp', at: m[1], text: `Timestamp ${m[1]} is past the end of the episode (${stamp(durationSec)}).` });
  }
  const sections = markdown.split(/^(?=##\s)/m);
  for (const sec of sections) {
    const title = sec.split('\n', 1)[0];
    if (!orderedHeading.test(title)) continue;
    // Order is judged by the first timestamp of each line (the question); an answer may cite later moments.
    let prev = -1;
    for (const ln of sec.split('\n')) {
      const m = /\[(\d{1,2}:\d{2}:\d{2})\]/.exec(ln);
      if (!m) continue;
      const t = parseStamp(m[1]);
      if (t < prev) out.push({ kind: 'order', at: m[1], text: `In "${title.replace(/^#+\s*/, '')}", ${m[1]} comes after a later timestamp.` });
      prev = Math.max(prev, t);
    }
  }
  return out;
}

/** Quotes (`"original" (translation) [HH:MM:SS]`): under 15 words and present near the cited timestamp. */
export function checkQuotes(markdown: string, segments: Segment[]): Finding[] {
  const out: Finding[] = [];
  for (const ln of markdown.split('\n')) {
    const q = /["“„]([^"”]{3,200})["”]/.exec(ln);
    const st = /\[(\d{1,2}:\d{2}:\d{2})\]/.exec(ln);
    if (!q || !st) continue;
    const qw = words(q[1]);
    if (qw.length < 3) continue;
    if (qw.length >= 15) out.push({ kind: 'quote', at: st[1], text: `Quote has ${qw.length} words (limit is under 15): "${q[1]}"` });
    const near = new Set(words(around(segments, parseStamp(st[1]), 120)));
    const hit = qw.filter((w) => near.has(w)).length / qw.length;
    if (hit < 0.8) out.push({ kind: 'quote', at: st[1], text: `Quote not found near ${st[1]} (${Math.round(hit * 100)}% of its words): "${q[1]}"` });
  }
  return out;
}

/** Asks Claude to check each timestamped line of the summary against the transcript around its timestamp. */
export async function checkClaims(markdown: string, segments: Segment[], llm: Llm): Promise<Finding[]> {
  const claims: { id: number; stamp: string; text: string; context: string }[] = [];
  for (const ln of markdown.split('\n')) {
    const st = [...ln.matchAll(STAMP_RE)].map((m) => m[1]);
    if (!st.length || ln.trim().length < 20) continue;
    const ctx = [...new Set(st)].map((s) => `--- around ${s}\n${around(segments, parseStamp(s), 75)}`).join('\n');
    claims.push({ id: claims.length, stamp: st[0], text: ln.trim(), context: ctx });
  }
  const out: Finding[] = [];
  for (let i = 0; i < claims.length; i += 12) {
    const batch = claims.slice(i, i + 12);
    const reply = await llm.complete({
      system:
        'You fact-check a summary of a Dutch podcast against its transcript. For each numbered claim, decide if the transcript text around its timestamp supports it (the claim is in English, the transcript in Dutch). ' +
        'Reply with a JSON array only: [{"id":0,"verdict":"supported"|"partly"|"unsupported","note":"short reason, only when not supported"}]. Be strict about numbers, names and who said what.',
      user: batch.map((c) => `Claim ${c.id}: ${c.text}\nTranscript:\n${c.context}`).join('\n\n=====\n\n'),
      maxTokens: 3000,
    });
    let verdicts: { id: number; verdict: string; note?: string }[] = [];
    try {
      verdicts = JSON.parse(/\[[\s\S]*\]/.exec(reply)?.[0] ?? 'not json');
    } catch {
      out.push({ kind: 'claim', text: `The claim check returned unreadable output for claims ${batch[0].id}–${batch[batch.length - 1].id}; those were not verified.` });
    }
    for (const v of verdicts) {
      const c = claims[v.id];
      if (c && v.verdict !== 'supported') out.push({ kind: 'claim', at: c.stamp, text: `${v.verdict}: ${c.text}${v.note ? ` — ${v.note}` : ''}` });
    }
  }
  return out;
}

/** Passages the engine itself was unsure about, merged when adjacent. */
export function unclearPassages(segments: Segment[]): { from: string; to: string; text: string; reason: string }[] {
  const bad = segments.filter((s) => (s.avg_logprob ?? 0) < -1.0 || (s.compression_ratio ?? 0) > 2.4 || (s.no_speech_prob ?? 0) > 0.6);
  const out: { from: string; to: string; text: string; reason: string }[] = [];
  let prevEnd = -99;
  for (const s of bad) {
    const reason = (s.avg_logprob ?? 0) < -1.0 ? 'low confidence' : (s.compression_ratio ?? 0) > 2.4 ? 'repetitive text' : 'may not be speech';
    const last = out[out.length - 1];
    if (last && s.start - prevEnd < 10) {
      last.to = stamp(s.end);
      last.text += ' ' + s.text;
    } else out.push({ from: stamp(s.start), to: stamp(s.end), text: s.text, reason });
    prevEnd = s.end;
  }
  return out;
}
