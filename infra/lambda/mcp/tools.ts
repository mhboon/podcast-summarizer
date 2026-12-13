import { formatTranscript, parseStamp, stamp, type Segment } from '../../../src/types';
import type { JobItem, TranscriptArtifact } from '../shared/model';
import type { Ctx } from './auth';
import type { Deps } from './deps';
import type { ToolDef, ToolResult } from './protocol';

/** An error the person can act on. Anything else is hidden behind a generic message. */
export class ToolError extends Error {}

const str = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS: ToolDef[] = [
  {
    name: 'get_job',
    description: 'Status of one of your transcription jobs: queued, downloading, transcribing, ready or failed, with progress, an error that says what to do, and what the run cost. When ready it gives the transcript_id the other tools need.',
    inputSchema: obj({ job_id: str('The id returned when the job was started') }, ['job_id']),
    annotations: READ,
  },
  {
    name: 'list_transcripts',
    description: 'Transcripts that already exist and are shared with the group, newest first, each with its transcript_id, title, language, length and what it cost to make. Use this before starting a new transcription: the same episode is never transcribed twice.',
    inputSchema: obj({ query: str('Only transcripts whose title contains this text'), limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 20' } }),
    annotations: READ,
  },
  {
    name: 'get_transcript',
    description: 'Speaker-labelled transcript text with [HH:MM:SS] timestamps, in slices. Use from and to (HH:MM:SS, MM:SS or seconds) and speaker to fetch only what you need; a long answer is cut and says where to continue. Passages the speech recogniser was unsure about are marked [unsure].',
    inputSchema: obj(
      {
        transcript_id: str('From list_transcripts or get_job'),
        from: str('Start, e.g. 00:20:00'),
        to: str('End, e.g. 00:30:00'),
        speaker: str('Only this speaker: a label such as spk_3, or a name set with set_speaker_names'),
      },
      ['transcript_id']
    ),
    annotations: READ,
  },
  {
    name: 'search_transcript',
    description: 'Finds where a word or phrase is said (case-insensitive) and returns the matching lines with timestamps and speakers. At most 25 matches.',
    inputSchema: obj({ transcript_id: str('From list_transcripts or get_job'), query: str('At least 2 characters') }, ['transcript_id', 'query']),
    annotations: READ,
  },
  {
    name: 'set_speaker_names',
    description: 'Names the speakers of a transcript, for example {"spk_3": "Martijn Merks"}. The names are shared with the whole group and replace earlier ones; pass an empty string to remove a name. Look at a few lines of each speaker first: the labels only say who is the same person, not who it is.',
    inputSchema: obj({ transcript_id: str('From list_transcripts or get_job'), names: { type: 'object', description: 'Label to name', additionalProperties: { type: 'string' } } }, ['transcript_id', 'names']),
    annotations: WRITE,
  },
];

const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

const MAX_TEXT_CHARS = 60_000;
const MAX_MATCHES = 25;
const LOW_CONFIDENCE = 0.7;
const LABEL = /^spk_\d{1,3}$/;
const MAX_NAMES = 20;
const MAX_NAME_LENGTH = 60;

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`${key} is required.`);
  return v.trim();
}
function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new ToolError(`${key} must be text.`);
  return v.trim();
}

/** "1:55:40", "55:40" or seconds as text or number, to seconds. */
export function parseTime(raw: string, field: string): number {
  const v = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : /^\d{1,2}(:\d{1,2}){1,2}$/.test(raw) ? parseStamp(raw) : NaN;
  if (!Number.isFinite(v)) throw new ToolError(`${field} must look like 00:20:00, 20:00 or a number of seconds.`);
  return v;
}

/** Control characters and bidi/format characters make a name read as another, so they are dropped. */
export function cleanSpeakerName(v: string): string {
  const spaced = v.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ');
  return [...spaced].filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127 && c !== '<' && c !== '>').join('').trim().slice(0, MAX_NAME_LENGTH);
}

function describeJob(j: JobItem) {
  return {
    job_id: j.jobId,
    status: j.status,
    ...(j.progress !== undefined ? { progress: j.progress } : {}),
    ...(j.episodeTitle ? { episode: j.episodeTitle } : {}),
    source_url: j.sourceUrl,
    created_at: j.createdAt,
    ...(j.transcriptId ? { transcript_id: j.transcriptId } : {}),
    ...(j.error ? { error: j.error } : {}),
    ...(j.cost ? { cost: j.cost } : {}),
  };
}

function describeTranscript(t: TranscriptArtifact) {
  return {
    transcript_id: t.artifactKey,
    ...(t.episodeTitle ? { title: t.episodeTitle } : {}),
    language: t.language,
    duration: stamp(t.durationSec),
    created_at: t.createdAt,
    speakers_named: Object.keys(t.speakerNames ?? {}).length,
    ...(t.totalCostUsd !== undefined ? { cost_usd: t.totalCostUsd } : {}),
  };
}

async function transcriptOf(deps: Deps, id: string) {
  const art = await deps.getTranscriptArtifact(id);
  if (!art) throw new ToolError('No transcript with that id. It may have expired (transcripts are kept for 90 days); list_transcripts shows what exists, and transcribing the episode again recreates it.');
  return { art, transcript: await deps.loadTranscript(art.s3Key) };
}

function speakerFilter(names: Record<string, string>, wanted: string): (s: Segment) => boolean {
  const w = wanted.toLowerCase();
  const labels = new Set(Object.entries(names).filter(([, n]) => n.toLowerCase() === w).map(([l]) => l));
  if (LABEL.test(wanted)) labels.add(wanted);
  if (labels.size === 0) throw new ToolError(`No speaker "${wanted}" in this transcript. Use a label such as spk_3, or a name set with set_speaker_names.`);
  return (s) => !!s.speaker && labels.has(s.speaker);
}

const flag = (s: Segment) => (s.confidence !== undefined && s.confidence < LOW_CONFIDENCE ? ' [unsure]' : '');

/** Runs one tool for a signed-in member. Expected problems become messages; anything else is hidden. */
export async function runTool(ctx: Ctx, name: string, args: Record<string, unknown>, deps: Deps): Promise<ToolResult> {
  try {
    switch (name) {
      case 'get_job': {
        const job = await deps.getJob(requireString(args, 'job_id'));
        // Jobs are private to the person who started them; say the same thing for "not yours" and "not there".
        if (!job || job.userId !== ctx.userId) throw new ToolError('No job with that id among your jobs. It may have expired (jobs are kept for 90 days).');
        return ok(describeJob(job));
      }
      case 'list_transcripts': {
        const query = optionalString(args, 'query')?.toLowerCase();
        const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.min(50, Math.max(1, args.limit)) : 20;
        // Fetch more than asked when filtering, so a filter does not hide matches behind newer non-matches.
        const all = await deps.listTranscripts(query ? 200 : limit);
        const shown = all.filter((t) => !query || (t.episodeTitle ?? '').toLowerCase().includes(query)).slice(0, limit);
        return ok(shown.length ? shown.map(describeTranscript) : 'No transcripts yet' + (query ? ` with "${query}" in the title.` : '.'));
      }
      case 'get_transcript': {
        const { art, transcript } = await transcriptOf(deps, requireString(args, 'transcript_id'));
        const names = art.speakerNames ?? {};
        const fromRaw = optionalString(args, 'from');
        const toRaw = optionalString(args, 'to');
        const from = fromRaw ? parseTime(fromRaw, 'from') : 0;
        const to = toRaw ? parseTime(toRaw, 'to') : Infinity;
        if (to <= from) throw new ToolError('to must be after from.');
        const who = optionalString(args, 'speaker');
        const keep = who ? speakerFilter(names, who) : () => true;
        const rows = transcript.segments.filter((s) => s.end > from && s.start < to && keep(s));
        if (rows.length === 0) return ok('No speech in that range' + (who ? ` by ${who}` : '') + `. The recording is ${stamp(transcript.duration)} long.`);
        const lines = formatTranscript(rows, names).trimEnd().split('\n');
        const out: string[] = [];
        let size = 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] + flag(rows[i]);
          if (size + line.length > MAX_TEXT_CHARS) {
            out.push(`[cut here: continue with from=${stamp(rows[i].start)}]`);
            break;
          }
          out.push(line);
          size += line.length + 1;
        }
        return ok(out.join('\n'));
      }
      case 'search_transcript': {
        const { art, transcript } = await transcriptOf(deps, requireString(args, 'transcript_id'));
        const q = requireString(args, 'query').toLowerCase();
        if (q.length < 2) throw new ToolError('query must be at least 2 characters.');
        const names = art.speakerNames ?? {};
        const hits = transcript.segments.filter((s) => s.text.toLowerCase().includes(q));
        if (hits.length === 0) return ok(`"${q}" is not said in this transcript. The speech recogniser may have spelled it differently; try a part of the word.`);
        const lines = formatTranscript(hits.slice(0, MAX_MATCHES), names).trimEnd().split('\n').map((l, i) => l + flag(hits[i]));
        return ok(`${hits.length} match${hits.length === 1 ? '' : 'es'}${hits.length > MAX_MATCHES ? ` (first ${MAX_MATCHES} shown)` : ''}:\n${lines.join('\n')}`);
      }
      case 'set_speaker_names': {
        const id = requireString(args, 'transcript_id');
        const given = args.names;
        if (!given || typeof given !== 'object' || Array.isArray(given)) throw new ToolError('names must be an object such as {"spk_3": "Martijn Merks"}.');
        const entries = Object.entries(given as Record<string, unknown>);
        if (entries.length === 0 || entries.length > MAX_NAMES) throw new ToolError(`Give between 1 and ${MAX_NAMES} names.`);
        const art = await deps.getTranscriptArtifact(id);
        if (!art) throw new ToolError('No transcript with that id.');
        const names = { ...(art.speakerNames ?? {}) };
        for (const [label, value] of entries) {
          if (!LABEL.test(label)) throw new ToolError(`"${label}" is not a speaker label; labels look like spk_3.`);
          if (typeof value !== 'string') throw new ToolError(`The name for ${label} must be text.`);
          const clean = cleanSpeakerName(value);
          if (clean) names[label] = clean;
          else delete names[label];
        }
        await deps.saveSpeakerNames(id, names);
        return ok({ transcript_id: id, speaker_names: names });
      }
      default:
        return fail('Unknown tool.');
    }
  } catch (e) {
    if (e instanceof ToolError) return fail(e.message);
    // Not for the caller: no internals in the answer. The name and message go to the log.
    console.error('tool failed', name, e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error');
    return fail('Something went wrong on the server. Try again; if it keeps happening, tell the admin.');
  }
}
