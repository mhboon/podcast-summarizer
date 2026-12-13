import { UserError } from '../../../src/errors';
import { stamp, type Transcript, type Word } from '../../../src/types';
import type { AudioStep } from './model';
import { parseSeconds } from './time';

/** What create_audio will accept. Each limit keeps one request from costing much or running long. */
export const AUDIO_LIMITS = {
  items: 40,
  /** One clip: long enough for an answer, short enough that nobody pastes a whole episode. */
  clipSeconds: 180,
  totalClipSeconds: 1200,
  /** Characters Polly speaks per file ($0.000016 each, so at most about 13 cents). */
  narrationChars: 8000,
  itemNarrationChars: 3000,
  briefChars: 500,
} as const;

/** Neural Polly voices that exist in eu-west-1 (checked with describe-voices), by language. Neural only. */
export const VOICES: Record<string, string[]> = {
  'nl-NL': ['Laura'],
  'nl-BE': ['Lisa'],
  'en-US': ['Joanna', 'Matthew', 'Ruth', 'Stephen', 'Danielle', 'Gregory', 'Kevin', 'Kendra', 'Kimberly', 'Salli', 'Ivy', 'Joey', 'Justin'],
  'en-GB': ['Amy', 'Emma', 'Brian', 'Arthur'],
  'de-DE': ['Vicki', 'Daniel'],
  'fr-FR': ['Lea', 'Remi'],
  'es-ES': ['Lucia', 'Sergio'],
  'it-IT': ['Bianca', 'Adriano'],
  'pt-PT': ['Ines'],
  'pt-BR': ['Camila', 'Thiago', 'Vitoria'],
};
export const ALL_VOICES = new Set(Object.values(VOICES).flat());

/** The voice for narration in the language of the transcript, unless one is asked for. */
export function defaultVoice(language: string): string {
  const full = Object.keys(VOICES).find((k) => k.toLowerCase() === language.toLowerCase());
  if (full) return VOICES[full][0];
  const short = language.slice(0, 2).toLowerCase();
  const near = Object.keys(VOICES).find((k) => k.startsWith(short));
  return near ? VOICES[near][0] : 'Joanna';
}

export function checkVoice(voice: string): string {
  const v = Object.values(VOICES).flat().find((x) => x.toLowerCase() === voice.toLowerCase());
  if (!v) throw new UserError(`Voice "${voice}" is not available. Use one of: ${[...ALL_VOICES].join(', ')}.`);
  return v;
}

/** No control or bidi characters, one space between words; what is spoken and what is stored. */
export function cleanNarration(t: string): string {
  return [...t.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ')].filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127).join('').trim();
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

function timeOf(v: unknown, field: string, n: number): number {
  const t = typeof v === 'number' ? v : typeof v === 'string' ? parseSeconds(v.trim()) : null;
  if (t === null || !Number.isFinite(t) || t < 0) throw new UserError(`Item ${n}: ${field} must look like 00:20:00, 20:00 or a number of seconds.`);
  return t;
}

/** Labels that mean the same speaker as `wanted`: the label itself, or every label given that name. */
function speakerLabels(names: Record<string, string>, wanted: string): Set<string> {
  const w = wanted.toLowerCase();
  const labels = new Set(Object.entries(names).filter(([, name]) => name.toLowerCase() === w).map(([l]) => l));
  if (/^spk_\d{1,3}$/.test(wanted)) labels.add(wanted);
  return labels;
}

/**
 * Turns what Claude asked for into steps that can be cut and spoken, or says what is wrong in terms Claude can fix.
 * A clip is snapped outward to word boundaries so no word is cut in half. With `speaker` it is snapped inward to that
 * speaker's own words and refused if someone else speaks in between: a "quote" must be one person.
 */
export function planAudio(transcript: Transcript, names: Record<string, string>, raw: unknown, canCut: boolean): AudioStep[] {
  if (!Array.isArray(raw) || raw.length < 1) throw new UserError('items must be a list with at least one clip or narration.');
  if (raw.length > AUDIO_LIMITS.items) throw new UserError(`At most ${AUDIO_LIMITS.items} items per audio file.`);
  const words = transcript.words ?? [];
  const steps: AudioStep[] = [];
  let clipTotal = 0;
  let chars = 0;
  raw.forEach((r, i) => {
    const n = i + 1;
    const it = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    if (it.type === 'narration') {
      if (typeof it.text !== 'string') throw new UserError(`Item ${n}: a narration needs text.`);
      const text = cleanNarration(it.text);
      if (!text) throw new UserError(`Item ${n}: the narration is empty.`);
      if (text.length > AUDIO_LIMITS.itemNarrationChars) throw new UserError(`Item ${n}: a narration may be at most ${AUDIO_LIMITS.itemNarrationChars} characters; split it into more items.`);
      chars += text.length;
      if (chars > AUDIO_LIMITS.narrationChars) throw new UserError(`Together the narrations may be at most ${AUDIO_LIMITS.narrationChars} characters (about ${Math.round(AUDIO_LIMITS.narrationChars / 14 / 60)} minutes spoken).`);
      steps.push({ type: 'narration', text });
      return;
    }
    if (it.type !== 'clip') throw new UserError(`Item ${n}: type must be "clip" or "narration".`);
    if (!canCut) throw new UserError('The original audio of this episode is no longer stored (it is kept 30 days), so clips cannot be cut. Narration-only audio still works, or transcribe the episode again with refresh to get the audio back.');
    if (words.length === 0) throw new UserError('This transcript has no word timings, so clips cannot be cut from it.');
    const from = timeOf(it.from, 'from', n);
    const to = timeOf(it.to, 'to', n);
    if (to <= from) throw new UserError(`Item ${n}: to must be after from.`);
    if (from >= transcript.duration) throw new UserError(`Item ${n}: from is after the end (${stamp(transcript.duration)}).`);
    let inside = words.filter((w) => w.end > from && w.start < to);
    if (typeof it.speaker === 'string' && it.speaker.trim()) {
      const wanted = it.speaker.trim();
      const labels = speakerLabels(names, wanted);
      if (labels.size === 0) throw new UserError(`Item ${n}: no speaker "${wanted}". Use a label such as spk_3, or a name set with set_speaker_names.`);
      const theirs = inside.filter((w) => w.speaker && labels.has(w.speaker));
      if (theirs.length === 0) throw new UserError(`Item ${n}: ${wanted} says nothing between ${stamp(from)} and ${stamp(to)}.`);
      const first = inside.indexOf(theirs[0]);
      const last = inside.indexOf(theirs[theirs.length - 1]);
      const foreign = inside.slice(first, last + 1).find((w) => !w.speaker || !labels.has(w.speaker));
      if (foreign) throw new UserError(`Item ${n}: someone else speaks at ${stamp(foreign.start)} ("${foreign.text}") between two words of ${wanted}. Choose a range inside one turn, or leave out speaker.`);
      inside = inside.slice(first, last + 1);
    }
    if (inside.length === 0) throw new UserError(`Item ${n}: there is no speech between ${stamp(from)} and ${stamp(to)}.`);
    const start = round3(Math.max(0, inside[0].start));
    const end = round3(Math.min(transcript.duration, inside[inside.length - 1].end));
    const len = end - start;
    if (len > AUDIO_LIMITS.clipSeconds) throw new UserError(`Item ${n}: that clip is ${Math.round(len)} seconds; a clip may be at most ${AUDIO_LIMITS.clipSeconds}.`);
    clipTotal += len;
    if (clipTotal > AUDIO_LIMITS.totalClipSeconds) throw new UserError(`Together the clips may be at most ${AUDIO_LIMITS.totalClipSeconds / 60} minutes.`);
    steps.push({ type: 'clip', start, end });
  });
  return steps;
}

/** Narration split into pieces Polly accepts (3000 billed characters per request), at sentence ends where possible. */
export function splitNarration(text: string, max = 2800): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '));
    const at = cut > max / 2 ? cut + 1 : Math.max(window.lastIndexOf(' '), max / 2);
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export type { Word };
