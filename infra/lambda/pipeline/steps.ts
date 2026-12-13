import { createHash } from 'node:crypto';
import { UserError } from '../../../src/errors';
import { parseTranscribeResult } from '../../../src/transcribe/aws-parse';
import { audioKey, audioS3Key, normalizeSourceUrl, resolutionKey, transcriptKey, transcriptS3Key } from '../shared/cache-keys';
import { buildCost, cacheHitFromTotal, lambdaGbSeconds } from '../shared/costs';
import { mediaFormat } from '../shared/media';
import { expiresAt, PREFIX, resolutionExpiresAt } from '../shared/retention';
import { claimWork } from '../shared/single-flight';
import { canonicalLanguage, transcribeJobName } from '../shared/transcribe-params';
import type { Flow, PipelineIO } from './types';

export const ENGINE = 'amazon-transcribe';
/** A run that stops renewing for this long is considered gone. Longer than any episode we accept takes. */
export const LEASE_SECONDS = 5400;
/** About eight hours at 128 kbit/s. Past this the download is refused. */
export const MAX_AUDIO_BYTES = 400 * 1024 * 1024;
/** Transcribe bills at least 15 seconds per request. */
const MIN_BILLED_SECONDS = 15;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === null) throw new Error(`Step is missing ${what}`);
  return v;
}

/** Adds this invocation's Lambda time to the run's meter. */
export function addMeter(flow: Flow, memoryMb: number, durationMs: number): Flow {
  const m = flow.meter ?? { gbSeconds: 0, requests: 0 };
  return { ...flow, meter: { gbSeconds: m.gbSeconds + lambdaGbSeconds(memoryMb, durationMs), requests: m.requests + 1 } };
}

// ---------------------------------------------------------------- 1 resolve

/** Feed or MP3 address to the audio address. Cached for an hour: feeds change. */
export async function resolveStep(input: Flow, io: PipelineIO): Promise<Flow> {
  await io.updateJob(input.jobId, { status: 'downloading', progress: 0 });
  const key = resolutionKey(input.sourceUrl, input.episode);
  const hit = input.refresh ? null : await io.getItem(key);
  let audioUrl: string;
  let episodeTitle: string | undefined;
  if (hit && typeof hit.audioUrl === 'string') {
    audioUrl = hit.audioUrl;
    episodeTitle = typeof hit.episodeTitle === 'string' ? hit.episodeTitle : undefined;
  } else {
    const src = await io.resolveSource(input.sourceUrl, input.episode);
    audioUrl = src.audioUrl;
    episodeTitle = src.episode?.title ?? undefined;
    await io.putItem({ artifactKey: key, status: 'done', audioUrl, ...(episodeTitle ? { episodeTitle } : {}), expiresAt: resolutionExpiresAt(io.nowMs()) });
  }
  if (episodeTitle) await io.updateJob(input.jobId, { episodeTitle });
  return { ...input, audioUrl, ...(episodeTitle ? { episodeTitle } : {}) };
}

// ---------------------------------------------------------------- 2 fetch

/**
 * Gets the audio into our bucket under its own sha256. The same address with the same ETag and size is not downloaded
 * again; the same bytes from another address are stored once.
 */
export async function fetchStep(input: Flow, io: PipelineIO): Promise<Flow> {
  const audioUrl = need(input.audioUrl, 'audioUrl');
  const idxKey = `audiourl#${sha(normalizeSourceUrl(audioUrl)).slice(0, 32)}`;
  const head = await io.headAudio(audioUrl);
  if (head.length !== undefined && head.length > MAX_AUDIO_BYTES) {
    throw new UserError(`That audio is ${Math.round(head.length / 1024 / 1024)} MB; the limit is ${MAX_AUDIO_BYTES / 1024 / 1024} MB (about eight hours).`);
  }
  const idx = input.refresh ? null : await io.getItem(idxKey);
  if (idx && head.etag && idx.etag === head.etag && idx.length === head.length && typeof idx.audioS3Key === 'string' && (await io.s3Exists(idx.audioS3Key))) {
    return { ...input, audioSha256: String(idx.sha256), audioS3Key: idx.audioS3Key, mediaFormat: String(idx.mediaFormat), audioBytes: Number(idx.length) };
  }

  const tmpKey = `${PREFIX.tmp}audio/${input.jobId}`;
  const got = await io.downloadToS3(audioUrl, tmpKey, MAX_AUDIO_BYTES);
  const format = mediaFormat(got.contentType, audioUrl);
  if (!format) {
    await io.s3Delete(tmpKey);
    throw new UserError(`The audio type (${got.contentType ?? 'unknown'}) is not one Amazon Transcribe accepts. It handles mp3, m4a, mp4, wav, flac, ogg, webm and amr.`);
  }
  // audioKey() also checks the sha is well formed.
  audioKey(got.sha256);
  const finalKey = audioS3Key(got.sha256, format);
  if (await io.s3Exists(finalKey)) await io.s3Delete(tmpKey);
  else {
    await io.s3Copy(tmpKey, finalKey);
    await io.s3Delete(tmpKey);
  }
  if (head.etag) {
    await io.putItem({ artifactKey: idxKey, status: 'done', etag: head.etag, length: head.length ?? got.bytes, sha256: got.sha256, audioS3Key: finalKey, mediaFormat: format, expiresAt: expiresAt('audio', io.nowMs()) });
  }
  return { ...input, audioSha256: got.sha256, audioS3Key: finalKey, mediaFormat: format, audioBytes: got.bytes };
}

// ---------------------------------------------------------------- 3 claim

/** Decides whether this job does the transcription, waits for someone else who is doing it, or finds it done. */
export async function claimStep(input: Flow, io: PipelineIO): Promise<Flow> {
  const audioSha256 = need(input.audioSha256, 'audioSha256');
  const language = canonicalLanguage(input.language);
  const parts = { audioSha256, engine: ENGINE, language };
  const key = transcriptKey(parts);
  const nowSec = Math.floor(io.nowMs() / 1000);
  const claim = await claimWork(io.leases, key, input.jobId, { nowSec, leaseSeconds: LEASE_SECONDS, refresh: input.refresh });
  if (claim.outcome !== 'done') await io.updateJob(input.jobId, { status: 'transcribing' });
  return {
    ...input,
    transcriptKey: key,
    transcriptS3Key: transcriptS3Key(parts),
    canonicalLanguage: language,
    ...(language === 'auto' ? {} : { languageCode: language }),
    transcribeJobName: transcribeJobName(input.jobId),
    rawOutputKey: `${PREFIX.tmp}transcribe/${input.jobId}.json`,
    outcome: claim.outcome,
    // A refresh applies to the run it started, not to waiting for someone else's.
    refresh: false,
  };
}

/** While someone else transcribes: still running, done, or gone (then claim again). */
export async function checkOtherStep(input: Flow, io: PipelineIO): Promise<Flow> {
  const item = await io.getItem(need(input.transcriptKey, 'transcriptKey'));
  const nowSec = Math.floor(io.nowMs() / 1000);
  let outcome: Flow['outcome'] = 'retry';
  if (item?.status === 'done') outcome = 'done';
  else if (item?.status === 'running' && Number(item.leaseUntil ?? 0) >= nowSec) outcome = 'running';
  return { ...input, outcome };
}

// ---------------------------------------------------------------- 4 ingest

/** Transcribe's result to our transcript: read, parse, store, and mark the shared work done. */
export async function ingestStep(input: Flow, io: PipelineIO): Promise<Flow> {
  const rawKey = need(input.rawOutputKey, 'rawOutputKey');
  const key = need(input.transcriptKey, 'transcriptKey');
  const raw = JSON.parse(await io.s3GetText(rawKey)) as { results?: { language_code?: string } };
  const language = input.canonicalLanguage === 'auto' ? (raw.results?.language_code ?? 'auto') : need(input.canonicalLanguage, 'canonicalLanguage');
  const transcript = parseTranscribeResult(raw, { language });
  if (transcript.segments.length === 0) throw new UserError('No speech was found in this audio, so there is nothing to transcribe.');

  const billed = Math.max(MIN_BILLED_SECONDS, Math.ceil(transcript.duration));
  const cost = buildCost({ transcribeSeconds: billed, lambdaGbSeconds: input.meter?.gbSeconds, lambdaRequests: input.meter?.requests });
  const s3Key = need(input.transcriptS3Key, 'transcriptS3Key');
  await io.s3PutJson(s3Key, transcript);
  const ok = await io.completeWork(key, input.jobId, {
    kind: 'transcript',
    createdAt: new Date(io.nowMs()).toISOString(),
    s3Key,
    language,
    durationSec: Math.round(transcript.duration),
    engine: ENGINE,
    ...(input.audioS3Key ? { audioS3Key: input.audioS3Key } : {}),
    ...(input.episodeTitle ? { episodeTitle: input.episodeTitle } : {}),
    totalCostUsd: cost.totalUsd,
    expiresAt: expiresAt('transcript', io.nowMs()),
  });
  await io.s3Delete(rawKey);
  return { ...input, ingested: ok, cost, durationSec: Math.round(transcript.duration) };
}

// ---------------------------------------------------------------- 5 finish

/** The job is ready: it points at the shared transcript and records what this run cost. */
export async function finishStep(input: Flow, io: PipelineIO): Promise<Flow> {
  const key = need(input.transcriptKey, 'transcriptKey');
  const item = await io.getItem(key);
  if (!item || item.status !== 'done') throw new UserError('The transcript is no longer available. Please start the transcription again.');
  // Only the run that did the work, and finished it, pays; everyone else got it from the cache.
  const paid = input.outcome === 'claimed' && input.ingested === true && input.cost;
  const cost = paid ? input.cost! : cacheHitFromTotal(Number(item.totalCostUsd ?? 0));
  await io.updateJob(input.jobId, { status: 'ready', progress: 1, transcriptId: key, cost, expiresAt: expiresAt('job', io.nowMs()) });
  return { ...input, cost };
}

// ---------------------------------------------------------------- failure

/** What the person sees. Our own messages (UserError) and Transcribe's reason are passed on; anything else is generic. */
export function failureMessage(failure: Flow['failure'], jobId: string): string {
  const generic = `The transcription failed unexpectedly. Try again; if it keeps failing, give the admin this reference: ${jobId}.`;
  if (!failure) return generic;
  if (failure.Error === 'TranscribeFailed') return `Amazon Transcribe could not process this audio: ${String(failure.Cause ?? 'no reason given').slice(0, 300)}`;
  try {
    const cause = JSON.parse(failure.Cause ?? '{}') as { errorType?: string; errorMessage?: string };
    if (cause.errorType === 'UserError' && cause.errorMessage) return cause.errorMessage.slice(0, 500);
  } catch {
    /* not JSON: generic */
  }
  return generic;
}

export async function failStep(input: Flow, io: PipelineIO): Promise<Flow> {
  // If this job was doing the shared work, free it so the next request can try again.
  if (input.outcome === 'claimed' && input.transcriptKey) await io.failWork(input.transcriptKey, input.jobId);
  await io.updateJob(input.jobId, { status: 'failed', error: failureMessage(input.failure, input.jobId), expiresAt: expiresAt('job', io.nowMs()) });
  return input;
}
