import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCost, cacheHitFromTotal, lambdaGbSeconds, PRICES } from '../lambda/shared/costs';

test('the spike episode costs what the verified prices say', () => {
  // 6933 s of audio and about 1700 characters of narration, as in the trial
  const c = buildCost({ transcribeSeconds: 6933, pollyChars: 1700 });
  assert.equal(c.lines.find((l) => l.service === 'transcribe')!.usd, 0.6933);
  assert.equal(c.lines.find((l) => l.service === 'polly-neural')!.usd, 0.0272);
  assert.equal(c.totalUsd, 0.7205);
  assert.equal(c.estimate, true);
  assert.equal(c.currency, 'USD');
  assert.equal(c.priceTable, PRICES.effective);
  assert.equal(c.cacheHit, false);
  assert.equal(c.savedUsd, 0);
});

test('one hour of audio is $0.36 and one million characters is $16', () => {
  assert.equal(buildCost({ transcribeSeconds: 3600 }).totalUsd, 0.36);
  assert.equal(buildCost({ pollyChars: 1_000_000 }).totalUsd, 16);
});

test('only what was used appears, and nonsense quantities are ignored', () => {
  const c = buildCost({ transcribeSeconds: 60, pollyChars: 0, lambdaGbSeconds: -1, lambdaRequests: NaN });
  assert.deepEqual(c.lines.map((l) => l.service), ['transcribe']);
  assert.equal(buildCost({}).totalUsd, 0);
});

test('Lambda time is memory times duration', () => {
  assert.equal(lambdaGbSeconds(512, 2000), 1);
  assert.equal(lambdaGbSeconds(1024, 500), 0.5);
  const c = buildCost({ lambdaGbSeconds: 600, lambdaRequests: 10 });
  assert.equal(c.lines.length, 2);
  assert.ok(c.totalUsd > 0.009 && c.totalUsd < 0.011, String(c.totalUsd));
});

test('the total is the sum of the lines', () => {
  const c = buildCost({ transcribeSeconds: 1234.5, pollyChars: 777, lambdaGbSeconds: 12.3, lambdaRequests: 5 });
  assert.ok(Math.abs(c.totalUsd - c.lines.reduce((a, l) => a + l.usd, 0)) < 1e-6);
});

test('a cache hit costs nothing and records what it saved', () => {
  const first = buildCost({ transcribeSeconds: 6933 });
  const hit = cacheHitFromTotal(first.totalUsd);
  assert.equal(hit.totalUsd, 0);
  assert.equal(hit.cacheHit, true);
  assert.equal(hit.savedUsd, first.totalUsd);
  assert.deepEqual(hit.lines, []);
  assert.equal(hit.priceTable, first.priceTable);
});
