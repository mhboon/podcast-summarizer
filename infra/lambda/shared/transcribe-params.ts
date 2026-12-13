import { UserError } from '../../../src/errors';

/** Languages we accept. A short code maps to its usual region; "auto" lets Transcribe detect the language. */
const SHORT: Record<string, string> = { nl: 'nl-NL', en: 'en-US', de: 'de-DE', fr: 'fr-FR', es: 'es-ES', it: 'it-IT', pt: 'pt-PT' };
const FULL = new Set(['nl-NL', 'en-US', 'en-GB', 'de-DE', 'fr-FR', 'es-ES', 'it-IT', 'pt-PT', 'pt-BR']);

/** "nl" and "nl-NL" are the same request, so they get one canonical form. "auto" (or nothing) means detect. */
export function canonicalLanguage(raw: string | undefined): string {
  const v = (raw ?? '').trim();
  if (!v || v.toLowerCase() === 'auto') return 'auto';
  const full = SHORT[v.toLowerCase()] ?? v.replace(/^([a-z]{2})-([a-z]{2})$/i, (_m, a: string, b: string) => `${a.toLowerCase()}-${b.toUpperCase()}`);
  if (!FULL.has(full)) throw new UserError(`Language "${raw}" is not supported. Use one of: auto, ${Object.keys(SHORT).join(', ')}, ${[...FULL].join(', ')}.`);
  return full;
}

/** The job name Transcribe shows: ours, unique per job. Only letters, digits, dot, underscore and hyphen are allowed. */
export function transcribeJobName(jobId: string): string {
  if (!/^[0-9a-zA-Z_-]{8,64}$/.test(jobId)) throw new Error('Bad job id');
  return `ps-${jobId}`;
}

/** Speaker labels on, up to ten voices; the transcript is written to our bucket under the scratch prefix. */
export const TRANSCRIBE_SETTINGS = { ShowSpeakerLabels: true, MaxSpeakerLabels: 10 } as const;
