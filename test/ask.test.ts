import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askAboutEpisode, topWindows } from '../src/ask';
import { shapeFor } from '../src/summarize';
import type { Segment } from '../src/types';

const segs: Segment[] = Array.from({ length: 200 }, (_, i) => ({ start: i * 30, end: i * 30 + 28, text: i === 150 ? 'De begroting sluit met een tekort van twee miljoen.' : `Praatje over voetbal en het weer nummer ${i}.` }));

test('topWindows finds the window with the matching term', () => {
  const w = topWindows(segs, ['begroting tekort'], 4_000);
  assert.ok(w.flat().some((s) => s.start === 150 * 30));
});

test('short transcripts go whole; long ones use model-chosen keywords', async () => {
  const seen: string[] = [];
  const llm = { complete: async ({ user }: { user: string }) => (seen.push(user), user.startsWith('Podcast:') ? 'begroting, tekort, budget' : 'answer [01:15:00]') };
  assert.equal(await askAboutEpisode(segs, 'What is the deficit?', { title: 'T' }, llm), 'answer [01:15:00]');
  assert.equal(seen.length, 1);
  seen.length = 0;
  await askAboutEpisode(segs, 'What is the deficit?', { title: 'T' }, llm, { maxChars: 6_000 });
  assert.equal(seen.length, 2);
  assert.match(seen[1], /twee miljoen/);
  assert.doesNotMatch(seen[1], /nummer 3\./);
});

test('shapeFor: prompt overrides; qa adds the key Q&A section', () => {
  assert.match(shapeFor({ prompt: 'focus on the guest' }), /overrides the default shape/);
  assert.match(shapeFor({ qa: true }), /Key questions and answers/);
  assert.match(shapeFor({ qaGuest: 'Merks' }), /Questions and answers with Merks/);
});
