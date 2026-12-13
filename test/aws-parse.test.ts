import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTranscribeResult, speakerTotals } from '../src/transcribe/aws-parse';
import { formatTranscript } from '../src/types';

type It = { w: string; s: number; e: number; c?: number; spk?: string; punct?: boolean };

/** Builds a Transcribe-shaped result from a compact description. Includes fields the parser must not copy. */
function fixture(list: It[], diarize = true) {
  const items = list.map((i) =>
    i.punct
      ? { type: 'punctuation', alternatives: [{ content: i.w, confidence: '0.0' }] }
      : { type: 'pronunciation', start_time: String(i.s), end_time: String(i.e), alternatives: [{ content: i.w, confidence: String(i.c ?? 0.9) }] }
  );
  const labelled = list.filter((i) => !i.punct && i.spk);
  return {
    jobName: 'secret-job-name',
    accountId: '123456789012',
    results: {
      items,
      ...(diarize ? { speaker_labels: { speakers: 2, segments: [{ items: labelled.map((i) => ({ start_time: String(i.s), speaker_label: i.spk! })) }] } } : {}),
    },
  };
}

test('words, speakers and timings are read; punctuation attaches to the previous word', () => {
  const t = parseTranscribeResult(
    fixture([
      { w: 'Hallo', s: 0, e: 0.4, spk: 'spk_0' },
      { w: ',', s: 0, e: 0, punct: true },
      { w: 'welkom', s: 0.5, e: 1, spk: 'spk_0' },
      { w: 'dank', s: 1.2, e: 1.5, spk: 'spk_1' },
    ]),
    { language: 'nl' }
  );
  assert.deepEqual(t.words?.map((w) => [w.text, w.speaker, w.start]), [['Hallo,', 'spk_0', 0], ['welkom', 'spk_0', 0.5], ['dank', 'spk_1', 1.2]]);
  assert.equal(t.language, 'nl');
  assert.equal(t.duration, 1.5);
});

test('segments follow speaker turns and carry the mean confidence', () => {
  const t = parseTranscribeResult(
    fixture([
      { w: 'a', s: 0, e: 0.3, c: 1, spk: 'spk_0' },
      { w: 'b', s: 0.4, e: 0.7, c: 0.5, spk: 'spk_0' },
      { w: 'c', s: 0.8, e: 1.1, c: 0.9, spk: 'spk_1' },
    ]),
    { language: 'nl' }
  );
  assert.equal(t.segments.length, 2);
  assert.deepEqual([t.segments[0].speaker, t.segments[0].text, t.segments[0].confidence], ['spk_0', 'a b', 0.75]);
  assert.deepEqual([t.segments[1].speaker, t.segments[1].text], ['spk_1', 'c']);
});

test('a long pause starts a new segment for the same speaker', () => {
  const t = parseTranscribeResult(
    fixture([
      { w: 'een', s: 0, e: 0.3, spk: 'spk_0' },
      { w: 'twee', s: 5, e: 5.3, spk: 'spk_0' },
    ]),
    { language: 'nl' }
  );
  assert.equal(t.segments.length, 2);
});

test('a very long turn is split at a small pause, not mid-phrase', () => {
  const list: It[] = [];
  for (let i = 0; i < 100; i++) list.push({ w: `w${i}`, s: i, e: i + 0.5, spk: 'spk_0' }); // 0.5 s gaps
  const t = parseTranscribeResult(fixture(list), { language: 'nl', maxSegmentSeconds: 40 });
  assert.ok(t.segments.length >= 2 && t.segments.length <= 3, `got ${t.segments.length}`);
  for (const s of t.segments) assert.ok(s.end - s.start <= 81);
});

test('results without speaker labels still parse', () => {
  const t = parseTranscribeResult(fixture([{ w: 'hoi', s: 0, e: 0.3 }], false), { language: 'nl' });
  assert.equal(t.segments[0].speaker, undefined);
  assert.equal(t.words?.[0].speaker, undefined);
});

test('nothing outside words, times, speakers and confidence is copied (no account ID, no job name)', () => {
  const t = parseTranscribeResult(fixture([{ w: 'hoi', s: 0, e: 0.3, spk: 'spk_0' }]), { language: 'nl' });
  const json = JSON.stringify(t);
  assert.ok(!json.includes('123456789012') && !json.includes('secret-job-name'));
});

test('input that is not a Transcribe result is an actionable error', () => {
  assert.throws(() => parseTranscribeResult({ nope: 1 }, { language: 'nl' }), /not an Amazon Transcribe result/);
});

test('formatTranscript shows speakers, using names when given', () => {
  const t = parseTranscribeResult(
    fixture([
      { w: 'vraag', s: 0, e: 0.4, spk: 'spk_2' },
      { w: 'antwoord', s: 1, e: 1.5, spk: 'spk_3' },
    ]),
    { language: 'nl' }
  );
  assert.equal(formatTranscript(t.segments), '[00:00:00] spk_2: vraag\n[00:00:01] spk_3: antwoord\n');
  assert.equal(formatTranscript(t.segments, { spk_3: 'Martijn Merks' }), '[00:00:00] spk_2: vraag\n[00:00:01] Martijn Merks: antwoord\n');
});

test('speakerTotals ranks speakers by speaking time', () => {
  const t = parseTranscribeResult(
    fixture([
      { w: 'a', s: 0, e: 1, spk: 'spk_0' },
      { w: 'b', s: 1, e: 5, spk: 'spk_1' },
    ]),
    { language: 'nl' }
  );
  assert.deepEqual(speakerTotals(t.words ?? []).map((x) => x.speaker), ['spk_1', 'spk_0']);
});
