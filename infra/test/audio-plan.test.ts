import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Transcript, Word } from '../../src/types';
import { ALL_VOICES, AUDIO_LIMITS, checkVoice, cleanNarration, defaultVoice, planAudio, splitNarration, VOICES } from '../lambda/shared/audio-plan';

/** Words every half second from `start`, all by `speaker`. */
const run = (start: number, speaker: string, count: number, prefix = 'woord'): Word[] =>
  Array.from({ length: count }, (_, i) => ({ start: start + i * 0.5, end: start + i * 0.5 + 0.4, text: `${prefix}${i}`, speaker, confidence: 0.9 }));

const words: Word[] = [
  ...run(100, 'spk_1', 20), //          100.0 - 109.9
  ...run(110, 'spk_2', 2, 'ja'), //      110.0 - 110.9   a short interruption
  ...run(111, 'spk_1', 10), //           111.0 - 115.9
  ...run(200, 'spk_2', 30), //           200.0 - 214.9
];
const T: Transcript = { language: 'nl-NL', duration: 300, model: 'x', segments: [], words };
const NAMES = { spk_1: 'Martijn Merks' };

test('a clip is snapped outward to whole words, to the thousandth of a second', () => {
  const [s] = planAudio(T, {}, [{ type: 'clip', from: '00:01:41.3'.replace('.3', ''), to: 105 }], true);
  assert.deepEqual(s, { type: 'clip', start: 101, end: 104.9 });
  // from and to can be seconds, MM:SS or HH:MM:SS, as text or number
  const same = planAudio(T, {}, [{ type: 'clip', from: '1:41', to: '1:45' }, { type: 'clip', from: 101, to: 105 }, { type: 'clip', from: '00:01:41', to: '105' }], true);
  assert.deepEqual(same[0], same[1]);
  assert.deepEqual(same[1], same[2]);
});

test('with a speaker, the clip starts and ends on that speaker, by label or by name', () => {
  const [a] = planAudio(T, NAMES, [{ type: 'clip', from: 90, to: 109.99, speaker: 'spk_1' }], true);
  assert.deepEqual(a, { type: 'clip', start: 100, end: 109.9 });
  assert.deepEqual(planAudio(T, NAMES, [{ type: 'clip', from: 90, to: 109.99, speaker: 'martijn merks' }], true)[0], a);
});

test('with a speaker, someone else speaking in between is refused, and says where', () => {
  assert.throws(() => planAudio(T, NAMES, [{ type: 'clip', from: 100, to: 116, speaker: 'spk_1' }], true), /Item 1: someone else speaks at 00:01:50 \("ja0"\)/);
  assert.throws(() => planAudio(T, NAMES, [{ type: 'clip', from: 200, to: 210, speaker: 'spk_1' }], true), /spk_1 says nothing between/);
  assert.throws(() => planAudio(T, NAMES, [{ type: 'clip', from: 100, to: 105, speaker: 'Nobody' }], true), /no speaker "Nobody"/);
});

test('bad clips are refused with the item number and a reason', () => {
  const bad: [unknown, RegExp][] = [
    [[{ type: 'clip', from: 105, to: 100 }], /Item 1: to must be after from/],
    [[{ type: 'clip', from: 'soon', to: 100 }], /Item 1: from must look like/],
    [[{ type: 'clip', from: -1, to: 5 }], /Item 1: from must look like/],
    [[{ type: 'clip', from: 400, to: 410 }], /Item 1: from is after the end/],
    [[{ type: 'clip', from: 120, to: 130 }], /no speech between/],
    [[{ type: 'narration', text: 'ok' }, { type: 'clip', from: 100 }], /Item 2: to must look like/],
    [[{ type: 'sing', text: 'la' }], /Item 1: type must be/],
    [[null], /Item 1: type must be/],
    [[{ type: 'narration' }], /Item 1: a narration needs text/],
    [[{ type: 'narration', text: ' \n‮ ' }], /Item 1: the narration is empty/],
    [[], /at least one/],
    ['clip', /at least one/],
  ];
  for (const [items, why] of bad) assert.throws(() => planAudio(T, {}, items, true), why);
});

test('limits: items, clip length, total clip time, narration size', () => {
  const long: Transcript = { ...T, duration: 5000, words: run(0, 'spk_1', 8000) }; // 4000 s of speech
  assert.throws(() => planAudio(long, {}, Array.from({ length: AUDIO_LIMITS.items + 1 }, () => ({ type: 'narration', text: 'x' })), true), /At most 40 items/);
  assert.throws(() => planAudio(long, {}, [{ type: 'clip', from: 0, to: AUDIO_LIMITS.clipSeconds + 30 }], true), /a clip may be at most 180/);
  assert.throws(() => planAudio(long, {}, Array.from({ length: 8 }, (_, i) => ({ type: 'clip', from: i * 200, to: i * 200 + 170 })), true), /clips may be at most 20 minutes/);
  assert.throws(() => planAudio(T, {}, [{ type: 'narration', text: 'a'.repeat(AUDIO_LIMITS.itemNarrationChars + 1) }], true), /at most 3000 characters/);
  assert.throws(() => planAudio(T, {}, [1, 2, 3].map(() => ({ type: 'narration', text: 'a'.repeat(2900) })), true), /narrations may be at most 8000/);
  assert.doesNotThrow(() => planAudio(T, {}, [1, 2].map(() => ({ type: 'narration', text: 'a'.repeat(3000) })), true));
});

test('clips need the stored source audio and word timings, narration does not', () => {
  assert.throws(() => planAudio(T, {}, [{ type: 'clip', from: 100, to: 105 }], false), /no longer stored \(it is kept 30 days\)/);
  assert.throws(() => planAudio({ ...T, words: undefined }, {}, [{ type: 'clip', from: 100, to: 105 }], true), /no word timings/);
  assert.deepEqual(planAudio(T, {}, [{ type: 'narration', text: 'Hallo.' }], false), [{ type: 'narration', text: 'Hallo.' }]);
});

test('narration is stored clean: no control or bidi characters, single spaces', () => {
  assert.equal(cleanNarration('  Hal‮lo​ \n\t wereld\u0007 '), 'Hallo wereld');
  assert.deepEqual(planAudio(T, {}, [{ type: 'narration', text: 'a‮   b\n\nc' }], false), [{ type: 'narration', text: 'a b c' }]);
});

test('the same request always gives the same steps, so the cache can recognise it', () => {
  const a = planAudio(T, NAMES, [{ type: 'clip', from: '1:41', to: '1:45' }, { type: 'narration', text: 'x' }], true);
  const b = planAudio(T, NAMES, [{ to: 104.97, from: 101.01, type: 'clip' }, { text: ' x ', type: 'narration' }], true);
  assert.deepEqual(a, b);
});

test('voices: only known neural voices, case-insensitive, with a default per language', () => {
  assert.equal(checkVoice('laura'), 'Laura');
  assert.throws(() => checkVoice('Mallory'), /not available/);
  assert.throws(() => checkVoice('Laura; rm -rf /'), /not available/);
  assert.equal(defaultVoice('nl-NL'), 'Laura');
  assert.equal(defaultVoice('nl'), 'Laura');
  assert.equal(defaultVoice('en-GB'), 'Amy');
  assert.equal(defaultVoice('en-US'), 'Joanna');
  assert.equal(defaultVoice('en'), 'Joanna');
  assert.equal(defaultVoice('ja-JP'), 'Joanna');
  for (const [lang] of Object.entries(VOICES)) assert.ok(ALL_VOICES.has(defaultVoice(lang)));
});

test('long narration is split under what Polly accepts, at sentence ends, without losing a word', () => {
  const sentence = 'Dit is een zin van normale lengte die ergens over gaat. ';
  const text = sentence.repeat(120).trim(); // about 6,700 characters
  const parts = splitNarration(text);
  assert.ok(parts.length >= 3);
  for (const p of parts) assert.ok(p.length <= 2800 && p.length > 0);
  for (const p of parts.slice(0, -1)) assert.match(p, /\.$/);
  assert.equal(parts.join(' ').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '));
  assert.deepEqual(splitNarration('kort'), ['kort']);
  const noSpaces = splitNarration('x'.repeat(6000));
  assert.ok(noSpaces.every((p) => p.length <= 2800));
  assert.equal(noSpaces.join('').length, 6000);
});
