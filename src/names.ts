import type { Segment } from './types';
import { stamp } from './types';

export interface GlossaryEntry {
  canonical: string;
  /** Exact mishearings seen in transcripts (whole words/phrases, case-insensitive). */
  aliases?: string[];
  /** Single distinctive words (e.g. a surname) that are also fuzzy-matched at edit distance 1 (2 for 8+ letters). */
  fuzzy?: string[];
  role?: string;
}

export interface Glossary {
  entries: GlossaryEntry[];
}

export interface Correction {
  at: string;
  from: string;
  to: string;
  how: 'alias' | 'fuzzy';
}

export function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ij/g, 'y');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Words a fuzzy match must never touch (they are real words that look like a name). */
function maxDistance(word: string): number {
  return word.length >= 8 ? 2 : word.length >= 5 ? 1 : 0;
}

/**
 * Corrects misheard names. Deterministic and logged: nothing is guessed that is not in the glossary.
 * Timestamps and segment boundaries are untouched.
 */
export function correctNames(segments: Segment[], glossary: Glossary): { segments: Segment[]; log: Correction[] } {
  const log: Correction[] = [];
  const aliasRules = glossary.entries.flatMap((e) =>
    (e.aliases ?? []).map((alias) => ({ re: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(alias)}(?![\\p{L}\\p{N}])`, 'giu'), to: e.canonical })),
  );
  const fuzzyRules = glossary.entries.flatMap((e) => (e.fuzzy ?? []).map((w) => ({ word: fold(w), canonical: w })));
  const exact = new Set(glossary.entries.flatMap((e) => [e.canonical, ...e.canonical.split(' '), ...(e.fuzzy ?? [])]));

  const out = segments.map((seg) => {
    let text = seg.text;
    const at = stamp(seg.start);
    for (const rule of aliasRules) {
      text = text.replace(rule.re, (m) => {
        if (m === rule.to) return m;
        log.push({ at, from: m, to: rule.to, how: 'alias' });
        return rule.to;
      });
    }
    text = text.replace(/[\p{L}][\p{L}'’-]*/gu, (w) => {
      const f = fold(w);
      // Names are capitalised in the transcript; a lowercase word is a real word ("merkt" is not "Merks").
      if (exact.has(w) || w[0] === w[0].toLowerCase()) return w;
      for (const r of fuzzyRules) {
        const d = maxDistance(r.canonical);
        // Same first letter keeps real words ("merkt", "buiten") from matching names by accident.
        if (d > 0 && f[0] === r.word[0] && Math.abs(f.length - r.word.length) <= d && levenshtein(f, r.word) <= d) {
          log.push({ at, from: w, to: r.canonical, how: 'fuzzy' });
          return r.canonical;
        }
      }
      return w;
    });
    return { ...seg, text };
  });
  return { segments: out, log };
}

export function formatCorrections(log: Correction[]): string {
  if (!log.length) return 'No corrections.\n';
  return log.map((c) => `[${c.at}] ${c.how.padEnd(5)} ${c.from} -> ${c.to}`).join('\n') + '\n';
}

/** Initial prompt / hotwords for the transcription engine, built from the glossary. */
export function promptFromGlossary(glossary: Glossary, intro: string): string {
  const names = glossary.entries.map((e) => (e.role ? `${e.canonical} (${e.role})` : e.canonical));
  return `${intro} ${names.join(', ')}.`;
}

const tokens = (s: string) => fold(s).match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whisper sometimes repeats its initial prompt (the name list) over silence or music. A segment of three or more words
 * that consists almost only of prompt words is such an echo. Removed in the corrected transcript, never in the raw one.
 */
export function dropPromptEchoes(segments: Segment[], promptText: string): { segments: Segment[]; log: Correction[] } {
  const vocab = new Set(tokens(promptText));
  const log: Correction[] = [];
  const kept = segments.filter((s) => {
    const w = tokens(s.text);
    if (w.length < 3 || !vocab.size) return true;
    const inPrompt = w.filter((x) => [...vocab].some((v) => x === v || (Math.min(x.length, v.length) >= 4 && levenshtein(x, v) <= 1))).length / w.length;
    if (inPrompt < 0.9) return true;
    log.push({ at: stamp(s.start), from: s.text, to: '(removed: echo of the initial prompt)', how: 'alias' });
    return false;
  });
  return { segments: kept, log };
}
