import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterLogin, KeyNotAccepted, saveKey, startConnect } from '../lambda/garmin/connect';
import type { GarminDeps, KeyRecord } from '../lambda/garmin/deps';
import { runGarminTool } from '../lambda/garmin/tools';
import { route } from '../lambda/mcp/http';
import type { Deps } from '../lambda/mcp/deps';
import { cookieName, hashNonce, newNonce } from '../lambda/mcp/oauth';
import { sign } from '../lambda/mcp/signing';

process.env.MCP_BASE = 'https://podcast.example.org';
process.env.MCP_CLIENT_ID = 'c';
process.env.COGNITO_BASE = 'https://login.example';
const KEY = Buffer.from('k'.repeat(48));
const COGNITO = { base: 'https://login.example', clientId: 'c', callback: 'https://podcast.example.org/callback' };
const API_KEY = 'garmin-secret-key';
const jwt = `x.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString('base64url')}.y`;

function fake(opts: { refused?: boolean } = {}) {
  const keys = new Map<string, KeyRecord>();
  const calls: { url: URL; auth: string }[] = [];
  const deps: GarminDeps = {
    seal: async (user, text) => `${user}:${Buffer.from(text).toString('base64')}`,
    open: async (user, sealed) => {
      assert.ok(sealed.startsWith(`${user}:`), 'a key only opens for its owner');
      return Buffer.from(sealed.slice(user.length + 1), 'base64').toString();
    },
    getKey: async (id) => keys.get(id) ?? null,
    putKey: async (r) => void keys.set(r.userId, r),
    deleteKey: async (id) => void keys.delete(id),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url, auth: (init?.headers as Record<string, string>).authorization ?? '' });
      if (url.host === 'login.example') return new Response(JSON.stringify({ access_token: 'cognito-access' }));
      if (url.pathname.endsWith('/token')) return opts.refused ? new Response('no', { status: 401 }) : new Response(jwt);
      return new Response(JSON.stringify({ path: url.pathname, readings: Array.from({ length: 500 }, (_, i) => i) }));
    },
  };
  return { deps, keys, calls };
}

/** Sign in, as far as the key form. */
async function signIn(f: ReturnType<typeof fake>, userId: string) {
  const { location, nonce } = startConnect(KEY, COGNITO);
  const cookies = { [cookieName(hashNonce(nonce))]: nonce };
  const state = new URL(location).searchParams.get('state')!;
  const step = await afterLogin({ state, code: 'abc' }, cookies, KEY, COGNITO, f.deps, async () => ({ userId, email: `${userId}@example.org` }));
  assert.ok('form' in step);
  return { cookies, form: step.form };
}

test('the key is checked with Garmin and stored sealed for the signed-in person only', async () => {
  const f = fake();
  const { cookies, form } = await signIn(f, 'u-me');
  const saved = await saveKey(new URLSearchParams({ form, apiKey: ` ${API_KEY}\n` }), cookies, KEY, f.deps);
  assert.ok('cookie' in saved);
  assert.equal(f.calls.at(-1)!.auth, `ApiKey ${API_KEY}`);
  assert.deepEqual([...f.keys.keys()], ['u-me']);
  assert.ok(!f.keys.get('u-me')!.sealed.includes(API_KEY));
});

test('a form from another browser, or a refused or malformed key, stores nothing', async () => {
  const f = fake();
  const { cookies, form } = await signIn(f, 'u-me');
  assert.ok('error' in (await saveKey(new URLSearchParams({ form, apiKey: API_KEY }), {}, KEY, f.deps)));
  assert.ok('error' in (await saveKey(new URLSearchParams({ form, apiKey: 'two words here' }), cookies, KEY, f.deps)));
  const refused = fake({ refused: true });
  const other = await signIn(refused, 'u-me');
  await assert.rejects(saveKey(new URLSearchParams({ form: other.form, apiKey: API_KEY }), other.cookies, KEY, refused.deps), KeyNotAccepted);
  assert.equal(f.keys.size + refused.keys.size, 0);
});

test('tools read only the caller\'s account, never return the key, and leave out long lists', async () => {
  const f = fake();
  f.keys.set('u-me', { userId: 'u-me', sealed: await f.deps.seal('u-me', API_KEY), connectedAt: '2026-12-25T00:00:00Z' });
  const run = async (userId: string, name: string, args: Record<string, unknown>) => {
    const r = await runGarminTool({ userId, email: '' }, name, args, f.deps);
    return { text: r.content[0].text, isError: !!r.isError };
  };
  const stranger = await run('u-other', 'garmin_daily', { metrics: ['sleep'], start_date: '2026-12-01' });
  assert.ok(stranger.isError);
  assert.match(stranger.text, /garmin\/connect/);
  assert.equal(f.calls.length, 0);

  const sleep = await run('u-me', 'garmin_daily', { metrics: ['sleep'], start_date: '2026-12-01', end_date: '2026-12-03' });
  assert.equal(sleep.isError, false);
  assert.deepEqual(Object.keys(JSON.parse(sleep.text).sleep), ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.match(sleep.text, /500 items left out/);
  assert.equal(f.calls.at(-1)!.auth, `Bearer ${jwt}`);
  assert.equal(f.calls.filter((c) => c.url.pathname.endsWith('/token')).length, 1, 'one token for all days');
  for (const name of ['garmin_status', 'garmin_disconnect']) assert.ok(!(await run('u-me', name, {})).text.includes(API_KEY));
  assert.equal(f.keys.size, 0);
});

test('dates, ranges and ids are checked before Garmin is called', async () => {
  const f = fake();
  const bad: [string, Record<string, unknown>][] = [
    ['garmin_daily', { metrics: ['sleep'], start_date: '2026-12-01', end_date: '2026-12-20' }],
    ['garmin_daily', { metrics: ['steps'], start_date: '2026-02-30' }],
    ['garmin_daily', { metrics: ['toString'], start_date: '2026-12-01' }],
    ['garmin_activity', { id: '1/../2' }],
  ];
  for (const [name, args] of bad) assert.equal((await runGarminTool({ userId: 'u', email: '' }, name, args, f.deps)).isError, true);
  assert.equal(f.calls.length, 0);
});

test('several metrics in one call; one that fails does not lose the others', async () => {
  const f = fake();
  f.keys.set('u', { userId: 'u', sealed: await f.deps.seal('u', API_KEY), connectedAt: '' });
  const ok = f.deps.fetch;
  f.deps.fetch = async (input, init) => (String(input).includes('/stress/') ? new Response('no', { status: 500 }) : ok(input, init));
  const r = await runGarminTool({ userId: 'u', email: '' }, 'garmin_daily', { metrics: ['steps', 'stress', 'sleep'], start_date: '2026-12-01', end_date: '2026-12-02' }, f.deps);
  const out = JSON.parse(r.content[0].text);
  assert.ok(out.steps.path);
  assert.match(out.stress.error, /500/);
  assert.deepEqual(Object.keys(out.sleep), ['2026-12-01', '2026-12-02']);
  assert.equal(out.not_fetched, undefined);
});

test('when time runs out, what is left is listed instead of the request timing out', async () => {
  const f = fake();
  f.keys.set('u-slow', { userId: 'u-slow', sealed: await f.deps.seal('u-slow', API_KEY), connectedAt: '' });
  let clock = 0;
  f.deps.now = () => clock;
  const ok = f.deps.fetch;
  f.deps.fetch = async (input, init) => {
    clock += 5_000;
    return ok(input, init);
  };
  const r = await runGarminTool({ userId: 'u-slow', email: '' }, 'garmin_daily', { metrics: ['sleep'], start_date: '2026-12-01', end_date: '2026-12-04' }, f.deps);
  const out = JSON.parse(r.content[0].text);
  assert.deepEqual(Object.keys(out.sleep), ['2026-12-01', '2026-12-02']);
  assert.deepEqual(out.not_fetched, ['sleep 2026-12-03', 'sleep 2026-12-04']);
});

// --- the web routes
const event = (method: string, path: string, extra: Record<string, unknown> = {}) =>
  ({ rawPath: path, requestContext: { http: { method } }, headers: {}, isBase64Encoded: false, ...extra }) as never;
const web = async (f: ReturnType<typeof fake>, e: never) =>
  (await route(e, async () => KEY, {} as Deps, undefined, f.deps)) as { statusCode: number; headers?: Record<string, string>; cookies?: string[]; body?: string };

test('GET /garmin/connect goes to the sign-in and ties it to the browser', async () => {
  const r = await web(fake(), event('GET', '/garmin/connect'));
  assert.equal(r.statusCode, 302);
  assert.match(r.headers!.location, /^https:\/\/login\.example\/oauth2\/authorize/);
  assert.match(r.cookies![0], /^__Host-mcp_tx_.*HttpOnly/);
});

test('POST /garmin/key stores only a same-origin form with the right cookie and a key Garmin takes', async () => {
  const nonce = newNonce();
  const form = sign('garmin-form', KEY, { sub: 'u-me', nh: hashNonce(nonce), exp: Math.floor(Date.now() / 1000) + 60 });
  const post = (site: string) =>
    event('POST', '/garmin/key', { headers: { 'sec-fetch-site': site }, cookies: [`${cookieName(hashNonce(nonce))}=${nonce}`], body: new URLSearchParams({ form, apiKey: API_KEY }).toString() });

  const f = fake();
  assert.equal((await web(f, post('cross-site'))).statusCode, 400);
  assert.equal(f.calls.length, 0);
  assert.equal((await web(fake({ refused: true }), post('same-origin'))).statusCode, 400);
  const down = fake();
  down.deps.fetch = async () => new Response('down', { status: 503 });
  const outage = await web(down, post('same-origin'));
  assert.equal(outage.statusCode, 500);
  assert.doesNotMatch(outage.body!, /did not accept/);
  assert.equal(down.keys.size, 0);

  const saved = await web(f, post('same-origin'));
  assert.equal(saved.statusCode, 200);
  assert.ok(!saved.body!.includes(API_KEY));
  assert.deepEqual([...f.keys.keys()], ['u-me']);
});
