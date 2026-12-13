import type { Llm } from './llm';
import type { EpisodeInfo } from './summarize';
import { windows } from './summarize';
import type { Segment } from './types';
import { stamp } from './types';

const ASK_SYSTEM = `You answer a question about one podcast episode, using only the transcript excerpts you are given (the audio may be Dutch; answer in English).
Rules:
- Cite the [HH:MM:SS] timestamp of every statement you rely on. Never invent a timestamp.
- Say who said it when the transcript makes that clear. Keep Dutch terms and names where they matter.
- If the excerpts do not contain the answer, say "Not discussed in the parts of the episode I could check" and do not guess.
- If the relevant passage looks garbled, say the transcription is unclear there and quote what it says.`;

/** Transcripts up to this size go to the model whole (about 40k tokens, a 2 hour episode). */
export const WHOLE_TRANSCRIPT_CHARS = 160_000;

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const terms = (s: string) => [...new Set(norm(s).match(/[a-z0-9]{4,}/g) ?? [])];

/** Picks the windows that best match the search terms; neighbours keep the context around a hit. */
export function topWindows(segments: Segment[], searchTerms: string[], maxChars: number): Segment[][] {
  const wins = windows(segments, 3_000);
  const t = searchTerms.flatMap(terms);
  const scored = wins
    .map((w, i) => {
      const text = norm(w.map((s) => s.text).join(' '));
      return { i, score: t.reduce((n, term) => n + (text.includes(term) ? 1 : 0), 0) };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i);
  const chosen: number[] = [];
  let size = 0;
  for (const s of scored) {
    if (s.score === 0 && chosen.length) break;
    const n = wins[s.i].reduce((a, x) => a + x.text.length + 12, 0);
    if (size + n > maxChars) break;
    chosen.push(s.i);
    size += n;
  }
  return chosen.sort((a, b) => a - b).map((i) => wins[i]);
}

/** Answers a follow-up question about an episode that was already transcribed. */
export async function askAboutEpisode(
  segments: Segment[],
  question: string,
  info: EpisodeInfo,
  llm: Llm,
  opts: { summary?: string; maxChars?: number } = {},
): Promise<string> {
  const total = segments.reduce((a, s) => a + s.text.length + 12, 0);
  const max = opts.maxChars ?? WHOLE_TRANSCRIPT_CHARS;
  let excerpts: Segment[][];
  if (total <= max) {
    excerpts = [segments];
  } else {
    // The question may be English and the transcript Dutch, so let the model choose search terms in the transcript's language.
    const kw = await llm.complete({
      system: 'Give 8-15 single search keywords, in the language of the podcast and in English, one line, comma-separated, for finding the answer to the question in a transcript. Output the keywords only.',
      user: `Podcast: ${info.show ?? ''} - ${info.title ?? ''}\nQuestion: ${question}`,
      maxTokens: 200,
    });
    excerpts = topWindows(segments, [question, kw], max);
  }
  const body = excerpts.map((w) => w.map((s) => `[${stamp(s.start)}] ${s.text}`).join('\n')).join('\n[...]\n');
  return llm.complete({
    system: ASK_SYSTEM,
    user: `Show: ${info.show ?? ''}\nEpisode: ${info.title ?? ''}${opts.summary ? `\n\nSummary already given to the user:\n${opts.summary.slice(0, 6000)}` : ''}\n\nTranscript${total <= max ? '' : ' excerpts'}:\n${body}\n\nQuestion: ${question}`,
    maxTokens: 3000,
  });
}
