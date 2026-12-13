import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctNames, dropPromptEchoes, levenshtein, type Glossary } from '../src/names';

const g: Glossary = {
  entries: [
    { canonical: 'Martijn Merks', aliases: ['Martin Merk'], fuzzy: ['Merks'] },
    { canonical: 'Danny Buijs', fuzzy: ['Buijs'] },
    { canonical: 'Fortuna Sittard', aliases: ['Fortuna Zittard'] },
  ],
};
const seg = (text: string, start = 3725) => ({ start, end: start + 3, text });

test('levenshtein', () => {
  assert.equal(levenshtein('merks', 'merk'), 1);
  assert.equal(levenshtein('abc', 'abc'), 0);
});

test('alias and fuzzy corrections are logged with timestamps', () => {
  const { segments, log } = correctNames([seg('Goedavond Martin Merk en Danny Buys, bij Fortuna Zittard.')], g);
  assert.equal(segments[0].text, 'Goedavond Martijn Merks en Danny Buijs, bij Fortuna Sittard.');
  assert.deepEqual(log.map((l) => [l.at, l.from, l.to, l.how]), [
    ['01:02:05', 'Martin Merk', 'Martijn Merks', 'alias'],
    ['01:02:05', 'Fortuna Zittard', 'Fortuna Sittard', 'alias'],
    ['01:02:05', 'Buys', 'Buijs', 'fuzzy'],
  ]);
});

test('real words and correct names are left alone; timestamps unchanged', () => {
  const { segments, log } = correctNames([seg('Het merkt je aan Merks. Buiten is het koud.', 10)], g);
  assert.equal(segments[0].text, 'Het merkt je aan Merks. Buiten is het koud.');
  assert.equal(log.length, 0);
  assert.equal(segments[0].start, 10);
});

test('prompt echoes are dropped, real short mentions are kept', () => {
  const prompt = 'Fortuna Sittard, Sittard, Adrie, Paul, Gaston, Bjorn.';
  const { segments, log } = dropPromptEchoes([seg('Fortuna Sittard, Sittard, Adrie, Paul, Gaston, Bjorn.', 168), seg('Fortuna Sittard staat zevende.', 170), seg('Fortuna Sittard.', 180)], prompt);
  assert.equal(segments.length, 2);
  assert.equal(log[0].at, '00:02:48');
});

test('echo detection tolerates a one-letter misspelling of a prompt word', () => {
  const prompt = 'Jiry, Paul, Gaston, Bjorn, Fortuna Sittard';
  const { segments } = dropPromptEchoes([seg('Fortuna Sittard, Sittard, Jury, Paul, Gaston, Bjorn.')], prompt);
  assert.equal(segments.length, 0);
});
