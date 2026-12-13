import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Transcript } from '../../src/types';
import type { Ctx } from '../lambda/mcp/auth';
import type { Deps } from '../lambda/mcp/deps';
import { checkSourceUrl, cleanSpeakerName, MAX_ACTIVE_JOBS, MAX_JOBS_PER_DAY, parseTime, runTool, TOOLS } from '../lambda/mcp/tools';
import type { WorkflowInput } from '../lambda/mcp/deps';
import type { AudioArtifact, JobItem, TranscriptArtifact } from '../lambda/shared/model';

const ME: Ctx = { userId: 'u-me', email: 'me@example.org' };
const OTHER: Ctx = { userId: 'u-other', email: 'other@example.org' };

const seg = (start: number, end: number, speaker: string, text: string, confidence = 0.95) => ({ start, end, speaker, text, confidence });
const TRANSCRIPT: Transcript = {
  language: 'nl',
  duration: 7200,
  model: 'amazon-transcribe',
  segments: [
    seg(0, 5, 'spk_0', 'Welkom bij de podcast.'),
    seg(5, 20, 'spk_3', 'Dank je wel, leuk om hier te zijn.'),
    seg(1230, 1250, 'spk_3', 'De begroting klopt niet helemaal.', 0.5),
    seg(1250, 1260, 'spk_0', 'Dat is een grote zaak.'),
    seg(3600, 3610, 'spk_3', 'Over de begroting later meer.'),
  ],
};
// Word timings, for audio: spk_3 speaks 1230-1245, spk_0 interrupts at 1245.
const WORDS_T: Transcript = {
  ...TRANSCRIPT,
  words: [
    ...Array.from({ length: 30 }, (_, i) => ({ start: 1230 + i * 0.5, end: 1230 + i * 0.5 + 0.4, text: `w${i}`, speaker: 'spk_3', confidence: 0.9 })),
    { start: 1245, end: 1245.4, text: 'precies', speaker: 'spk_0', confidence: 0.9 },
    { start: 1246, end: 1246.4, text: 'ja', speaker: 'spk_3', confidence: 0.9 },
  ],
};
const ART: TranscriptArtifact = { artifactKey: 't1', kind: 'transcript', createdAt: '2026-12-12T10:00:00Z', s3Key: 'transcripts/t1.json', language: 'nl', durationSec: 7200, engine: 'amazon-transcribe', episodeTitle: 'AD aan het woord in de ZAP.', totalCostUsd: 0.72, expiresAt: 1 };
const ART_AUDIO: TranscriptArtifact = { ...ART, artifactKey: 'a1', s3Key: 'transcripts/a1.json', audioS3Key: 'audio/abc.mp3' };
const JOB: JobItem = { jobId: 'j1', userId: ME.userId, createdAt: '2026-12-12T10:00:00Z', status: 'ready', sourceUrl: 'https://example.org/feed', transcriptId: 't1', expiresAt: 1 };

function fake(over: Partial<{ arts: TranscriptArtifact[]; jobs: JobItem[] }> = {}) {
  const arts = new Map((over.arts ?? [ART, ART_AUDIO]).map((a) => [a.artifactKey, { ...a }]));
  const jobs = new Map((over.jobs ?? [JOB]).map((j) => [j.jobId, j]));
  const saved: Record<string, string>[] = [];
  const started: WorkflowInput[] = [];
  const created: JobItem[] = [];
  const failed: string[] = [];
  const slots = new Map<string, number>();
  const audio = new Map<string, AudioArtifact>();
  const audioStarted: string[] = [];
  const audioFailed: string[] = [];
  const sourceThere = { value: true };
  let startAudioError: Error | null = null;
  const deps: Deps = {
    getJob: async (id) => jobs.get(id) ?? null,
    getTranscriptArtifact: async (id) => arts.get(id) ?? null,
    listTranscripts: async (limit) => [...arts.values()].slice(0, limit),
    loadTranscript: async (key) => {
      assert.ok(key.startsWith('transcripts/'));
      return key.includes('a1') ? WORDS_T : TRANSCRIPT;
    },
    saveSpeakerNames: async (id, names) => {
      saved.push(names);
      arts.get(id)!.speakerNames = names;
    },
    listActiveJobs: async (userId) => [...jobs.values()].filter((j) => j.userId === userId && ['queued', 'downloading', 'transcribing'].includes(j.status)),
    takeDailySlot: async (userId, day, max) => {
      const k = `${userId}#${day}`;
      const n = slots.get(k) ?? 0;
      if (n >= max) return false;
      slots.set(k, n + 1);
      return true;
    },
    createJob: async (job) => {
      created.push(job);
      jobs.set(job.jobId, job);
    },
    startWorkflow: async (input) => void started.push(input),
    markJobFailed: async (id) => void failed.push(id),
    getAudioArtifact: async (key) => audio.get(key) ?? null,
    sourceAudioExists: async () => sourceThere.value,
    claimAudio: async (item, staleBefore) => {
      const have = audio.get(item.artifactKey);
      if (have && !(have.status === 'failed' || (have.status === 'processing' && have.startedAt < staleBefore))) return { claimed: false, item: have };
      audio.set(item.artifactKey, item);
      return { claimed: true, item };
    },
    startAudio: async (key) => {
      if (startAudioError) throw startAudioError;
      audioStarted.push(key);
    },
    markAudioFailed: async (key, message) => {
      audioFailed.push(key);
      audio.get(key)!.status = 'failed';
      audio.get(key)!.error = message;
    },
    audioLink: async (s3Key, filename, seconds) => `https://bucket.s3.eu-west-1.amazonaws.com/${s3Key}?X-Amz-Expires=${seconds}&name=${filename}`,
  };
  return { deps, saved, arts, started, created, failed, jobs, audio, audioStarted, audioFailed, sourceThere, failStart: (e: Error) => void (startAudioError = e) };
}
const text = (r: { content: { text: string }[] }) => r.content[0].text;

const SRC = 'https://feeds.example.org/zap.xml';
const runningJob = (over: Partial<JobItem> = {}): JobItem => ({ ...JOB, jobId: `run-${Math.random()}`, status: 'transcribing', sourceUrl: SRC, language: 'nl-NL', transcriptId: undefined, ...over });

test('transcribe_podcast creates a job for the caller and starts the workflow with what was asked', async () => {
  const w = fake({ jobs: [] });
  const r = JSON.parse(text(await runTool(ME, 'transcribe_podcast', { source_url: SRC, episode: ' AD aan het woord ', language: 'nl' }, w.deps)));
  assert.equal(r.status, 'queued');
  assert.match(r.job_id, /^[0-9a-f-]{36}$/);
  assert.equal(w.created.length, 1);
  assert.deepEqual([w.created[0].userId, w.created[0].status, w.created[0].sourceUrl, w.created[0].episode, w.created[0].language], ['u-me', 'queued', SRC, 'AD aan het woord', 'nl-NL']);
  assert.ok(w.created[0].expiresAt > Date.now() / 1000);
  assert.equal(w.started[0].refresh, undefined);
  assert.deepEqual(w.started, [{ jobId: r.job_id, userId: 'u-me', sourceUrl: SRC, episode: 'AD aan het woord', language: 'nl-NL' }]);
  // the job id is the one the person can use with get_job
  assert.equal(JSON.parse(text(await runTool(ME, 'get_job', { job_id: r.job_id }, w.deps))).status, 'queued');
});

test('transcribe_podcast: language defaults to auto, and refresh is passed on only when asked', async () => {
  const w = fake({ jobs: [] });
  await runTool(ME, 'transcribe_podcast', { source_url: SRC }, w.deps);
  assert.equal(w.started[0].language, 'auto');
  await runTool(OTHER, 'transcribe_podcast', { source_url: SRC, refresh: true }, w.deps);
  assert.equal(w.started[1].refresh, true);
  await runTool(OTHER, 'transcribe_podcast', { source_url: 'https://feeds.example.org/other.xml', refresh: 'yes' }, w.deps);
  assert.equal(w.started[2].refresh, undefined, 'only a real true counts');
});

test('transcribe_podcast: asking again for the same running request gives the same job', async () => {
  const running = runningJob({ jobId: 'running-1' });
  const w = fake({ jobs: [running] });
  for (const same of [{ source_url: SRC, language: 'nl' }, { source_url: 'http://FEEDS.example.org/zap.xml#x', language: 'nl-NL' }]) {
    const r = JSON.parse(text(await runTool(ME, 'transcribe_podcast', same, w.deps)));
    assert.equal(r.job_id, 'running-1');
    assert.match(r.note, /already have this transcription running/);
  }
  assert.equal(w.created.length + w.started.length, 0);
  // another episode of the same feed, another language, or another person is a different request
  await runTool(ME, 'transcribe_podcast', { source_url: SRC, language: 'nl', episode: 'twee' }, w.deps);
  await runTool(ME, 'transcribe_podcast', { source_url: SRC, language: 'en' }, w.deps);
  await runTool(OTHER, 'transcribe_podcast', { source_url: SRC, language: 'nl' }, w.deps);
  assert.equal(w.started.length, 3);
});

test('transcribe_podcast: a person can have at most three running, each costing real money', async () => {
  assert.equal(MAX_ACTIVE_JOBS, 3);
  const w = fake({ jobs: [1, 2, 3].map((i) => runningJob({ jobId: `r-${i}`, sourceUrl: `https://feeds.example.org/${i}.xml` })) });
  const r = await runTool(ME, 'transcribe_podcast', { source_url: SRC }, w.deps);
  assert.equal(r.isError, true);
  assert.match(text(r), /already have 3 transcriptions running/);
  assert.equal(w.started.length, 0);
  // someone else is not held back by it, and finished jobs do not count
  assert.equal((await runTool(OTHER, 'transcribe_podcast', { source_url: SRC }, w.deps)).isError, undefined);
  const w2 = fake({ jobs: [1, 2, 3].map((i) => runningJob({ jobId: `r-${i}`, status: 'ready', sourceUrl: `https://feeds.example.org/${i}.xml` })) });
  assert.equal((await runTool(ME, 'transcribe_podcast', { source_url: SRC }, w2.deps)).isError, undefined);
});

test('transcribe_podcast: a person gets a fixed number of new transcriptions per day, however they vary the request', async () => {
  const w = fake({ jobs: [] });
  const asked = async (i: number) => runTool(ME, 'transcribe_podcast', { source_url: SRC, language: 'nl', refresh: true, episode: `ep ${i}` }, w.deps);
  for (let i = 0; i < MAX_JOBS_PER_DAY; i++) {
    const r = await asked(i);
    assert.equal(r.isError, undefined, `request ${i}`);
    // finished, so the limit on running jobs is not what stops the next one
    for (const j of w.jobs.values()) j.status = 'ready';
  }
  const over = await asked(99);
  assert.equal(over.isError, true);
  assert.match(text(over), /daily limit/);
  assert.equal(w.started.length, MAX_JOBS_PER_DAY);
  // the day's count is per person
  assert.equal((await runTool(OTHER, 'transcribe_podcast', { source_url: SRC }, w.deps)).isError, undefined);
});

test('transcribe_podcast: asking again for a running request does not use up a daily slot', async () => {
  const w = fake({ jobs: [runningJob({ jobId: 'again' })] });
  for (let i = 0; i < MAX_JOBS_PER_DAY + 3; i++) await runTool(ME, 'transcribe_podcast', { source_url: SRC, language: 'nl' }, w.deps);
  assert.equal(w.started.length, 0);
});

test('transcribe_podcast refuses addresses that cannot work or must not be fetched, and says why', async () => {
  const w = fake({ jobs: [] });
  const cases: [string, RegExp][] = [
    ['not a url', /web address/],
    ['file:///etc/passwd', /Only http and https/],
    ['ftp://example.org/a.mp3', /Only http and https/],
    ['https://user:pw@example.org/feed', /username or password/],
    ['https://open.spotify.com/episode/abc', /Spotify links are not supported/],
    ['https://spotify.com/x', /Spotify/],
    ['http://169.254.169.254/latest/meta-data/', /not a public web server/],
    ['http://127.0.0.1:8080/feed', /not a public web server/],
    ['http://[::1]/feed', /not a public web server/],
    ['http://localhost/feed', /not a public web server/],
    ['https://example.org/' + 'a'.repeat(2100), /too long/],
  ];
  for (const [url, why] of cases) {
    const r = await runTool(ME, 'transcribe_podcast', { source_url: url }, w.deps);
    assert.equal(r.isError, true, url);
    assert.match(text(r), why, url);
  }
  assert.equal(w.created.length + w.started.length, 0, 'nothing was started for any of them');
  assert.doesNotThrow(() => checkSourceUrl('https://feeds.example.org/zap.xml'));
  assert.doesNotThrow(() => checkSourceUrl('http://8.8.8.8/a.mp3'));
});

test('transcribe_podcast explains an unsupported language and a missing address', async () => {
  const w = fake({ jobs: [] });
  const lang = await runTool(ME, 'transcribe_podcast', { source_url: SRC, language: 'klingon' }, w.deps);
  assert.equal(lang.isError, true);
  assert.match(text(lang), /Language "klingon" is not supported. Use one of: auto, nl/);
  assert.match(text(await runTool(ME, 'transcribe_podcast', {}, w.deps)), /source_url is required/);
  assert.equal(w.created.length, 0);
  const long = await runTool(ME, 'transcribe_podcast', { source_url: SRC, episode: 'x'.repeat(300) }, w.deps);
  assert.match(text(long), /episode is too long/);
});

test('transcribe_podcast: if the workflow cannot be started, the job is marked failed and the caller is told, without internals', async () => {
  const w = fake({ jobs: [] });
  w.deps.startWorkflow = async () => {
    throw new Error('AccessDenied: arn:aws:states:eu-west-1:123456789012:stateMachine:x');
  };
  const r = await runTool(ME, 'transcribe_podcast', { source_url: SRC }, w.deps);
  assert.equal(r.isError, true);
  assert.ok(!/arn:|AccessDenied|123456789012/.test(text(r)));
  assert.deepEqual(w.failed, [w.created[0].jobId]);
});

test('every tool is well formed, read tools say so, and none deletes anything', () => {
  const names = TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of TOOLS) {
    const schema = t.inputSchema as { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    assert.equal(schema.type, 'object', t.name);
    assert.equal(schema.additionalProperties, false, t.name);
    for (const r of schema.required) assert.ok(r in schema.properties, `${t.name}.${r}`);
    assert.ok(t.description.length > 30, t.name);
    assert.ok(!/delete|remove/i.test(t.name), t.name);
    assert.equal((t.annotations as { destructiveHint?: boolean }).destructiveHint ?? false, false, t.name);
  }
  assert.deepEqual(TOOLS.filter((t) => (t.annotations as { readOnlyHint?: boolean }).readOnlyHint).map((t) => t.name).sort(), ['get_audio', 'get_job', 'get_transcript', 'list_transcripts', 'search_transcript']);
  const start = TOOLS.find((t) => t.name === 'transcribe_podcast')!;
  assert.equal((start.annotations as { openWorldHint: boolean }).openWorldHint, true, 'it fetches outside addresses');
  assert.match(start.description, /Spotify links are not supported/);
  assert.match(start.description, /\$0\.36 per hour/);
});

test('get_job shows your own job, including the transcript id; someone else\'s looks like a missing one', async () => {
  const { deps } = fake();
  const mine = JSON.parse(text(await runTool(ME, 'get_job', { job_id: 'j1' }, deps)));
  assert.equal(mine.status, 'ready');
  assert.equal(mine.transcript_id, 't1');
  const theirs = await runTool(OTHER, 'get_job', { job_id: 'j1' }, deps);
  const missing = await runTool(OTHER, 'get_job', { job_id: 'nope' }, deps);
  assert.equal(theirs.isError, true);
  assert.equal(text(theirs), text(missing), 'no difference between "not yours" and "not there"');
});

test('list_transcripts lists shared transcripts and filters by title', async () => {
  const { deps } = fake({ arts: [ART, { ...ART, artifactKey: 't2', episodeTitle: 'Andere aflevering' }] });
  assert.equal(JSON.parse(text(await runTool(ME, 'list_transcripts', {}, deps))).length, 2);
  const hit = JSON.parse(text(await runTool(ME, 'list_transcripts', { query: 'zap' }, deps)));
  assert.deepEqual(hit.map((t: { transcript_id: string }) => t.transcript_id), ['t1']);
  assert.equal(hit[0].duration, '02:00:00');
  assert.match(text(await runTool(ME, 'list_transcripts', { query: 'xyz' }, deps)), /No transcripts yet with "xyz"/);
});

test('get_transcript returns timestamped, speaker-labelled lines, in a range, flagging unsure passages', async () => {
  const { deps } = fake();
  const all = text(await runTool(ME, 'get_transcript', { transcript_id: 't1' }, deps));
  assert.match(all, /^\[00:00:00\] spk_0: Welkom bij de podcast\./);
  const range = text(await runTool(ME, 'get_transcript', { transcript_id: 't1', from: '00:20:00', to: '00:21:00' }, deps));
  assert.equal(range.split('\n').length, 2);
  assert.ok(range.includes('De begroting klopt niet helemaal. [unsure]'));
  assert.ok(!range.includes('Welkom'));
  assert.match(text(await runTool(ME, 'get_transcript', { transcript_id: 't1', from: '05:00:00' }, deps)), /No speech in that range.*02:00:00 long/);
  assert.equal((await runTool(ME, 'get_transcript', { transcript_id: 't1', from: '10:00', to: '05:00' }, deps)).isError, true);
});

test('get_transcript uses shared speaker names and filters by label or name', async () => {
  const { deps } = fake();
  await runTool(ME, 'set_speaker_names', { transcript_id: 't1', names: { spk_3: 'Martijn Merks' } }, deps);
  const named = text(await runTool(ME, 'get_transcript', { transcript_id: 't1', speaker: 'martijn merks' }, deps));
  assert.equal(named.split('\n').length, 3);
  assert.ok(named.split('\n').every((l) => l.includes('Martijn Merks:')));
  assert.equal(text(await runTool(ME, 'get_transcript', { transcript_id: 't1', speaker: 'spk_3' }, deps)), named);
  const bad = await runTool(ME, 'get_transcript', { transcript_id: 't1', speaker: 'Niemand' }, deps);
  assert.equal(bad.isError, true);
  assert.match(text(bad), /No speaker "Niemand"/);
});

test('a long answer is cut at a line and says where to continue', async () => {
  const many: Transcript = { ...TRANSCRIPT, segments: Array.from({ length: 3000 }, (_, i) => seg(i * 10, i * 10 + 9, 'spk_0', 'x'.repeat(40) + i)) };
  const { deps } = fake();
  deps.loadTranscript = async () => many;
  const out = text(await runTool(ME, 'get_transcript', { transcript_id: 't1' }, deps));
  assert.ok(out.length <= 62_000);
  assert.match(out, /\[cut here: continue with from=\d\d:\d\d:\d\d\]$/);
});

test('search_transcript finds lines with timestamps, case-insensitive, and caps the number', async () => {
  const { deps } = fake();
  const r = text(await runTool(ME, 'search_transcript', { transcript_id: 't1', query: 'BEGROTING' }, deps));
  assert.match(r, /^2 matches:/);
  assert.ok(r.includes('[00:20:30] spk_3: De begroting klopt niet helemaal. [unsure]'));
  assert.match(text(await runTool(ME, 'search_transcript', { transcript_id: 't1', query: 'zzz' }, deps)), /is not said/);
  assert.equal((await runTool(ME, 'search_transcript', { transcript_id: 't1', query: 'a' }, deps)).isError, true);
  const many: Transcript = { ...TRANSCRIPT, segments: Array.from({ length: 100 }, (_, i) => seg(i, i + 1, 'spk_0', 'hit ' + i)) };
  deps.loadTranscript = async () => many;
  assert.match(text(await runTool(ME, 'search_transcript', { transcript_id: 't1', query: 'hit' }, deps)), /^100 matches \(first 25 shown\)/);
});

test('set_speaker_names saves shared names, merges, removes with an empty name, and refuses odd input', async () => {
  const { deps, saved, arts } = fake();
  await runTool(ME, 'set_speaker_names', { transcript_id: 't1', names: { spk_3: '  Martijn   Merks ' } }, deps);
  await runTool(OTHER, 'set_speaker_names', { transcript_id: 't1', names: { spk_0: 'Presentator' } }, deps); // shared: anyone in the group
  assert.deepEqual(arts.get('t1')!.speakerNames, { spk_3: 'Martijn Merks', spk_0: 'Presentator' });
  await runTool(ME, 'set_speaker_names', { transcript_id: 't1', names: { spk_0: '' } }, deps);
  assert.deepEqual(saved.at(-1), { spk_3: 'Martijn Merks' });
  for (const names of [{ 'spk_3; drop': 'x' }, { speaker: 'x' }, { spk_3: 5 }, {}, [], 'x', null]) {
    const r = await runTool(ME, 'set_speaker_names', { transcript_id: 't1', names }, deps);
    assert.equal(r.isError, true, JSON.stringify(names));
  }
  assert.equal((await runTool(ME, 'set_speaker_names', { transcript_id: 'nope', names: { spk_1: 'A' } }, deps)).isError, true);
});

test('names lose control and direction characters and are shortened', () => {
  assert.equal(cleanSpeakerName('Jan\u202Eevil'), 'Janevil');
  assert.equal(cleanSpeakerName('<b>Jan</b>\n\tJansen'), 'bJan/b Jansen');
  assert.equal(cleanSpeakerName('x'.repeat(200)).length, 60);
});

test('times are read as HH:MM:SS, MM:SS or seconds; anything else is refused', () => {
  assert.equal(parseTime('01:02:03', 'from'), 3723);
  assert.equal(parseTime('20:00', 'from'), 1200);
  assert.equal(parseTime('90', 'from'), 90);
  assert.equal(parseTime('12.5', 'from'), 12.5);
  for (const bad of ['', 'abc', '1:2:3:4', '-5', '10:aa']) assert.throws(() => parseTime(bad, 'from'), /from must look like/, bad);
});

test('unknown tools and storage failures do not leak internals', async () => {
  const { deps } = fake();
  assert.equal(text(await runTool(ME, 'drop_tables', {}, deps)), 'Unknown tool.');
  deps.getJob = async () => {
    throw new Error('AccessDeniedException: arn:aws:dynamodb:eu-west-1:123456789012:table/PodcastSummarizerJobs');
  };
  const r = await runTool(ME, 'get_job', { job_id: 'j1' }, deps);
  assert.equal(r.isError, true);
  assert.ok(!/arn:|Denied|123456789012/.test(text(r)));
});

test('missing or wrong-typed arguments are explained', async () => {
  const { deps } = fake();
  for (const args of [{}, { job_id: '' }, { job_id: 5 }, { job_id: '   ' }]) {
    const r = await runTool(ME, 'get_job', args, deps);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), /job_id is required/);
  }
});

// ---------------------------------------------------------------- generated audio

const CLIP = { type: 'clip', from: '00:20:30', to: '00:20:44' };
const NARR = { type: 'narration', text: 'Een korte samenvatting.' };
const made = async (w: ReturnType<typeof fake>, args: Record<string, unknown> = {}, who = ME) =>
  runTool(who, 'create_audio', { transcript_id: 'a1', items: [NARR, CLIP], ...args }, w.deps);

test('create_audio plans the items, records them, and starts the audio Lambda once', async () => {
  const w = fake();
  const r = JSON.parse(text(await made(w, { brief: 'Een recap voor in de auto' })));
  assert.equal(r.status, 'processing');
  assert.match(r.audio_id, /^gen#[0-9a-f]{32}$/);
  assert.deepEqual(w.audioStarted, [r.audio_id]);
  const item = w.audio.get(r.audio_id)!;
  assert.equal(item.status, 'processing');
  assert.equal(item.voice, 'Laura', 'the transcript is Dutch');
  assert.deepEqual(item.steps, [{ type: 'narration', text: 'Een korte samenvatting.' }, { type: 'clip', start: 1230, end: 1243.9 }]);
  assert.equal(item.brief, 'Een recap voor in de auto');
  assert.equal(item.createdBy, 'u-me');
  assert.ok(item.expiresAt > Date.now() / 1000);
});

test('create_audio: the same request is the same audio, however it is written, and is not started twice', async () => {
  const w = fake();
  const a = JSON.parse(text(await made(w)));
  const b = JSON.parse(text(await made(w, { items: [{ text: ' Een   korte samenvatting. ', type: 'narration' }, { to: 1244, from: 1230.2, type: 'clip' }], voice: 'laura' })));
  assert.equal(b.audio_id, a.audio_id);
  assert.match(b.note, /already being made/);
  assert.equal(w.audioStarted.length, 1);
  // another person asking for it gets the same one, and a different voice or content is different audio
  assert.equal(JSON.parse(text(await made(w, {}, OTHER))).audio_id, a.audio_id);
  assert.notEqual(JSON.parse(text(await made(w, { voice: 'Lisa' }))).audio_id, a.audio_id);
  assert.notEqual(JSON.parse(text(await made(w, { items: [NARR] }))).audio_id, a.audio_id);
  // the brief is only a note: it does not make different audio
  assert.equal(JSON.parse(text(await made(w, { brief: 'anders' }))).audio_id, a.audio_id);
});

test('create_audio: finished audio is not made again, a failed or dead run is', async () => {
  const w = fake();
  const id = JSON.parse(text(await made(w))).audio_id as string;
  w.audio.get(id)!.status = 'ready';
  assert.match(text(await made(w)), /made before/);
  assert.equal(w.audioStarted.length, 1);
  w.audio.get(id)!.status = 'failed';
  await made(w);
  assert.equal(w.audioStarted.length, 2, 'after a failure it is tried again');
  w.audio.get(id)!.startedAt = Math.floor(Date.now() / 1000) - 3600;
  await made(w);
  assert.equal(w.audioStarted.length, 3, 'a run that never finished is replaced');
});

test('create_audio explains what cannot be done, and starts nothing', async () => {
  const w = fake();
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ transcript_id: 'nope' }, /No transcript with that id/],
    [{ items: [] }, /at least one/],
    [{ items: [{ type: 'clip', from: '00:20:30', to: '00:20:40', speaker: 'spk_0' }] }, /spk_0 says nothing/],
    [{ items: [{ type: 'clip', from: '00:20:30', to: '00:21:00', speaker: 'spk_3' }] }, /someone else speaks at 00:20:45/],
    [{ voice: 'Mallory' }, /not available/],
    [{ items: [{ type: 'clip', from: '00:50:00', to: '00:50:10' }] }, /no speech between/],
  ];
  for (const [over, why] of cases) {
    const r = await made(w, over);
    assert.equal(r.isError, true, JSON.stringify(over));
    assert.match(text(r), why);
  }
  assert.equal(w.audioStarted.length + w.audio.size, 0);
});

test('create_audio: when the source audio has expired, clips are refused but narration works', async () => {
  const w = fake();
  w.sourceThere.value = false;
  assert.match(text(await made(w)), /no longer stored \(it is kept 30 days\)/);
  assert.equal((await made(w, { items: [NARR] })).isError, undefined);
  // a transcript that never had its audio recorded behaves the same
  assert.match(text(await runTool(ME, 'create_audio', { transcript_id: 't1', items: [CLIP] }, w.deps)), /no longer stored/);
});

test('create_audio: ten new files per person per day, and asking again costs nothing', async () => {
  const w = fake();
  for (let i = 0; i < 10; i++) assert.equal((await made(w, { items: [{ type: 'narration', text: `Tekst ${i}` }] })).isError, undefined);
  const over = await made(w, { items: [{ type: 'narration', text: 'Elfde' }] });
  assert.equal(over.isError, true);
  assert.match(text(over), /daily limit/);
  // the same as an earlier one is still answered (it is not a new file), and another person has their own count
  assert.match(text(await made(w, { items: [{ type: 'narration', text: 'Tekst 3' }] })), /already being made/);
  assert.equal((await made(w, { items: [{ type: 'narration', text: 'Elfde' }] }, OTHER)).isError, undefined);
});

test('create_audio: if the Lambda cannot be started the audio is marked failed and the caller gets no internals', async () => {
  const w = fake();
  w.failStart(new Error('AccessDenied: arn:aws:lambda:eu-west-1:123456789012:function:x'));
  const r = await made(w);
  assert.equal(r.isError, true);
  assert.ok(!/arn:|AccessDenied|123456789012/.test(text(r)));
  assert.equal(w.audioFailed.length, 1);
  // and a retry after the problem is gone works
  w.failStart(null as unknown as Error);
  assert.equal((await made(w)).isError, undefined);
});

test('get_audio: processing, failed, dead, and ready with an https link that lasts 15 minutes', async () => {
  const w = fake();
  const id = JSON.parse(text(await made(w, { brief: 'recap' }))).audio_id as string;
  assert.equal(JSON.parse(text(await runTool(ME, 'get_audio', { audio_id: id }, w.deps))).status, 'processing');
  const item = w.audio.get(id)!;
  item.status = 'ready';
  item.s3Key = `generated/${id.slice(4)}.mp3`;
  item.durationSec = 125;
  item.bytes = 1048576 * 1.5;
  item.cost = { estimate: true, currency: 'USD', priceTable: 'x', cacheHit: false, lines: [], totalUsd: 0.0123, savedUsd: 0 };
  const ready = JSON.parse(text(await runTool(OTHER, 'get_audio', { audio_id: id }, w.deps)));
  assert.equal(ready.status, 'ready');
  assert.match(ready.download_url, /^https:\/\/[^ ]+generated\/[0-9a-f]{32}\.mp3\?X-Amz-Expires=900/);
  assert.equal(ready.link_valid_for, '15 minutes');
  assert.equal(ready.length, '00:02:05');
  assert.equal(ready.megabytes, 1.5);
  assert.equal(ready.cost_usd, 0.0123);
  assert.equal(ready.brief, 'recap');
  assert.ok(!('createdBy' in ready) && !JSON.stringify(ready).includes('u-me'), 'who asked first is not shown');
  item.status = 'failed';
  item.error = 'Nope.';
  assert.deepEqual(JSON.parse(text(await runTool(ME, 'get_audio', { audio_id: id }, w.deps))), { audio_id: id, status: 'failed', error: 'Nope.' });
  item.status = 'processing';
  item.startedAt = Math.floor(Date.now() / 1000) - 3600;
  assert.match(text(await runTool(ME, 'get_audio', { audio_id: id }, w.deps)), /took too long/);
});

test('get_audio refuses ids that are not ours, and never links outside the generated prefix', async () => {
  const w = fake();
  for (const bad of ['gen#zz', '../etc/passwd', 'gen#' + 'a'.repeat(31), 't1', 'gen#0123456789abcdef0123456789abcdef']) {
    const r = await runTool(ME, 'get_audio', { audio_id: bad }, w.deps);
    assert.equal(r.isError, true, bad);
    assert.match(text(r), /No audio with that id/);
  }
});

test('the audio tools are described for Claude: how to use them, limits, cost', () => {
  const create = TOOLS.find((t) => t.name === 'create_audio')!;
  assert.match(create.description, /You choose the clips and write the narration/);
  assert.match(create.description, /30 days/);
  assert.match(create.description, /1\.6 cents per thousand characters/);
  assert.equal((create.annotations as { readOnlyHint: boolean }).readOnlyHint, false);
  assert.equal((create.annotations as { destructiveHint: boolean }).destructiveHint, false);
  assert.equal((TOOLS.find((t) => t.name === 'get_audio')!.annotations as { readOnlyHint: boolean }).readOnlyHint, true);
});
