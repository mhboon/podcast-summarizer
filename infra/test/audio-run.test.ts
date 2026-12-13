import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UserError } from '../../src/errors';
import { makeAudio, type AudioIO } from '../lambda/audio/run';
import * as ff from '../lambda/audio/ffmpeg';
import { generatedS3Key } from '../lambda/shared/cache-keys';
import type { AudioArtifact, CostRecord, TranscriptArtifact } from '../lambda/shared/model';

process.env.FFMPEG_PATH ??= 'ffmpeg';
const haveFfmpeg = (() => {
  try {
    execFileSync(process.env.FFMPEG_PATH!, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const opts = { skip: haveFfmpeg ? false : 'ffmpeg is not installed here' };

const KEY = 'gen#0123456789abcdef0123456789abcdef';
const work = mkdtempSync(path.join(tmpdir(), 'audio-test-'));
const tone = (file: string, seconds: number, hz: number) =>
  execFileSync(process.env.FFMPEG_PATH!, ['-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100`, '-t', String(seconds), '-ac', '2', '-c:a', 'libmp3lame', file]);

function setup(steps: AudioArtifact['steps'], over: { audioKey?: string | null; synthFails?: boolean } = {}) {
  const source = path.join(work, 'source.mp3');
  const speech = path.join(work, 'speech.mp3');
  if (!existsSync(source)) tone(source, 60, 440);
  if (!existsSync(speech)) tone(speech, 2, 880);
  const item: AudioArtifact = { artifactKey: KEY, kind: 'audio', status: 'processing', createdAt: 'x', startedAt: 1, transcriptId: 't1', voice: 'Laura', steps, createdBy: 'u', expiresAt: 9e9 };
  const log = { synth: [] as { text: string; voice: string }[], uploaded: [] as { key: string; bytes: number }[], ready: null as null | { s3Key: string; durationSec: number; bytes: number; cost: CostRecord }, failed: null as null | string, downloads: 0 };
  const art: TranscriptArtifact = { artifactKey: 't1', kind: 'transcript', createdAt: 'x', s3Key: 'transcripts/t1.json', language: 'nl-NL', durationSec: 60, engine: 'x', ...(over.audioKey === null ? {} : { audioS3Key: over.audioKey ?? 'audio/abc.mp3' }), expiresAt: 9e9 };
  const io: AudioIO = {
    nowMs: () => Date.now(),
    getAudio: async () => item,
    getTranscript: async () => art,
    downloadSource: async (_k, file) => {
      log.downloads++;
      copyFileSync(source, file);
    },
    synthesize: async (text, voice) => {
      log.synth.push({ text, voice });
      if (over.synthFails) throw new Error('ThrottlingException: arn:aws:polly:eu-west-1:123456789012 secret detail');
      return readFileSync(speech);
    },
    upload: async (key, file) => {
      const bytes = readFileSync(file).length;
      log.uploaded.push({ key, bytes });
      copyFileSync(file, path.join(work, 'out.mp3'));
      return bytes;
    },
    markReady: async (_k, patch) => void (log.ready = patch),
    markFailed: async (_k, message) => void (log.failed = message),
  };
  return { io, log, item };
}

test('clips and narration become one MP3 of the right length, with a short pause between parts', opts, async () => {
  const w = setup([{ type: 'narration', text: 'Welkom.' }, { type: 'clip', start: 10, end: 15 }, { type: 'clip', start: 30, end: 33.5 }]);
  await makeAudio(w.io, KEY, generatedS3Key, 1024);
  assert.equal(w.log.failed, null);
  assert.ok(w.log.ready, 'marked ready');
  assert.equal(w.log.ready!.s3Key, `generated/${KEY.slice(4)}.mp3`);
  assert.equal(w.log.uploaded[0].key, w.log.ready!.s3Key);
  // 2 s speech + 5 s + 3.5 s + two 0.4 s pauses = 11.3 s
  const real = await ff.durationOf(path.join(work, 'out.mp3'));
  assert.ok(Math.abs(real - 11.3) < 0.4, `length ${real}`);
  assert.equal(w.log.ready!.durationSec, Math.round(real));
  assert.equal(w.log.ready!.bytes, w.log.uploaded[0].bytes);
  assert.equal(w.log.downloads, 1, 'the source is fetched once, however many clips');
});

test('what was spoken is counted and costed, and the record says how', opts, async () => {
  const w = setup([{ type: 'narration', text: 'Eén zin.' }, { type: 'narration', text: 'Nog een zin.' }]);
  await makeAudio(w.io, KEY, generatedS3Key, 1024);
  assert.deepEqual(w.log.synth, [{ text: 'Eén zin.', voice: 'Laura' }, { text: 'Nog een zin.', voice: 'Laura' }]);
  const cost = w.log.ready!.cost;
  const polly = cost.lines.find((l) => l.service.includes('polly'));
  assert.equal(polly?.quantity, 'Eén zin.'.length + 'Nog een zin.'.length);
  assert.ok(cost.totalUsd > 0 && cost.cacheHit === false);
  assert.equal(w.log.downloads, 0, 'narration alone never touches the source audio');
});

test('long narration goes to Polly in pieces and comes back as one part', opts, async () => {
  const text = 'Dit is een zin van normale lengte die ergens over gaat. '.repeat(100).trim();
  const w = setup([{ type: 'narration', text }]);
  await makeAudio(w.io, KEY, generatedS3Key, 1024);
  assert.ok(w.log.synth.length >= 2 && w.log.synth.every((s) => s.text.length <= 2800));
  assert.equal(w.log.synth.map((s) => s.text).join(' '), text);
  assert.ok(w.log.ready);
});

test('a missing source audio fails with a message the person can act on', opts, async () => {
  const w = setup([{ type: 'clip', start: 1, end: 2 }], { audioKey: null });
  await makeAudio(w.io, KEY, generatedS3Key, 1024);
  assert.equal(w.log.ready, null);
  assert.match(w.log.failed!, /original audio of this episode is no longer stored/);
});

test('an unexpected failure is hidden from the person and the work files are removed', opts, async () => {
  const before = readdirSync(tmpdir()).filter((f) => f.startsWith('audio-') && !f.startsWith('audio-test-')).length;
  const w = setup([{ type: 'narration', text: 'Hallo.' }], { synthFails: true });
  const errors: string[] = [];
  const orig = console.error;
  console.error = (m: string) => void errors.push(m);
  try {
    await makeAudio(w.io, KEY, generatedS3Key, 1024);
  } finally {
    console.error = orig;
  }
  assert.ok(!/arn:|123456789012|Throttling/.test(w.log.failed!), w.log.failed!);
  assert.match(w.log.failed!, /could not be made/);
  assert.match(errors.join(''), /ThrottlingException/, 'the reason is in the log');
  assert.equal(readdirSync(tmpdir()).filter((f) => f.startsWith('audio-') && !f.startsWith('audio-test-')).length, before, 'no files left behind');
});

test('an item that is not being processed is left alone (a second start does nothing)', opts, async () => {
  const w = setup([{ type: 'narration', text: 'Hallo.' }]);
  w.item.status = 'ready';
  await makeAudio(w.io, KEY, generatedS3Key, 1024);
  assert.equal(w.log.synth.length + w.log.uploaded.length, 0);
  assert.equal(w.log.failed, null);
});

test('concat lists quote paths, so a name with a quote cannot add a line', () => {
  assert.equal(ff.concatList(["/tmp/a.mp3", "/tmp/it's.mp3"]), "file '/tmp/a.mp3'\nfile '/tmp/it'\\''s.mp3'\n");
  assert.ok(new UserError('x') instanceof Error);
});

test('cleanup', () => rmSync(work, { recursive: true, force: true }));
