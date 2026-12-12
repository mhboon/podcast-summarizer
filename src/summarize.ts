import type { Llm } from './llm';
import type { Segment } from './types';
import { stamp } from './types';

export interface EpisodeInfo {
  title?: string;
  show?: string;
  published?: string | null;
  durationSec?: number | null;
  description?: string;
}

export interface SummaryOptions {
  /** Free-text focus from the user; overrides the default shape. */
  prompt?: string;
  /** Add a "Key questions and answers" section: the main questions asked in the episode and the answers given. */
  qa?: boolean;
  /** Name of a guest: adds a "Questions and answers with <guest>" section when no prompt is given. */
  qaGuest?: string;
  /** Characters of transcript per map window. */
  windowChars?: number;
  onProgress?: (msg: string) => void;
}

const line = (s: Segment) => `[${stamp(s.start)}] ${s.text}`;

/** Splits the transcript into windows of about `maxChars`, on segment boundaries. */
export function windows(segments: Segment[], maxChars: number): Segment[][] {
  const out: Segment[][] = [];
  let cur: Segment[] = [];
  let size = 0;
  for (const s of segments) {
    const n = line(s).length + 1;
    if (size + n > maxChars && cur.length) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(s);
    size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

const MAP_SYSTEM = `You read one section of a timestamped podcast transcript (the audio may be Dutch) and write working notes in English for a later summary.
Rules:
- Every note starts with the [HH:MM:SS] timestamp of the transcript line it comes from. Use the timestamps exactly as given; never invent one.
- Follow the focus you are given. Skip banter, ads and chit-chat unless the focus asks for them.
- When a host asks a question and someone answers, record: the timestamp of the question, the question (English), who asked and who answered if clear, the timestamp where the answer starts, and the answer in full substance. Keep them in the order they occur.
- For anything notable also copy a short verbatim quote in the ORIGINAL language, under 15 words, in "double quotes", with an English translation after it.
- Keep Dutch terms and names where they matter. Use the spelling of names as in the transcript.
- If a passage looks garbled or you are not sure what was said, write [unclear] with its timestamp and the garbled text instead of guessing.
- Do not add anything that is not in the transcript.`;

const REDUCE_SYSTEM = `You combine working notes from consecutive sections of one podcast episode into the final English summary.
Rules:
- Write in English. Keep Dutch terms and names where they matter.
- Keep every [HH:MM:SS] timestamp from the notes next to the point it supports, in chronological order. Never invent a timestamp or a fact; use only the notes.
- Quotes: copy them from the notes as "original-language quote" (English translation) [HH:MM:SS]; each original quote must be under 15 words.
- Where the notes mark [unclear], say so in the summary instead of filling the gap.
- Follow the requested shape exactly. Output Markdown only, no preface.`;

export const DEFAULT_SHAPE = `Shape: a "## Key points" list, a "## Notable quotes" list (each under 15 words) and a "## Timeline" list of timestamped topics.`;

export function shapeFor(opts: SummaryOptions): string {
  if (opts.prompt?.trim()) {
    return `The user's request (follow it, it overrides the default shape):\n${opts.prompt.trim()}`;
  }
  const qaAll = opts.qa && !opts.qaGuest ? ` Then add a "## Key questions and answers" section: the main questions asked in the episode and the answer given to each, in order, with timestamps.` : '';
  const qa = opts.qaGuest ? ` Then add a "## Questions and answers with ${opts.qaGuest}" section: each question put to them and their answer, in order, with timestamps.` : '';
  return `${DEFAULT_SHAPE}${qa}${qaAll}`;
}

function header(info: EpisodeInfo): string {
  return [
    info.show && `Show: ${info.show}`,
    info.title && `Episode: ${info.title}`,
    info.published && `Published: ${info.published}`,
    info.durationSec && `Duration: ${stamp(info.durationSec)}`,
    info.description && `Feed description: ${info.description.slice(0, 800)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Map-reduce summary. Returns Markdown. */
export async function summarize(segments: Segment[], info: EpisodeInfo, llm: Llm, opts: SummaryOptions = {}): Promise<{ markdown: string; notes: string[] }> {
  const wins = windows(segments, opts.windowChars ?? 24_000);
  const shape = shapeFor(opts);
  const notes: string[] = [];
  for (let i = 0; i < wins.length; i++) {
    opts.onProgress?.(`summarizing section ${i + 1}/${wins.length}`);
    const w = wins[i];
    notes.push(
      await llm.complete({
        system: MAP_SYSTEM,
        user: `${header(info)}\n\nFocus:\n${shape}\n\nSection ${i + 1} of ${wins.length} (${stamp(w[0].start)}–${stamp(w[w.length - 1].end)}):\n\n${w.map(line).join('\n')}`,
        maxTokens: 6000,
      }),
    );
  }
  opts.onProgress?.('combining notes');
  const markdown = await llm.complete({
    system: REDUCE_SYSTEM,
    user: `${header(info)}\n\n${shape}\n\nNotes from ${wins.length} consecutive sections:\n\n${notes.map((n, i) => `### Section ${i + 1}\n${n}`).join('\n\n')}`,
    maxTokens: 8000,
  });
  return { markdown, notes };
}
