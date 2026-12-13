import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audioS3Key, transcriptKey, transcriptS3Key } from '../lambda/shared/cache-keys';
import { mediaFormat } from '../lambda/shared/media';
import { claimWork, type LeaseStore, type WorkItem } from '../lambda/shared/single-flight';
import { canonicalLanguage, transcribeJobName } from '../lambda/shared/transcribe-params';
import { addMeter, checkOtherStep, claimStep, ENGINE, failStep, failureMessage, fetchStep, finishStep, ingestStep, LEASE_SECONDS, MAX_AUDIO_BYTES, resolveStep } from '../lambda/pipeline/steps';
import type { Flow, PipelineIO } from '../lambda/pipeline/types';
import { UserError } from '../../src/errors';

const SHA = 'a'.repeat(64);
const NOW = 1_800_000_000_000;

/** A pretend world: DynamoDB (two tables), S3, the network. Records what was done. */
function world(over: Partial<PipelineIO> = {}) {
  const items = new Map<string, Record<string, unknown>>();
  const jobs = new Map<string, Record<string, unknown>>();
  const s3 = new Map<string, string>();
  const calls: string[] = [];
  let now = NOW;
  const leases: LeaseStore = {
    async tryClaim(key, owner, nowSec, lease, refresh) {
      const it = items.get(key) as WorkItem | undefined;
      const free = !it || (refresh ? it.status !== 'running' || (it.leaseUntil ?? 0) < nowSec : it.status === 'failed' || (it.status === 'running' && (it.leaseUntil ?? 0) < nowSec) || (it.status === 'done' && (it.expiresAt ?? Infinity) < nowSec));
      if (!free) return false;
      items.set(key, { ...(it ?? {}), artifactKey: key, status: 'running', owner, leaseUntil: lease });
      return true;
    },
    async get(key) {
      return (items.get(key) as WorkItem | undefined) ?? null;
    },
  };
  const io: PipelineIO = {
    nowMs: () => now,
    getItem: async (k) => {
      const it = items.get(k);
      return it && !(typeof it.expiresAt === 'number' && it.expiresAt < Math.floor(now / 1000)) ? it : null;
    },
    putItem: async (i) => void items.set(String(i.artifactKey), i),
    updateJob: async (id, patch) => void jobs.set(id, { ...(jobs.get(id) ?? {}), ...patch }),
    leases,
    resolveSource: async () => (calls.push('resolve'), { kind: 'rss', audioUrl: 'https://cdn.example.org/ep1.mp3', episode: { title: 'Aflevering 1', show: 'S', published: null, durationSec: null, description: '', audioUrl: 'https://cdn.example.org/ep1.mp3', guid: null } }),
    headAudio: async () => ({ etag: '"e1"', length: 1000 }),
    s3Exists: async (k) => s3.has(k),
    downloadToS3: async (_u, key) => (calls.push('download'), s3.set(key, 'audio'), { sha256: SHA, bytes: 1000, contentType: 'audio/mpeg' }),
    s3Copy: async (f, t) => void s3.set(t, s3.get(f) ?? ''),
    s3Delete: async (k) => void s3.delete(k),
    s3GetText: async (k) => s3.get(k)!,
    s3PutJson: async (k, v) => void s3.set(k, JSON.stringify(v)),
    completeWork: async (key, owner, attrs) => {
      const it = items.get(key);
      if (!it || it.owner !== owner || it.status !== 'running') return false;
      items.set(key, { ...it, ...attrs, status: 'done' });
      return true;
    },
    failWork: async (key, owner) => {
      const it = items.get(key);
      if (it && it.owner === owner && it.status === 'running') items.set(key, { ...it, status: 'failed' });
    },
    ...over,
  };
  return { io, items, jobs, s3, calls, tick: (ms: number) => (now += ms) };
}

const start = (jobId: string, extra: Partial<Flow> = {}): Flow => ({ jobId, userId: 'u1', sourceUrl: 'https://example.org/feed.xml', language: 'nl', ...extra });

const RAW = JSON.stringify({
  results: {
    items: [
      { type: 'pronunciation', start_time: '0.0', end_time: '1.0', alternatives: [{ content: 'Hallo', confidence: '0.99' }] },
      { type: 'pronunciation', start_time: '1.2', end_time: '2.0', alternatives: [{ content: 'wereld', confidence: '0.95' }] },
    ],
    speaker_labels: { speakers: 1, segments: [{ items: [{ start_time: '0.0', speaker_label: 'spk_0' }, { start_time: '1.2', speaker_label: 'spk_0' }] }] },
  },
});

/** Runs resolve, fetch and claim, as the workflow does. */
async function upToClaim(w: ReturnType<typeof world>, jobId: string, extra: Partial<Flow> = {}) {
  let f = start(jobId, extra);
  f = await resolveStep(f, w.io);
  f = await fetchStep(f, w.io);
  return claimStep(f, w.io);
}

test('helpers: media formats, languages and job names', () => {
  assert.equal(mediaFormat('audio/mpeg', 'https://x/a'), 'mp3');
  assert.equal(mediaFormat('audio/MPEG; charset=x', 'https://x/a'), 'mp3');
  assert.equal(mediaFormat('application/octet-stream', 'https://x/a.M4A'), 'm4a', 'extension case does not matter');
  assert.equal(mediaFormat('application/octet-stream', 'https://x/a.m4a?x=1'), 'm4a');
  assert.equal(mediaFormat(undefined, 'https://x/a.flac'), 'flac');
  assert.equal(mediaFormat('text/plain', 'https://x/a'), null);
  assert.equal(canonicalLanguage('nl'), 'nl-NL');
  assert.equal(canonicalLanguage('NL-nl'), 'nl-NL');
  assert.equal(canonicalLanguage(undefined), 'auto');
  assert.equal(canonicalLanguage(' Auto '), 'auto');
  assert.throws(() => canonicalLanguage('xx'), UserError);
  assert.throws(() => canonicalLanguage('../etc'), /not supported/);
  assert.equal(transcribeJobName('11111111-2222-3333-4444-555555555555'), 'ps-11111111-2222-3333-4444-555555555555');
  assert.throws(() => transcribeJobName('a b'), /Bad job id/);
});

test('resolve: asks the source once, then answers from the one-hour cache', async () => {
  const w = world();
  const a = await resolveStep(start('job-0001'), w.io);
  assert.equal(a.audioUrl, 'https://cdn.example.org/ep1.mp3');
  assert.equal(a.episodeTitle, 'Aflevering 1');
  assert.equal(w.jobs.get('job-0001')!.episodeTitle, 'Aflevering 1');
  assert.equal(w.jobs.get('job-0001')!.status, 'downloading');
  const b = await resolveStep(start('job-0002'), w.io);
  assert.equal(b.audioUrl, a.audioUrl);
  assert.equal(w.calls.filter((c) => c === 'resolve').length, 1);
  // after an hour the resolution has expired
  w.tick(3601_000);
  await resolveStep(start('job-0003'), w.io);
  assert.equal(w.calls.filter((c) => c === 'resolve').length, 2);
  // refresh always asks again
  await resolveStep(start('job-0004', { refresh: true }), w.io);
  assert.equal(w.calls.filter((c) => c === 'resolve').length, 3);
});

test('fetch: downloads once; the same address with the same ETag and size is not downloaded again', async () => {
  const w = world();
  const f1 = await fetchStep({ ...start('job-0001'), audioUrl: 'https://cdn.example.org/ep1.mp3' }, w.io);
  assert.equal(f1.audioS3Key, audioS3Key(SHA, 'mp3'));
  assert.equal(f1.mediaFormat, 'mp3');
  assert.ok(w.s3.has(f1.audioS3Key!));
  assert.ok(![...w.s3.keys()].some((k) => k.startsWith('tmp/')), 'the scratch copy is removed');
  const f2 = await fetchStep({ ...start('job-0002'), audioUrl: 'https://cdn.example.org/ep1.mp3' }, w.io);
  assert.equal(f2.audioSha256, SHA);
  assert.equal(w.calls.filter((c) => c === 'download').length, 1);
});

test('fetch: a changed ETag, a missing object, or refresh downloads again', async () => {
  let etag = '"e1"';
  const w = world({ headAudio: async () => ({ etag, length: 1000 }) });
  const base = { ...start('job-0001'), audioUrl: 'https://cdn.example.org/ep1.mp3' };
  const downloads = () => w.calls.filter((c) => c === 'download').length;
  await fetchStep(base, w.io);
  assert.equal(downloads(), 1);
  await fetchStep({ ...base, jobId: 'job-0002' }, w.io);
  assert.equal(downloads(), 1, 'same ETag and size: not downloaded again');

  etag = '"e2"';
  await fetchStep({ ...base, jobId: 'job-0003' }, w.io);
  assert.equal(downloads(), 2, 'the file changed on the server');

  w.s3.delete(audioS3Key(SHA, 'mp3'));
  await fetchStep({ ...base, jobId: 'job-0004' }, w.io);
  assert.equal(downloads(), 3, 'the stored object is gone (expired): downloaded again');

  await fetchStep({ ...base, jobId: 'job-0005', refresh: true }, w.io);
  assert.equal(downloads(), 4, 'refresh');
});

test('fetch: a server without an ETag is downloaded every time (nothing to compare)', async () => {
  const w = world({ headAudio: async () => ({}) });
  const base = { ...start('job-0001'), audioUrl: 'https://cdn.example.org/ep1.mp3' };
  await fetchStep(base, w.io);
  await fetchStep({ ...base, jobId: 'job-0002' }, w.io);
  assert.equal(w.calls.filter((c) => c === 'download').length, 2);
});

test('fetch: the same bytes from another address are stored once', async () => {
  const w = world();
  await fetchStep({ ...start('job-0001'), audioUrl: 'https://cdn.example.org/ep1.mp3' }, w.io);
  const before = [...w.s3.keys()].filter((k) => k.startsWith('audio/')).length;
  await fetchStep({ ...start('job-0002'), audioUrl: 'https://mirror.example.net/other.mp3' }, w.io);
  assert.equal([...w.s3.keys()].filter((k) => k.startsWith('audio/')).length, before);
});

test('fetch: too big, and not audio, are refused with a message and leave nothing behind', async () => {
  const big = world({ headAudio: async () => ({ etag: '"x"', length: MAX_AUDIO_BYTES + 1 }) });
  await assert.rejects(fetchStep({ ...start('j-000001'), audioUrl: 'https://cdn.example.org/a.mp3' }, big.io), /the limit is 400 MB/);
  assert.equal(big.calls.length, 0, 'refused before downloading');
  const text = world({ downloadToS3: async (_u, key) => (text.s3.set(key, 'x'), { sha256: SHA, bytes: 1, contentType: 'text/plain' }) });
  await assert.rejects(fetchStep({ ...start('j-000002'), audioUrl: 'https://cdn.example.org/page' }, text.io), (e: Error) => e instanceof UserError && /not one Amazon Transcribe accepts/.test(e.message));
  assert.equal(text.s3.size, 0);
});

test('claim: the first job does the work, and the keys follow the shared rules', async () => {
  const w = world();
  const f = await upToClaim(w, 'job-0001', { language: 'nl' });
  assert.equal(f.outcome, 'claimed');
  assert.equal(f.transcriptKey, transcriptKey({ audioSha256: SHA, engine: ENGINE, language: 'nl-NL' }));
  assert.equal(f.transcriptS3Key, transcriptS3Key({ audioSha256: SHA, engine: ENGINE, language: 'nl-NL' }));
  assert.equal(f.languageCode, 'nl-NL');
  assert.equal(f.transcribeJobName, 'ps-job-0001');
  assert.equal(f.rawOutputKey, 'tmp/transcribe/job-0001.json');
  assert.equal(w.jobs.get('job-0001')!.status, 'transcribing');
  assert.equal(w.items.get(f.transcriptKey!)!.owner, 'job-0001');
});

test('claim: "nl" and "nl-NL" share the work; "auto" is its own and sets no language code', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-0001', { language: 'nl' });
  const b = await upToClaim(w, 'job-0002', { language: 'nl-NL' });
  assert.equal(a.transcriptKey, b.transcriptKey);
  assert.equal(b.outcome, 'running');
  const c = await upToClaim(w, 'job-0003', { language: undefined });
  assert.equal(c.canonicalLanguage, 'auto');
  assert.equal(c.languageCode, undefined);
  assert.notEqual(c.transcriptKey, a.transcriptKey);
});

test('two people ask for the same new episode: one run is paid for, both end up with the transcript', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1', { userId: 'ann' });
  const b = await upToClaim(w, 'job-bbbb1', { userId: 'bob' });
  assert.deepEqual([a.outcome, b.outcome], ['claimed', 'running']);
  assert.equal(w.calls.filter((c) => c === 'download').length, 1, 'the audio was fetched once');

  // Bob checks while Ann's run is still going
  assert.equal((await checkOtherStep(b, w.io)).outcome, 'running');

  // Transcribe finishes for Ann
  w.s3.set(a.rawOutputKey!, RAW);
  const ingested = await ingestStep(a, w.io);
  assert.equal(ingested.ingested, true);
  const aDone = await finishStep(ingested, w.io);
  assert.equal(aDone.cost!.cacheHit, false);
  assert.ok(aDone.cost!.totalUsd > 0);
  assert.equal(aDone.cost!.lines.find((l) => l.service === 'transcribe')!.quantity, 15, 'billed at least 15 seconds');

  // Now Bob sees it is done and finishes from the cache
  const bNext = await checkOtherStep(b, w.io);
  assert.equal(bNext.outcome, 'done');
  const bDone = await finishStep(bNext, w.io);
  assert.equal(bDone.cost!.cacheHit, true);
  assert.equal(bDone.cost!.totalUsd, 0);
  assert.equal(bDone.cost!.savedUsd, aDone.cost!.totalUsd);

  assert.equal(w.jobs.get('job-aaaa1')!.transcriptId, w.jobs.get('job-bbbb1')!.transcriptId, 'both jobs point at the same shared transcript');
  assert.equal(w.jobs.get('job-bbbb1')!.status, 'ready');
});

test('a later request for finished work is a cache hit and costs nothing', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1');
  w.s3.set(a.rawOutputKey!, RAW);
  await finishStep(await ingestStep(a, w.io), w.io);
  const later = await upToClaim(w, 'job-cccc1');
  assert.equal(later.outcome, 'done');
  assert.equal(w.calls.filter((c) => c === 'download').length, 1);
  const done = await finishStep(later, w.io);
  assert.equal(done.cost!.cacheHit, true);
  assert.equal(w.jobs.get('job-cccc1')!.status, 'ready');
});

test('refresh redoes finished work but keeps the shared speaker names', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1');
  w.s3.set(a.rawOutputKey!, RAW);
  await finishStep(await ingestStep(a, w.io), w.io);
  w.items.get(a.transcriptKey!)!.speakerNames = { spk_0: 'Jan' };
  const again = await upToClaim(w, 'job-dddd1', { refresh: true });
  assert.equal(again.outcome, 'claimed');
  assert.deepEqual(w.items.get(a.transcriptKey!)!.speakerNames, { spk_0: 'Jan' });
});

test('a crashed run: after its lease the waiting job retries and takes over', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1');
  const b = await upToClaim(w, 'job-bbbb1');
  assert.equal((await checkOtherStep(b, w.io)).outcome, 'running');
  w.tick((LEASE_SECONDS + 5) * 1000);
  const next = await checkOtherStep(b, w.io);
  assert.equal(next.outcome, 'retry');
  const reclaimed = await claimStep(next, w.io);
  assert.equal(reclaimed.outcome, 'claimed');
  assert.equal(w.items.get(a.transcriptKey!)!.owner, 'job-bbbb1');
  // the old run, if it wakes up, can no longer finish the work
  w.s3.set(a.rawOutputKey!, RAW);
  assert.equal((await ingestStep(a, w.io)).ingested, false);
});

test('a run that lost the work pays nothing: it ends as a cache hit on whoever finished', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1');
  const b = await upToClaim(w, 'job-bbbb1');
  w.tick((LEASE_SECONDS + 5) * 1000);
  const bTake = await claimStep(await checkOtherStep(b, w.io), w.io);
  w.s3.set(bTake.rawOutputKey!, RAW);
  await finishStep(await ingestStep(bTake, w.io), w.io);
  w.s3.set(a.rawOutputKey!, RAW);
  const late = await finishStep(await ingestStep(a, w.io), w.io);
  assert.equal(late.cost!.cacheHit, true);
});

test('ingest: a result without speech is a clear error, not an empty transcript', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1');
  w.s3.set(a.rawOutputKey!, JSON.stringify({ results: { items: [] } }));
  await assert.rejects(ingestStep(a, w.io), /No speech was found/);
});

test('ingest: language "auto" takes the detected language; the transcript is stored under its key', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1', { language: undefined });
  w.s3.set(a.rawOutputKey!, RAW.replace('{"results":{', '{"results":{"language_code":"en-US",'));
  const r = await ingestStep(a, w.io);
  assert.equal(w.items.get(a.transcriptKey!)!.language, 'en-US');
  assert.ok(w.s3.has(a.transcriptS3Key!));
  assert.ok(!w.s3.has(a.rawOutputKey!), 'the raw output is removed');
  assert.equal(JSON.parse(w.s3.get(a.transcriptS3Key!)!).words.length, 2);
  assert.equal(r.durationSec, 2);
});

test('the cost record counts our own Lambda time', async () => {
  const w = world();
  let a = await upToClaim(w, 'job-aaaa1');
  a = addMeter(addMeter(a, 1024, 60_000), 256, 4000);
  w.s3.set(a.rawOutputKey!, RAW);
  const r = await ingestStep(a, w.io);
  const lambda = r.cost!.lines.find((l) => l.service === 'lambda')!;
  assert.equal(lambda.quantity, 60 + 1);
  assert.ok(r.cost!.lines.some((l) => l.service === 'lambda-requests'));
});

test('failure: our messages and Transcribe\'s reason reach the person; anything else is generic and carries the job reference', () => {
  assert.equal(failureMessage({ Error: 'UserError', Cause: JSON.stringify({ errorType: 'UserError', errorMessage: 'Download failed: cdn.example.org answered HTTP 403.' }) }, 'j'), 'Download failed: cdn.example.org answered HTTP 403.');
  assert.match(failureMessage({ Error: 'TranscribeFailed', Cause: 'The media format is not valid' }, 'j'), /Amazon Transcribe could not process this audio: The media format is not valid/);
  const generic = failureMessage({ Error: 'Error', Cause: JSON.stringify({ errorType: 'AccessDeniedException', errorMessage: 'arn:aws:s3:::secret-bucket denied' }) }, 'job-123');
  assert.ok(!/arn:|secret-bucket|AccessDenied/.test(generic));
  assert.match(generic, /job-123/);
  assert.match(failureMessage(undefined, 'job-9'), /job-9/);
  assert.match(failureMessage({ Error: 'x', Cause: '{not json' }, 'job-9'), /job-9/);
  assert.ok(failureMessage({ Error: 'TranscribeFailed', Cause: 'x'.repeat(5000) }, 'j').length < 400);
});

test('failStep marks the job failed, and frees the shared work only if this job held it', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1');
  const b = await upToClaim(w, 'job-bbbb1');
  await failStep({ ...b, failure: { Error: 'X' } }, w.io);
  assert.equal(w.jobs.get('job-bbbb1')!.status, 'failed');
  assert.equal(w.items.get(a.transcriptKey!)!.status, 'running', 'someone else\'s run is not touched');
  await failStep({ ...a, failure: { Error: 'X' } }, w.io);
  assert.equal(w.items.get(a.transcriptKey!)!.status, 'failed');
  // and the next request can take it
  assert.equal((await upToClaim(w, 'job-cccc1')).outcome, 'claimed');
});

test('a waiting run is the same logic as claimWork: nobody else gets the work while a live lease exists', async () => {
  const w = world();
  const a = await upToClaim(w, 'job-aaaa1');
  const r = await claimWork(w.io.leases, a.transcriptKey!, 'someone', { nowSec: Math.floor(NOW / 1000) + 10, leaseSeconds: 10, refresh: true });
  assert.equal(r.outcome, 'running');
});
