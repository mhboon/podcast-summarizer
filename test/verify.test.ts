import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkClaims, checkQuotes, checkTimestamps, unclearPassages } from '../src/verify';
import { windows } from '../src/summarize';
import type { Segment } from '../src/types';

const segs: Segment[] = [
  { start: 0, end: 5, text: 'Goedenavond allemaal en welkom.' },
  { start: 3720, end: 3730, text: 'De begroting is dit jaar structureel sluitend, zeker weten.' },
  { start: 3735, end: 3740, text: 'Daar zijn we heel blij mee.', avg_logprob: -1.4 },
  { start: 3741, end: 3745, text: 'euh euh euh', compression_ratio: 3 },
];

test('checkTimestamps flags out-of-range and out-of-order Q&A stamps', () => {
  const md = '## Key points\n- a [00:10:00]\n- b [03:00:00]\n## Questions and answers with X\n- Q [01:02:00]\n- A [00:50:00]\n- Q3 [01:10:00] answer cites [01:30:00]\n- Q4 [01:12:00]';
  const f = checkTimestamps(md, 6940);
  assert.deepEqual(f.map((x) => [x.kind, x.at]), [['timestamp', '03:00:00'], ['order', '00:50:00']]);
});

test('checkQuotes: found, missing and too long', () => {
  const ok = '> "structureel sluitend, zeker weten" (structurally balanced) [01:02:00]';
  assert.equal(checkQuotes(ok, segs).length, 0);
  const bad = '> "wij gaan failliet morgen vroeg" (we go bankrupt) [01:02:00]';
  assert.match(checkQuotes(bad, segs)[0].text, /not found/);
  const long = '> "de begroting is dit jaar structureel sluitend zeker weten daar zijn we heel blij mee en nog meer" (x) [01:02:00]';
  assert.ok(checkQuotes(long, segs).some((f) => /limit/.test(f.text)));
});

test('checkClaims reports non-supported claims and survives bad JSON', async () => {
  const md = '- The budget is structurally balanced [01:02:00] and more text\n- Another long enough claim line here [01:02:15]';
  const llm = { complete: async () => '[{"id":0,"verdict":"supported"},{"id":1,"verdict":"unsupported","note":"not said"}]' };
  const f = await checkClaims(md, segs, llm);
  assert.equal(f.length, 1);
  assert.match(f[0].text, /unsupported/);
  const junk = await checkClaims(md, segs, { complete: async () => 'sorry' });
  assert.match(junk[0].text, /unreadable/);
});

test('unclearPassages merges neighbours', () => {
  const u = unclearPassages(segs);
  assert.equal(u.length, 1);
  assert.equal(u[0].from, '01:02:15');
});

test('windows split on segment boundaries', () => {
  const w = windows(segs, 70);
  assert.ok(w.length >= 2);
  assert.equal(w.flat().length, segs.length);
});
