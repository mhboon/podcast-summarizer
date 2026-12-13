import { createHash } from 'node:crypto';
import { PREFIX } from './retention';

/**
 * Everything is addressed by content, so the same work is never repeated and different people share it
 * (see ARCHITECTURE.md, "Shared cache and retention"). Keys are plain strings built here only.
 */
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Same address, same key: scheme and host in lower case, default port and fragment dropped. Path and query are kept. */
export function normalizeSourceUrl(raw: string): string {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) URLs');
  u.hash = '';
  if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) u.port = '';
  // http and https of the same address are the same source (we try https first anyway)
  u.protocol = 'https:';
  return u.href;
}

/** A feed (or MP3) plus which episode was asked for: "latest" by default, case-insensitive. */
export function resolutionKey(sourceUrl: string, selector?: string): string {
  return `res#${sha(`${normalizeSourceUrl(sourceUrl)}\n${(selector ?? 'latest').trim().toLowerCase()}`).slice(0, 32)}`;
}

/** Audio by its own bytes. */
export const audioKey = (audioSha256: string): string => `audio#${checkSha(audioSha256)}`;

/** Names and terms handed to the engine change its output, so they are part of the key. Order and case do not matter. */
export function vocabularyHash(terms: string[] | undefined): string {
  const clean = [...new Set((terms ?? []).map((t) => t.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean))].sort();
  return clean.length ? sha(clean.join('\n')).slice(0, 8) : 'none';
}

export interface TranscriptKeyParts {
  audioSha256: string;
  engine: string;
  /** "nl", "nl-NL" or "auto" */
  language?: string;
  vocabulary?: string[];
}

function parts(p: TranscriptKeyParts) {
  if (!/^[a-z0-9-]{1,30}$/.test(p.engine)) throw new Error('Bad engine name');
  const language = (p.language ?? 'auto').trim().toLowerCase();
  if (!/^[a-z]{2,3}(-[a-z]{2,4})?$|^auto$/.test(language)) throw new Error('Bad language');
  return { audio: checkSha(p.audioSha256), engine: p.engine, language, vocab: vocabularyHash(p.vocabulary) };
}

/** The shared transcript: same audio, engine, language and vocabulary. */
export function transcriptKey(p: TranscriptKeyParts): string {
  const k = parts(p);
  return `tr#${k.audio}#${k.engine}#${k.language}#${k.vocab}`;
}

/** Where that transcript's JSON lives in the bucket. */
export function transcriptS3Key(p: TranscriptKeyParts): string {
  const k = parts(p);
  return `${PREFIX.transcript}${k.audio.slice(0, 16)}/${k.engine}-${k.language}-${k.vocab}.json`;
}

/** The extension is kept: Transcribe and humans both read the format from it. */
export function audioS3Key(audioSha256: string, ext: string): string {
  if (!/^[a-z0-9]{2,4}$/.test(ext)) throw new Error('Bad extension');
  return `${PREFIX.audio}${checkSha(audioSha256)}.${ext}`;
}

export interface AudioItem {
  type: 'clip' | 'narration';
  [k: string]: unknown;
}

/** Stable JSON: object keys sorted, so the same list always gives the same text. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** Generated audio: the transcript it was cut from, the exact items, and the voice. */
export function generatedKey(transcriptId: string, items: AudioItem[], voice: string): string {
  return `gen#${sha(`${transcriptId}\n${voice}\n${canonical(items)}`).slice(0, 32)}`;
}
export const generatedS3Key = (key: string): string => `${PREFIX.generated}${key.replace(/^gen#/, '')}.mp3`;

function checkSha(s: string): string {
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error('Expected a sha256 in lower-case hex');
  return s;
}
