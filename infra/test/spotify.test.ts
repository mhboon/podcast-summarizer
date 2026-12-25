import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spotifyFor } from '../lambda/spotify/client';
import { runBuild } from '../lambda/spotify/build';
import { afterLogin, finishConnect, startConnect } from '../lambda/spotify/connect';
import type { Build, SpotifyDeps, TokenRecord } from '../lambda/spotify/deps';
import { runSpotifyTool, SPOTIFY_INSTRUCTIONS } from '../lambda/spotify/tools';
import { handleMessage } from '../lambda/mcp/protocol';
import { cookieName, hashNonce } from '../lambda/mcp/oauth';

process.env.MCP_BASE = 'https://podcast.example.org';
const ME = { userId: 'u-me', email: 'me@example.org' };
const KEY = Buffer.from('k'.repeat(48));
const COGNITO = { base: 'https://login.example', clientId: 'c', callback: 'https://podcast.example.org/callback' };
const PL = 'P'.repeat(22);
const OTHER_PL = 'O'.repeat(22);
const URI = (c: string) => `spotify:track:${c.repeat(22)}`;

interface Call { method: string; url: URL; body: string; auth: string | null }

function fake(opts: { connected?: boolean; revoked?: boolean; playlists?: { id: string; name: string; owner: { id: string } }[] } = {}) {
  const tokens = new Map<string, TokenRecord>();
  if (opts.connected !== false) tokens.set(ME.userId, { userId: ME.userId, sealed: `${ME.userId}:refresh`, spotifyUserId: 'sp-me', connectedAt: '2026-12-01T00:00:00Z' });
  const builds = new Map<string, Build>();
  const cache = new Map<string, unknown>();
  const calls: Call[] = [];
  const started: string[] = [];
  const mine = opts.playlists ?? [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  const respond = (method: string, url: URL): Response => {
    if (url.host === 'accounts.spotify.com') {
      return opts.revoked ? json({ error: 'invalid_grant' }, 400) : json({ access_token: 'access', expires_in: 3600, refresh_token: 'refresh-new' });
    }
    if (url.host === 'login.example') return json({ access_token: 'cognito-access' });
    if (url.host === 'api.listenbrainz.org') return json([{ recording_name: 'Hit (Live)' }, { recording_name: 'Hit' }, { recording_name: 'HIT' }]);
    if (url.host === 'musicbrainz.org') {
      return url.pathname.endsWith('/artist')
        ? json({ artists: [{ id: 'a', name: 'Band', score: 100 }] })
        : json({ 'release-groups': [{ title: 'Old', 'first-release-date': '2020-01-01' }, { title: 'New', 'first-release-date': '2026-05-01' }] });
    }
    const path = url.pathname.replace('/v1/', '');
    if (path === 'me') return json({ id: 'sp-me' });
    if (path === 'search') {
      const title = /track:"([^"]*)"/.exec(url.searchParams.get('q')!)![1];
      return json({ tracks: { items: [{ uri: URI(title[0]), name: title, artists: [{ name: 'Band' }] }] } });
    }
    if (path === 'me/playlists' && method === 'GET') return json({ items: mine, next: null });
    if (path === 'me/playlists') return json({ id: PL, name: 'new', owner: { id: 'sp-me' } });
    if (path === `playlists/${PL}/items` && method === 'GET') {
      return json({ next: null, items: [{ item: { uri: URI('z'), name: 'Zebra - 2011 Remaster', artists: [{ name: 'Band' }] } }] });
    }
    if (path === `playlists/${OTHER_PL}/items`) return json({ next: null, items: [{ track: { uri: URI('k'), name: 'Known', artists: [{ name: 'Band' }] } }] });
    if (path === `playlists/${OTHER_PL}`) return json({ id: OTHER_PL, name: 'Theirs', owner: { id: 'someone' } });
    if (path === `playlists/${PL}`) return json({ id: PL, name: 'Mine', owner: { id: 'sp-me' } });
    return json({ snapshot_id: 's' });
  };

  const deps: SpotifyDeps = {
    app: async () => ({ clientId: 'spotify-client', clientSecret: 'spotify-secret' }),
    listenbrainzToken: async () => 'lb-token',
    seal: async (user, text) => `${user}:${text}`,
    open: async (user, sealed) => {
      assert.ok(sealed.startsWith(`${user}:`), 'a token only opens for its owner');
      return sealed.slice(user.length + 1);
    },
    getToken: async (id) => tokens.get(id) ?? null,
    putToken: async (r) => void tokens.set(r.userId, r),
    deleteToken: async (id) => void tokens.delete(id),
    cacheGet: async (k) => cache.get(k),
    cachePut: async (k, v) => void cache.set(k, v),
    getBuild: async (id) => structuredClone(builds.get(id) ?? null),
    putBuild: async (b) => void builds.set(b.buildId, structuredClone(b)),
    startBuild: async (id) => void started.push(id),
    takeDailySlot: async () => true,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: String(init?.body ?? ''), auth: new Headers(init?.headers).get('authorization') });
      return respond(method, url);
    },
    sleep: async () => undefined,
  };
  const writes = () => calls.filter((c) => c.url.host === 'api.spotify.com' && c.method !== 'GET');
  return { deps, tokens, builds, calls, started, writes };
}

const run = async (f: ReturnType<typeof fake>, name: string, args: Record<string, unknown> = {}, ctx = ME) => {
  const r = await runSpotifyTool(ctx, name, args, f.deps);
  return { text: r.content[0].text, isError: !!r.isError };
};

test('without a connection every tool points at the connect link', async () => {
  const f = fake({ connected: false });
  const r = await run(f, 'spotify_search', { query: 'x' });
  assert.ok(r.isError);
  assert.match(r.text, /https:\/\/podcast\.example\.org\/spotify\/connect/);
  assert.equal(f.calls.length, 0);
});

test('a revoked or expired refresh token is deleted and reported, without leaking it', async () => {
  const f = fake({ revoked: true });
  f.tokens.set('u-revoked', { ...f.tokens.get(ME.userId)!, userId: 'u-revoked', sealed: 'u-revoked:secret-value' });
  const r = await run(f, 'spotify_search', { query: 'x' }, { ...ME, userId: 'u-revoked' });
  assert.match(r.text, /spotify\/connect/);
  assert.ok(!r.text.includes('secret-value'));
  assert.ok(!f.tokens.has('u-revoked'));
});

test('a new refresh token from Spotify is stored', async () => {
  const f = fake();
  f.tokens.set('u-rotate', { ...f.tokens.get(ME.userId)!, userId: 'u-rotate', sealed: 'u-rotate:old' });
  await spotifyFor(f.deps, 'u-rotate');
  assert.equal(f.tokens.get('u-rotate')!.sealed, 'u-rotate:refresh-new');
});

test("another person's playlist is never written to", async () => {
  const f = fake();
  for (const [name, args] of [['spotify_edit_playlist_tracks', { replace_with: [] }], ['spotify_update_playlist', { name: 'x' }]] as const) {
    const r = await run(f, name, { playlist: OTHER_PL, ...args });
    assert.ok(r.isError);
    assert.match(r.text, /not your playlist/);
  }
  assert.equal(f.writes().length, 0);
});

test('tracks are added in batches of 100, and removal uses the items body', async () => {
  const f = fake();
  await run(f, 'spotify_edit_playlist_tracks', { playlist: PL, add: Array(150).fill(URI('a')), remove: [URI('b')] });
  const w = f.writes();
  assert.deepEqual(w.map((c) => c.method), ['DELETE', 'POST', 'POST']);
  assert.deepEqual(JSON.parse(w[0].body), { items: [{ uri: URI('b') }] });
});

test('arguments are checked before anything is written', async () => {
  const f = fake();
  for (const args of [{ add: ['not-a-uri'] }, {}, { add: [URI('a')], replace_with: [URI('b')] }]) {
    assert.ok((await run(f, 'spotify_edit_playlist_tracks', { playlist: PL, ...args })).isError);
  }
  assert.ok((await run(f, 'spotify_build_playlist', { name: 'n', artists: ['Band'], dry_run: 'false' })).isError);
  assert.equal(f.writes().length, 0);
  assert.equal(f.started.length, 0);
});

test('popular tracks skip live versions and add the newest single', async () => {
  const f = fake();
  const r = await run(f, 'spotify_popular_tracks', { artists: ['Band'], per_artist: 1, latest_single: true });
  assert.deepEqual(JSON.parse(r.text).picks.map((p: { title: string; kind: string }) => [p.title, p.kind]), [['Hit', 'popular'], ['New', 'latest']]);
});

test('ListenBrainz gets the token and the MusicBrainz id, and the artist is looked up once', async () => {
  const f = fake();
  await run(f, 'spotify_popular_tracks', { artists: ['Band'], latest_single: true });
  const lb = f.calls.filter((c) => c.url.host === 'api.listenbrainz.org');
  assert.deepEqual(lb.map((c) => [c.url.pathname, c.auth]), [['/1/popularity/top-recordings-for-artist/a', 'Token lb-token']]);
  assert.equal(f.calls.filter((c) => c.url.pathname.endsWith('/ws/2/artist')).length, 1);
});

test('an artist MusicBrainz does not know is noted once, and ListenBrainz is not asked', async () => {
  const f = fake();
  const r = await run(f, 'spotify_popular_tracks', { artists: ['Nobody'], latest_single: true });
  assert.deepEqual(JSON.parse(r.text).notes, ['Nobody: no exact artist on MusicBrainz']);
  assert.ok(!f.calls.some((c) => c.url.host === 'api.listenbrainz.org'));
});

async function build(f: ReturnType<typeof fake>, args: Record<string, unknown>) {
  const r = await run(f, 'spotify_build_playlist', { name: 'Fest', artists: ['Band'], ...args });
  const id = JSON.parse(r.text).build_id as string;
  await runBuild(f.deps, id, () => 600_000);
  return f.builds.get(id)!;
}

test('a build is a dry run unless asked otherwise', async () => {
  const f = fake();
  const b = await build(f, {});
  assert.equal(b.status, 'ready');
  assert.equal(b.picks.length, 2);
  assert.equal(f.writes().length, 0);
});

test('a build creates the playlist, and only replaces an existing one when told to', async () => {
  const f = fake();
  assert.equal((await build(f, { dry_run: false })).playlist!.action, 'created');

  const mine = [{ id: PL, name: 'Fest', owner: { id: 'sp-me' } }];
  const g = fake({ playlists: mine });
  const refused = await build(g, { dry_run: false });
  assert.equal(refused.status, 'failed');
  assert.equal(g.writes().length, 0);
  assert.equal((await build(g, { dry_run: false, replace_existing: true })).playlist!.action, 'replaced');
});

test("a build is private to the person who started it, and one that runs out of time says so", async () => {
  const f = fake();
  const b = await build(f, {});
  assert.ok((await run(f, 'spotify_get_build', { build_id: b.buildId }, { ...ME, userId: 'u-other' })).isError);

  const r = await run(f, 'spotify_build_playlist', { name: 'Fest', artists: ['Band'] });
  const id = JSON.parse(r.text).build_id as string;
  await runBuild(f.deps, id, () => 1000);
  assert.match(f.builds.get(id)!.error!, /Ran out of time/);
});

test('connecting links Spotify to whoever signed in, in that browser only', async () => {
  const f = fake({ connected: false });
  const who = async () => ME;
  const start = startConnect(KEY, COGNITO);
  const state = new URL(start.location).searchParams.get('state')!;
  const cookies = { [cookieName(hashNonce(start.nonce))]: start.nonce };

  // someone else's browser holds no matching cookie
  assert.ok('error' in (await afterLogin({ state, code: 'c' }, {}, KEY, COGNITO, f.deps, who)));
  assert.ok('error' in (await afterLogin({ state, code: 'c' }, cookies, KEY, COGNITO, f.deps, async () => null)));
  const step = await afterLogin({ state, code: 'c' }, cookies, KEY, COGNITO, f.deps, who);
  assert.ok('location' in step);
  const spotifyUrl = new URL(step.location);
  assert.equal(spotifyUrl.host, 'accounts.spotify.com');
  const spotifyState = spotifyUrl.searchParams.get('state')!;

  assert.ok('error' in (await finishConnect({ state: spotifyState, code: 's' }, {}, KEY, f.deps)));
  // a state made for the first leg is worthless in the second
  assert.ok('error' in (await finishConnect({ state, code: 's' }, cookies, KEY, f.deps)));
  assert.equal(f.tokens.size, 0);
  assert.ok('cookie' in (await finishConnect({ state: spotifyState, code: 's' }, cookies, KEY, f.deps)));
  assert.equal(f.tokens.get(ME.userId)!.sealed, `${ME.userId}:refresh-new`);
});

const song = (title: string, artist = 'Band') => ({ artist, title });

test('songs are added by name, skipping what is already there, and nothing changes on a dry run', async () => {
  const f = fake();
  const args = { playlist: PL, add: [song('Zebra'), song('Known'), song('Fresh'), song('Fresh'), song('Nope', 'Other')], skip_in: [`spotify:playlist:${OTHER_PL}`] };
  const dry = JSON.parse((await run(f, 'spotify_change_songs', args)).text);
  assert.deepEqual(dry.would_add.map((s: { title: string }) => s.title), ['fresh']); // the fake search echoes the normalised title
  assert.equal(dry.skipped_already_there.length, 3);
  assert.equal(dry.not_found_on_spotify.length, 1);
  assert.equal(f.writes().length, 0);

  await run(f, 'spotify_change_songs', { ...args, dry_run: false });
  assert.deepEqual(f.writes().map((c) => [c.method, JSON.parse(c.body)]), [['POST', { uris: [URI('f')] }]]);
});

test('songs are removed by name from an own playlist found by its name, also other releases of them', async () => {
  const f = fake({ playlists: [{ id: PL, name: 'Mine', owner: { id: 'sp-me' } }] });
  await run(f, 'spotify_change_songs', { playlist: 'Mine', remove: [song('Zebra')], dry_run: false });
  assert.deepEqual(f.writes().map((c) => [c.method, JSON.parse(c.body)]), [['DELETE', { items: [{ uri: URI('z') }] }]]);
});

test("a new playlist is made only when not a dry run, and another person's is refused", async () => {
  const f = fake();
  await run(f, 'spotify_change_songs', { new_playlist: 'Year', add: [song('Fresh')] });
  assert.equal(f.writes().length, 0);
  await run(f, 'spotify_change_songs', { new_playlist: 'Year', add: [song('Fresh')], dry_run: false });
  assert.deepEqual(f.writes().map((c) => c.url.pathname), ['/v1/me/playlists', `/v1/playlists/${PL}/items`]);
  const r = await run(f, 'spotify_change_songs', { playlist: `spotify:playlist:${OTHER_PL}`, remove: [song('Known')], dry_run: false });
  assert.match(r.text, /not your playlist/);
});

test('the client is told to work in batches when it connects', async () => {
  const backend = { tools: [], callTool: async () => ({ content: [] }) };
  const reply = (await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }, backend, 's', SPOTIFY_INSTRUCTIONS)) as { result: { instructions: string } };
  assert.match(reply.result.instructions, /batches/);
  assert.match(reply.result.instructions, /spotify_change_songs with up to 50 per call/);
});
