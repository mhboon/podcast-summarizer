import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { SpotifyDeps } from '../lambda/spotify/deps';
import { latestSingle, popularTitles } from '../lambda/spotify/sources';

const busy = (headers: Record<string, string> = { 'retry-after': '1' }) => new Response('', { status: 503, headers });
const json = (body: unknown) => new Response(JSON.stringify(body));
const artist = () => json({ artists: [{ id: 'a', name: 'Band', score: 100 }] });
const singles = () => json({ 'release-groups': [{ title: 'New', 'first-release-date': '2026-05-01' }] });

// A clock that only moves when the code sleeps or a request takes time. It never goes back between tests.
let clock = Date.now();

function fake(answer: (n: number) => Response, requestMs = 300) {
  clock += 3_600_000;
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: clock });
  const start = clock;
  const pass = (ms: number) => mock.timers.setTime((clock += ms));
  const cache = new Map<string, unknown>();
  const requests: number[] = [];
  const events: string[] = [];
  const deps = {
    listenbrainzToken: async () => 'lb-token',
    cacheGet: async (k: string) => cache.get(k),
    cachePut: async (k: string, v: unknown) => void cache.set(k, v),
    fetch: async () => {
      requests.push(Date.now() - start);
      events.push('fetch');
      pass(requestMs);
      return answer(requests.length);
    },
    sleep: async (ms: number) => {
      events.push('sleep');
      pass(ms);
    },
  } as unknown as SpotifyDeps;
  const gaps = () => requests.slice(1).map((t, i) => t - requests[i]);
  return { deps, requests, events, gaps, start, elapsed: () => Date.now() - start };
}

test.afterEach(() => mock.timers.reset());

test('a lookup succeeds after several 503s, at most one request per 1.1 seconds', async () => {
  const f = fake((n) => (n < 6 ? busy() : n === 6 ? artist() : singles()));
  assert.equal((await latestSingle(f.deps, 'Band', true, f.start + 16_000)).title, 'New');
  // Retry-After counts from the answer, the spacing from the previous request.
  assert.deepEqual(f.gaps(), [1300, 1300, 1300, 1300, 1300, 1100]);
});

test('Retry-After is followed up to a limit, never below the spacing, and has a default', async () => {
  const headers = [{ 'retry-after': '3' }, { 'retry-after': '600' }, { 'retry-after': '0.1' }, { 'retry-after': 'soon' }, {}] as Record<string, string>[];
  const f = fake((n) => (n <= headers.length ? busy(headers[n - 1]) : n === 6 ? artist() : singles()), 0);
  await latestSingle(f.deps, 'Band', true, f.start + 60_000);
  assert.deepEqual(f.gaps(), [3000, 5000, 1100, 1500, 1500, 1100]);
});

test('a busy MusicBrainz is given up on by count or by time, without a last sleep, and the message says what to do', async () => {
  for (const [budget, attempts] of [[600_000, 12], [5000, 4]]) {
    const f = fake(() => busy());
    await assert.rejects(latestSingle(f.deps, 'Band', true, f.start + budget), /MusicBrainz is busy.*Last\.fm.*spotify_change_songs.*latest single/);
    assert.equal(f.requests.length, attempts);
    assert.equal(f.events.at(-1), 'fetch');
    assert.ok(f.elapsed() <= budget);
  }
});

test('lookups share one deadline, and finished ones are remembered for the next call', async () => {
  // The artist is found at the fourth try; the singles lookup then gets only what is left.
  const f = fake((n) => (n === 4 ? artist() : n < 9 ? busy() : singles()));
  await assert.rejects(latestSingle(f.deps, 'Band', true, f.start + 9000), /busy/);
  assert.ok(f.elapsed() <= 9000);
  assert.equal(f.requests.length, 7);
  await assert.rejects(latestSingle(f.deps, 'Band', true, Date.now() + 500), /Ran out of time/);
  assert.equal(f.requests.length, 7);
  assert.equal((await latestSingle(f.deps, 'Band', true, Date.now() + 16_000)).title, 'New');
});

test('other failures are not called busy and not retried', async () => {
  const failures = [() => new Response('', { status: 500 }), () => { throw new DOMException('timed out', 'TimeoutError'); }];
  for (const fail of failures) {
    const f = fake(fail);
    await assert.rejects(latestSingle(f.deps, 'Band', true, f.start + 16_000), /MusicBrainz did not answer properly/);
    assert.equal(f.requests.length, 1);
  }
});

test('ListenBrainz keeps to the same deadline', async () => {
  const f = fake((n) => (n === 1 ? artist() : new Response('', { status: 429, headers: { 'x-ratelimit-reset-in': '10' } })));
  await assert.rejects(popularTitles(f.deps, 'Band', 3, true, f.start + 9000), /ListenBrainz did not answer/);
  assert.equal(f.requests.length, 2);
  assert.ok(f.elapsed() <= 9000);

  const g = fake((n) => { if (n === 1) return artist(); throw new DOMException('timed out', 'TimeoutError'); });
  await assert.rejects(popularTitles(g.deps, 'Band', 3, true, g.start + 9000), /ListenBrainz did not answer/);
});
