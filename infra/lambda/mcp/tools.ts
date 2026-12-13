import { randomUUID } from 'node:crypto';
import { UserError } from '../../../src/errors';
import { isPublicAddress } from '../../../src/net';
import { formatTranscript, stamp, type Segment } from '../../../src/types';
import { checkVoice, cleanNarration, defaultVoice, planAudio, AUDIO_LIMITS, ALL_VOICES } from '../shared/audio-plan';
import { generatedKey, normalizeSourceUrl, type AudioItem } from '../shared/cache-keys';
import { expiresAt } from '../shared/retention';
import { parseSeconds } from '../shared/time';
import { canonicalLanguage } from '../shared/transcribe-params';
import type { AudioArtifact, JobItem, TranscriptArtifact } from '../shared/model';
import type { Ctx } from './auth';
import type { Deps } from './deps';
import { isIP } from 'node:net';
import type { ToolDef, ToolResult } from './protocol';

/** An error the person can act on. Anything else is hidden behind a generic message. */
export class ToolError extends Error {}

const str = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS: ToolDef[] = [
  {
    name: 'transcribe_podcast',
    description:
      'Starts transcribing a podcast episode with speaker labels, and returns a job_id; use get_job to follow it (a two-hour episode takes about 15 minutes). Give an RSS feed URL (the latest episode, or the one named in episode) or a direct audio URL. Spotify links are not supported. If the same episode was transcribed before, the existing transcript is reused at no cost, so it is fine to ask again. Amazon Transcribe costs about $0.36 per hour of audio; get_job shows the real cost afterwards.',
    inputSchema: obj(
      {
        source_url: str('RSS feed URL or direct audio URL (http or https)'),
        episode: str('For a feed: "latest" (default), a title or part of it, or a date YYYY-MM-DD. Ignored for a direct audio URL.'),
        language: str('Spoken language: nl, en, de, fr, es, it, pt, a full code such as en-GB, or auto (default) to detect it'),
        refresh: { type: 'boolean', description: 'Transcribe again even if a transcript exists. Costs the full price again; only use when the existing one is wrong.' },
      },
      ['source_url']
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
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
    name: 'create_audio',
    description:
      'Makes one MP3 from a transcript: clips cut from the original episode and narration spoken by a computer voice, played in the order given. You choose the clips and write the narration, for example from what the user asked for (a 5 minute recap, the best answers of one guest, an introduction). Returns an audio_id; follow it with get_audio, which gives the download link when it is ready (usually under a minute). ' +
      `Limits: at most ${AUDIO_LIMITS.items} items, each clip at most ${AUDIO_LIMITS.clipSeconds} seconds and ${AUDIO_LIMITS.totalClipSeconds / 60} minutes in total, narration at most ${AUDIO_LIMITS.narrationChars} characters in total. Clips come from the original audio, which is kept 30 days after the transcription; after that only narration works. ` +
      'Clips are snapped to whole words. Give speaker on a clip to be sure it is one person: it is refused if someone else speaks in between. The same request again returns the same file at no cost. Narration costs about 1.6 cents per thousand characters; get_audio shows the real cost.',
    inputSchema: obj(
      {
        transcript_id: str('From list_transcripts or get_job'),
        items: {
          type: 'array',
          description: 'In playing order. {"type":"clip","from":"00:12:05","to":"00:12:40","speaker":"spk_2"} or {"type":"narration","text":"..."}. speaker is optional: a label or a name set with set_speaker_names.',
          items: { type: 'object' },
        },
        voice: str(`Narration voice (all neural). Default: the transcript language. One of: ${[...ALL_VOICES].join(', ')}.`),
        brief: str('What this audio is for, in the user\'s words (optional; kept with the file as a note).'),
      },
      ['transcript_id', 'items']
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_audio',
    description: 'Status of audio made with create_audio. When it is ready this gives a download link (https, valid for 15 minutes; ask again for a new one), the length, and what it cost. Give the link to the user to open or download.',
    inputSchema: obj({ audio_id: str('The audio_id returned by create_audio') }, ['audio_id']),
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
/** Running transcriptions per person. Each costs real money, so a runaway client cannot start dozens. */
export const MAX_ACTIVE_JOBS = 3;
/** Transcriptions a person can start per UTC day, whatever the cache holds: the ceiling on a runaway client. */
export const MAX_JOBS_PER_DAY = 10;
/** New audio files per person per UTC day (each costs Polly and Lambda time, and a cache hit does not count). */
export const MAX_AUDIO_PER_DAY = 10;
/** The audio Lambda runs for 10 minutes at most; a run still "processing" after this is dead. */
export const AUDIO_STALE_SECONDS = 15 * 60;
const AUDIO_ID = /^gen#[0-9a-f]{32}$/;
const DOWNLOAD_LINK_SECONDS = 900;
const MAX_URL_LENGTH = 2000;
const MAX_EPISODE_LENGTH = 200;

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
  const v = parseSeconds(raw);
  if (v === null) throw new ToolError(`${field} must look like 00:20:00, 20:00 or a number of seconds.`);
  return v;
}

/** Control characters and bidi/format characters make a name read as another, so they are dropped. */
export function cleanSpeakerName(v: string): string {
  const spaced = v.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ');
  return [...spaced].filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127 && c !== '<' && c !== '>').join('').trim().slice(0, MAX_NAME_LENGTH);
}

/** Checks what can be checked now. The workflow checks again at every fetch, including where a name resolves to. */
export function checkSourceUrl(raw: string): URL {
  if (raw.length > MAX_URL_LENGTH) throw new ToolError('That URL is too long.');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolError('source_url must be a web address such as https://example.org/feed.xml.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ToolError('Only http and https addresses are supported.');
  if (u.username || u.password) throw new ToolError('Addresses with a username or password are not supported.');
  if (/(^|\.)spotify\.com$/i.test(u.hostname)) throw new ToolError('Spotify links are not supported: Spotify audio is protected. Give the podcast\'s RSS feed or a direct audio URL instead.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if ((isIP(host) && !isPublicAddress(host)) || host.toLowerCase() === 'localhost') throw new ToolError('That address is not a public web server.');
  return u;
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
      case 'transcribe_podcast': {
        const url = checkSourceUrl(requireString(args, 'source_url'));
        const episode = optionalString(args, 'episode');
        if (episode && episode.length > MAX_EPISODE_LENGTH) throw new ToolError('episode is too long.');
        const language = canonicalLanguage(optionalString(args, 'language')); // a UserError says what is supported
        const refresh = args.refresh === true;

        const active = await deps.listActiveJobs(ctx.userId);
        // The same request again gives the same job, not a second one.
        const same = active.find((j) => normalizeSourceUrl(j.sourceUrl) === normalizeSourceUrl(url.href) && (j.episode ?? '') === (episode ?? '') && canonicalLanguage(j.language) === language);
        if (same) return ok({ job_id: same.jobId, status: same.status, note: 'You already have this transcription running; follow it with get_job.' });
        if (active.length >= MAX_ACTIVE_JOBS) throw new ToolError(`You already have ${active.length} transcriptions running (the limit is ${MAX_ACTIVE_JOBS}). Wait for one to finish; get_job shows their progress.`);

        if (!(await deps.takeDailySlot(ctx.userId, new Date().toISOString().slice(0, 10), MAX_JOBS_PER_DAY))) {
          throw new ToolError(`You have started ${MAX_JOBS_PER_DAY} transcriptions today, which is the daily limit. It resets at midnight UTC.`);
        }
        const jobId = randomUUID();
        await deps.createJob({ jobId, userId: ctx.userId, createdAt: new Date().toISOString(), status: 'queued', sourceUrl: url.href, ...(episode ? { episode } : {}), language, expiresAt: expiresAt('job') });
        try {
          await deps.startWorkflow({ jobId, userId: ctx.userId, sourceUrl: url.href, ...(episode ? { episode } : {}), language, ...(refresh ? { refresh: true } : {}) });
        } catch (e) {
          // Do not leave a job that will never move.
          await deps.markJobFailed(jobId, 'The transcription could not be started. Try again.').catch(() => undefined);
          throw e;
        }
        return ok({ job_id: jobId, status: 'queued', note: 'Started. Follow it with get_job; when it is ready it gives the transcript_id.' });
      }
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
      case 'create_audio': {
        const { art, transcript } = await transcriptOf(deps, requireString(args, 'transcript_id'));
        const id = requireString(args, 'transcript_id');
        const rawItems = args.items;
        const wantsClips = Array.isArray(rawItems) && rawItems.some((i) => (i as { type?: unknown } | null)?.type === 'clip');
        const canCut = wantsClips && !!art.audioS3Key && (await deps.sourceAudioExists(art.audioS3Key));
        const voice = optionalString(args, 'voice') ? checkVoice(optionalString(args, 'voice')!) : defaultVoice(art.language);
        const brief = optionalString(args, 'brief');
        const steps = planAudio(transcript, art.speakerNames ?? {}, rawItems, canCut);
        const key = generatedKey(id, steps as unknown as AudioItem[], voice);
        const nowS = Math.floor(Date.now() / 1000);

        const existing = await deps.getAudioArtifact(key);
        if (existing?.status === 'ready') return ok({ audio_id: key, status: 'ready', note: 'This exact audio was made before. Use get_audio for the link.' });
        if (existing?.status === 'processing' && existing.startedAt > nowS - AUDIO_STALE_SECONDS) return ok({ audio_id: key, status: 'processing', note: 'This audio is already being made. Follow it with get_audio.' });

        if (!(await deps.takeDailySlot(ctx.userId, `audio-${new Date().toISOString().slice(0, 10)}`, MAX_AUDIO_PER_DAY))) {
          throw new ToolError(`You have made ${MAX_AUDIO_PER_DAY} audio files today, which is the daily limit. It resets at midnight UTC.`);
        }
        const item: AudioArtifact = {
          artifactKey: key,
          kind: 'audio',
          status: 'processing',
          createdAt: new Date().toISOString(),
          startedAt: nowS,
          transcriptId: id,
          voice,
          steps,
          ...(brief ? { brief: cleanNarration(brief).slice(0, AUDIO_LIMITS.briefChars) } : {}),
          createdBy: ctx.userId,
          expiresAt: expiresAt('generated'),
        };
        const claim = await deps.claimAudio(item, nowS - AUDIO_STALE_SECONDS);
        if (!claim.claimed) return ok({ audio_id: key, status: claim.item.status, note: 'Someone just asked for the same audio. Follow it with get_audio.' });
        try {
          await deps.startAudio(key);
        } catch (e) {
          await deps.markAudioFailed(key, 'The audio could not be started. Try again.').catch(() => undefined);
          throw e;
        }
        return ok({ audio_id: key, status: 'processing', note: 'Started. Follow it with get_audio; it is usually ready within a minute.' });
      }
      case 'get_audio': {
        const id = requireString(args, 'audio_id');
        const item = AUDIO_ID.test(id) ? await deps.getAudioArtifact(id) : null;
        if (!item) throw new ToolError('No audio with that id. Generated audio is kept for 90 days; create_audio makes it again.');
        const dead = item.status === 'processing' && item.startedAt < Math.floor(Date.now() / 1000) - AUDIO_STALE_SECONDS;
        if (item.status === 'processing' && !dead) return ok({ audio_id: id, status: 'processing', note: 'Not ready yet. Ask again in a few seconds.' });
        if (item.status === 'failed' || dead) return ok({ audio_id: id, status: 'failed', error: dead ? 'It took too long and was stopped. Ask create_audio again.' : (item.error ?? 'Failed.') });
        const link = await deps.audioLink(item.s3Key!, `podcast-audio-${id.slice(4, 12)}.mp3`, DOWNLOAD_LINK_SECONDS);
        // A record of who asked for a link, never the link itself.
        console.log(JSON.stringify({ event: 'audio_link', audio: id, user: ctx.userId }));
        return ok({
          audio_id: id,
          status: 'ready',
          download_url: link,
          link_valid_for: '15 minutes',
          length: stamp(item.durationSec ?? 0),
          megabytes: Math.round(((item.bytes ?? 0) / 1048576) * 10) / 10,
          ...(item.brief ? { brief: item.brief } : {}),
          cost_usd: item.cost?.totalUsd,
        });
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
    if (e instanceof ToolError || e instanceof UserError) return fail(e.message);
    // Not for the caller: no internals in the answer. The name and message go to the log.
    console.error('tool failed', name, e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error');
    return fail('Something went wrong on the server. Try again; if it keeps happening, tell the admin.');
  }
}
