import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audioKey, audioS3Key, generatedKey, generatedS3Key, normalizeSourceUrl, resolutionKey, transcriptKey, transcriptS3Key, vocabularyHash } from '../lambda/shared/cache-keys';
import { PREFIX } from '../lambda/shared/retention';

const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);

test('the same source gives the same key however it is written', () => {
  const k = resolutionKey('https://Example.org/feed.xml');
  for (const same of ['https://example.org:443/feed.xml', 'http://example.org/feed.xml', 'https://EXAMPLE.org/feed.xml#top', 'http://example.org:80/feed.xml']) assert.equal(resolutionKey(same), k, same);
  assert.notEqual(resolutionKey('https://example.org/feed.xml?x=1'), k);
  assert.notEqual(resolutionKey('https://example.org/other.xml'), k);
});

test('the episode selector is part of the key; "latest" is the default; case and spaces do not matter', () => {
  const u = 'https://example.org/feed.xml';
  assert.equal(resolutionKey(u), resolutionKey(u, 'latest'));
  assert.equal(resolutionKey(u, ' AD aan het woord '), resolutionKey(u, 'ad aan het woord'));
  assert.notEqual(resolutionKey(u, 'a'), resolutionKey(u, 'b'));
});

test('only http(s) URLs are keyed', () => {
  for (const bad of ['file:///etc/passwd', 'ftp://x/y', 'javascript:alert(1)']) assert.throws(() => normalizeSourceUrl(bad), /http/);
  assert.throws(() => normalizeSourceUrl('not a url'));
});

test('vocabulary: order, case and spacing do not change the hash; different terms do', () => {
  assert.equal(vocabularyHash(['Merks', 'Buijs']), vocabularyHash([' buijs', 'MERKS', 'merks']));
  assert.notEqual(vocabularyHash(['Merks']), vocabularyHash(['Merks', 'Buijs']));
  assert.equal(vocabularyHash(undefined), 'none');
  assert.equal(vocabularyHash(['', '  ']), 'none');
  assert.match(vocabularyHash(['x']), /^[0-9a-f]{8}$/);
});

test('a transcript is shared by audio, engine, language and vocabulary, and by nothing else', () => {
  const base = { audioSha256: SHA, engine: 'amazon-transcribe', language: 'nl', vocabulary: ['Merks'] };
  const k = transcriptKey(base);
  assert.equal(transcriptKey({ ...base, language: 'NL', vocabulary: ['merks'] }), k);
  for (const change of [{ audioSha256: SHA2 }, { engine: 'faster-whisper' }, { language: 'en' }, { vocabulary: ['Buijs'] }, { vocabulary: undefined }]) {
    assert.notEqual(transcriptKey({ ...base, ...change }), k, JSON.stringify(change));
  }
  assert.equal(transcriptKey({ audioSha256: SHA, engine: 'amazon-transcribe' }), transcriptKey({ audioSha256: SHA, engine: 'amazon-transcribe', language: 'auto' }));
});

test('keys refuse anything that is not a sha256, an engine name or a language', () => {
  for (const bad of ['', 'abc', 'A'.repeat(64), '../'.repeat(30), SHA + 'x']) assert.throws(() => audioKey(bad), /sha256/, bad);
  assert.throws(() => transcriptKey({ audioSha256: SHA, engine: 'a/b' }), /engine/);
  assert.throws(() => transcriptKey({ audioSha256: SHA, engine: 'x', language: '../etc' }), /language/);
});

test('S3 keys sit under their prefix and cannot escape it', () => {
  const s3 = transcriptS3Key({ audioSha256: SHA, engine: 'amazon-transcribe', language: 'nl', vocabulary: ['Merks'] });
  assert.ok(s3.startsWith(PREFIX.transcript));
  assert.match(s3, /^transcripts\/a{16}\/amazon-transcribe-nl-[0-9a-f]{8}\.json$/);
  assert.equal(audioS3Key(SHA, 'mp3'), `audio/${SHA}.mp3`);
  for (const bad of ['', 'mp3/../x', 'MP3', 'toolong']) assert.throws(() => audioS3Key(SHA, bad), /extension/, bad);
  assert.ok(!s3.includes('..'));
  const g = generatedKey('t1', [{ type: 'narration', text: 'hoi' }], 'Laura');
  assert.match(generatedS3Key(g), /^generated\/[0-9a-f]{32}\.mp3$/);
});

test('generated audio is keyed by the transcript, the exact items and the voice, not by key order', () => {
  const items = [{ type: 'clip' as const, from: '00:01:00', to: '00:01:10', speaker: 'spk_3' }, { type: 'narration' as const, text: 'Intro' }];
  const k = generatedKey('t1', items, 'Laura');
  assert.equal(generatedKey('t1', [{ speaker: 'spk_3', to: '00:01:10', from: '00:01:00', type: 'clip' }, { text: 'Intro', type: 'narration' }], 'Laura'), k);
  assert.notEqual(generatedKey('t2', items, 'Laura'), k);
  assert.notEqual(generatedKey('t1', items, 'Ruben'), k);
  assert.notEqual(generatedKey('t1', [...items].reverse(), 'Laura'), k);
  assert.notEqual(generatedKey('t1', [{ ...items[0], to: '00:01:11' }, items[1]], 'Laura'), k);
});
