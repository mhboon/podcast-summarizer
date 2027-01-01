import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
const ffmpeg = (...args: string[]) => execFileSync(process.env.FFMPEG_PATH!, ['-nostdin', '-loglevel', 'error', '-y', ...args]);

/** A stereo MP3 with a tone. The samples are made here: the ffmpeg of the layer has no tone generator. */
function tone(file: string, seconds: number, hz: number) {
  const rate = 44100;
  const data = Buffer.alloc(seconds * rate * 4);
  for (let i = 0; i < seconds * rate; i++) {
    const v = Math.round(4000 * Math.sin((2 * Math.PI * hz * i) / rate));
    data.writeInt16LE(v, i * 4);
    data.writeInt16LE(v, i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(2, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 4, 28);
  head.writeUInt16LE(4, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  writeFileSync(`${file}.wav`, Buffer.concat([head, data]));
  ffmpeg('-i', `${file}.wav`, '-c:a', 'libmp3lame', file);
}

/** The arguments ffmpeg gets, taken by a stand-in program, so this needs no real ffmpeg. */
async function argsOf(call: () => Promise<unknown>): Promise<string[]> {
  const fake = path.join(work, 'fake-ffmpeg');
  const seen = path.join(work, 'args');
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\necho 'time=00:00:01.00' >&2\n`);
  chmodSync(fake, 0o755);
  const real = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = fake;
  try {
    await call();
  } finally {
    process.env.FFMPEG_PATH = real;
  }
  return readFileSync(seen, 'utf8').trimEnd().split('\n');
}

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

test('every call that reads a file limits what ffmpeg may open, and takes one audio track', async () => {
  const calls: Record<string, { call: () => Promise<unknown>; formats: string; codecs: string }> = {
    cutClip: { call: () => ff.cutClip('/in', 1, 5, '/out.mp3'), formats: ff.FORMATS.join(','), codecs: ff.CODECS.join(',') },
    normalize: { call: () => ff.normalize('/in', '/out.mp3'), formats: ff.FORMATS.join(','), codecs: ff.CODECS.join(',') },
    durationOf: { call: () => ff.durationOf('/in'), formats: ff.FORMATS.join(','), codecs: ff.CODECS.join(',') },
    join: { call: () => ff.join('/in', '/out.mp3'), formats: 'concat,mp3', codecs: 'mp3float' },
  };
  for (const [name, c] of Object.entries(calls)) {
    const args = await argsOf(c.call);
    const input = args.indexOf('-i');
    assert.equal(args[input + 1], '/in', name);
    assert.equal(args.lastIndexOf('-i'), input, `${name}: one input`);
    // An option counts for the input that follows it, so it must come before -i.
    for (const [option, value] of [['-protocol_whitelist', 'file'], ['-format_whitelist', c.formats], ['-codec_whitelist', c.codecs]]) {
      const at = args.indexOf(option);
      assert.ok(at >= 0 && at < input, `${name}: ${option} before -i`);
      assert.equal(args[at + 1], value, `${name}: ${option}`);
    }
    const map = args.indexOf('-map');
    assert.ok(map > input && args[map + 1] === '0:a:0', `${name}: first audio track only`);
  }
});

test('the whitelists have audio only, and no format that points to other files', () => {
  for (const f of ['hls', 'dash', 'concat', 'lavfi', 'image2', 'mpegts']) assert.ok(!ff.FORMATS.includes(f), f);
  for (const c of ['magicyuv', 'h264', 'mjpeg', 'png', 'vp9']) assert.ok(!ff.CODECS.includes(c), c);
});

test('this ffmpeg knows every name in the whitelists (a wrong name would refuse good files)', opts, () => {
  const names = (kind: string) => new Set(execFileSync(process.env.FFMPEG_PATH!, ['-hide_banner', kind], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }).split('\n').flatMap((l) => (l.trim().split(/\s+/).slice(1, 3).join(',')).split(',')));
  const demuxers = names('-demuxers');
  const decoders = names('-decoders');
  for (const f of [...ff.FORMATS, 'concat']) assert.ok(demuxers.has(f), `format ${f}`);
  for (const c of ff.CODECS) assert.ok(decoders.has(c), `codec ${c}`);
});

test('an MP3 with cover art can be cut: the picture is left out', opts, async () => {
  const plain = path.join(work, 'plain.mp3');
  tone(plain, 10, 440);
  // ID3v2.3 tag with an APIC frame; the picture is not a valid one, since nothing should decode it
  const picture = Buffer.concat([Buffer.from('\0image/png\0\x03\0', 'latin1'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2000, 1)]);
  const frame = Buffer.alloc(10);
  frame.write('APIC', 0);
  frame.writeUInt32BE(picture.length, 4);
  const size = frame.length + picture.length;
  const tag = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 127, (size >> 14) & 127, (size >> 7) & 127, size & 127]);
  const withArt = path.join(work, 'art.mp3');
  writeFileSync(withArt, Buffer.concat([tag, frame, picture, readFileSync(plain)]));
  const out = path.join(work, 'art-clip.mp3');
  await ff.cutClip(withArt, 2, 6, out);
  assert.ok(Math.abs((await ff.durationOf(out)) - 4) < 0.2);
});

test('a playlist is refused, also when it points to a good local file', opts, async () => {
  const good = path.join(work, 'plain.mp3');
  tone(good, 10, 440);
  const playlist = path.join(work, 'playlist');
  writeFileSync(playlist, `#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n${good}\n#EXT-X-ENDLIST\n`);
  await assert.rejects(ff.cutClip(playlist, 1, 5, path.join(work, 'never.mp3')), /ffmpeg failed/);
  await assert.rejects(ff.normalize(playlist, path.join(work, 'never.mp3')), /ffmpeg failed/);
  await assert.rejects(ff.durationOf(playlist), /Could not read the length/);
});

test('concat lists quote paths, so a name with a quote cannot add a line', () => {
  assert.equal(ff.concatList(["/tmp/a.mp3", "/tmp/it's.mp3"]), "file '/tmp/a.mp3'\nfile '/tmp/it'\\''s.mp3'\n");
  assert.ok(new UserError('x') instanceof Error);
});

test('cleanup', () => rmSync(work, { recursive: true, force: true }));
