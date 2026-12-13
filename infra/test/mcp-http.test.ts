import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerClient } from '../lambda/mcp/oauth';
import { handleBatch, handleMessage, MAX_BATCH, type Backend } from '../lambda/mcp/protocol';
import type { Deps } from '../lambda/mcp/deps';

const BASE = 'https://podcast.example.com';
const KEY = Buffer.from('k'.repeat(48));
const COGNITO = { base: 'https://login.example', clientId: 'cognito-client', callback: `${BASE}/callback` };
const NOW = 1_800_000_000_000;
const CHALLENGE = 'c'.repeat(43);
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const register = (uris: string[], name = 'Some App') => (registerClient({ redirect_uris: uris, client_name: name }, KEY, NOW).body as { client_id: string }).client_id;
const goodQuery = (clientId: string, over: Record<string, string | undefined> = {}) => ({
  client_id: clientId, response_type: 'code', redirect_uri: CLAUDE, state: 'abc', code_challenge: CHALLENGE, code_challenge_method: 'S256',
  scope: 'openid email', resource: `${BASE}/mcp`, ...over,
});
// The routes never touch storage before a token is checked; a deps that fails on any use proves it.
const NO_STORAGE = new Proxy({}, { get: () => () => { throw new Error('storage must not be used'); } }) as Deps;


const backend: Backend = {
  tools: [{ name: 'echo', description: 'x', inputSchema: { type: 'object' } }],
  callTool: async (name, args) => ({ content: [{ type: 'text', text: `${name}:${JSON.stringify(args)}` }] }),
};
const rpc = (m: unknown) => handleMessage(m, backend, 'test') as Promise<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any

test('initialize answers with a version we speak', async () => {
  const a = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(a.result.protocolVersion, '2025-03-26');
  assert.deepEqual(a.result.capabilities, { tools: { listChanged: false } });
  const b = await rpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(b.result.protocolVersion, '2025-06-18');
});

test('tools are listed and called; unknown ones are refused', async () => {
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools[0].name, 'echo');
  const call = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } });
  assert.equal(call.result.content[0].text, 'echo:{"a":1}');
  assert.equal((await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: [] } })).error.code, -32602);
});

test('notifications get no answer, bad messages and unknown methods get errors', async () => {
  assert.equal(await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'resources/list' })).error.code, -32601);
  assert.equal((await rpc('nonsense')).error.code, -32600);
  assert.equal((await rpc({ id: 1, method: 'ping' })).error.code, -32600);
  assert.deepEqual((await rpc({ jsonrpc: '2.0', id: 5, method: 'ping' })).result, {});
});

// --- the HTTP side, with a pretend API Gateway event
process.env.MCP_BASE = BASE;
process.env.MCP_CLIENT_ID = COGNITO.clientId;
process.env.COGNITO_BASE = COGNITO.base;
process.env.USER_POOL_ID = 'eu-west-1_TESTPOOL1';
const ev = (method: string, path: string, extra: Record<string, unknown> = {}) =>
  ({ rawPath: path, requestContext: { http: { method } }, headers: {}, isBase64Encoded: false, ...extra }) as never;
const call = async (e: never) => {
  const { route } = await import('../lambda/mcp/http.js');
  return (await route(e, async () => KEY, NO_STORAGE)) as { statusCode: number; headers?: Record<string, string>; body?: string };
};

test('discovery answers over HTTP', async () => {
  const prm = await call(ev('GET', '/.well-known/oauth-protected-resource'));
  assert.equal(prm.statusCode, 200);
  assert.equal(JSON.parse(prm.body!).resource, `${BASE}/mcp`);
  assert.equal((await call(ev('GET', '/.well-known/oauth-protected-resource/mcp'))).statusCode, 200);
  assert.equal(JSON.parse((await call(ev('GET', '/.well-known/oauth-authorization-server'))).body!).issuer, BASE);
});

const cookieOf = (r: { cookies?: string[] }) => r.cookies?.find((c) => c.startsWith('__Host-mcp_tx_'));

test('the whole sign-in over HTTP, bound to the browser by a cookie', async () => {
  const reg = await call(ev('POST', '/register', { body: JSON.stringify({ redirect_uris: [CLAUDE], client_name: 'Test App' }) }));
  assert.equal(reg.statusCode, 201);
  const clientId = JSON.parse(reg.body!).client_id as string;
  assert.equal((await call(ev('POST', '/register', { body: '{not json' }))).statusCode, 400);
  assert.equal((await call(ev('POST', '/register', { body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }) }))).statusCode, 400);

  const page = await call(ev('GET', '/authorize', { queryStringParameters: goodQuery(clientId) }));
  assert.equal(page.statusCode, 200);
  assert.match(page.headers!['content-type'], /text\/html/);
  assert.equal(page.headers!['x-frame-options'], 'DENY');
  assert.match(page.headers!['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers!['content-security-policy'], /default-src 'none'/);
  assert.doesNotMatch(page.headers!['content-security-policy'], /form-action/, 'it would block the redirects after the form');
  assert.ok(page.body!.includes('Test App'));
  const request = /name="request" value="([^"]+)"/.exec(page.body!)![1];
  const set = cookieOf(page as never)!;
  assert.ok(set, 'the page sets the binding cookie');
  for (const attr of ['Secure', 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=900']) assert.ok(set.includes(attr), attr);
  const mine = set.split(';')[0]; // what this browser sends back
  const wrong = `${mine.split('=')[0]}=${'x'.repeat(43)}`; // this sign-in's cookie name, someone else's nonce

  assert.equal((await call(ev('GET', '/authorize', { queryStringParameters: goodQuery(clientId, { redirect_uri: 'https://evil.example/cb' }) }))).statusCode, 400);

  const consentBody = new URLSearchParams({ request, decision: 'allow' }).toString();
  // someone else's form posted from another site: no cookie
  assert.equal((await call(ev('POST', '/authorize/consent', { body: consentBody }))).statusCode, 400, 'no cookie');
  assert.equal((await call(ev('POST', '/authorize/consent', { body: consentBody, cookies: [wrong] }))).statusCode, 400, 'another browser');
  assert.equal((await call(ev('POST', '/authorize/consent', { body: consentBody, cookies: [mine], headers: { 'sec-fetch-site': 'cross-site' } }))).statusCode, 400, 'posted from another site');

  const go = await call(ev('POST', '/authorize/consent', { body: consentBody, cookies: [mine], headers: { 'sec-fetch-site': 'same-origin' } }));
  assert.equal(go.statusCode, 302);
  assert.match(cookieOf(go as never)!, /Max-Age=900/, 'the cookie is issued again when sign-in starts');
  assert.equal(cookieOf(go as never)!.split(';')[0], mine, 'with the same nonce');
  const to = new URL(go.headers!.location);
  assert.equal(`${to.origin}${to.pathname}`, 'https://login.example/oauth2/authorize');
  assert.equal(to.searchParams.get('redirect_uri'), `${BASE}/callback`);
  const state = to.searchParams.get('state')!;

  // a victim who opens that Cognito link in a browser that never saw the page gets nothing
  assert.equal((await call(ev('GET', '/callback', { queryStringParameters: { code: 'victims-code', state } }))).statusCode, 400);
  assert.equal((await call(ev('GET', '/callback', { queryStringParameters: { code: 'victims-code', state }, cookies: [wrong] }))).statusCode, 400);

  const back = await call(ev('GET', '/callback', { queryStringParameters: { code: 'c1', state }, cookies: [mine] }));
  assert.equal(back.statusCode, 302);
  assert.ok(back.headers!.location.startsWith(`${CLAUDE}?code=c1`));
  assert.match(cookieOf(back as never)!, /Max-Age=0/, 'the cookie is cleared');
  assert.equal((await call(ev('GET', '/callback', { queryStringParameters: { code: 'c1', state: 'forged' }, cookies: [mine] }))).statusCode, 400);

  assert.equal((await call(ev('POST', '/token', { body: 'grant_type=client_credentials&client_id=' + clientId }))).statusCode, 400);
  assert.equal((await call(ev('POST', '/token', { body: 'grant_type=authorization_code&client_id=forged&code=c&redirect_uri=x&code_verifier=y' }))).statusCode, 400);
  assert.equal((await call(ev('GET', '/authorize/consent'))).statusCode, 404, 'consent is POST only');
});

test('two sign-ins in one browser do not disturb each other', async () => {
  const clientId = register([CLAUDE]);
  const open = async (state: string) => {
    const page = await call(ev('GET', '/authorize', { queryStringParameters: goodQuery(clientId, { state }) }));
    return { request: /name="request" value="([^"]+)"/.exec(page.body!)![1], cookie: cookieOf(page as never)!.split(';')[0] };
  };
  const a = await open('flow-a');
  const b = await open('flow-b'); // opened second, in the same browser
  assert.notEqual(a.cookie.split('=')[0], b.cookie.split('=')[0], 'one cookie per sign-in');
  const jar = [a.cookie, b.cookie];
  for (const [flow, other] of [[a, 'flow-a'], [b, 'flow-b']] as const) {
    const go = await call(ev('POST', '/authorize/consent', { body: new URLSearchParams({ request: flow.request, decision: 'allow' }).toString(), cookies: jar }));
    assert.equal(go.statusCode, 302, other);
    const state = new URL(go.headers!.location).searchParams.get('state')!;
    const back = await call(ev('GET', '/callback', { queryStringParameters: { code: 'c', state }, cookies: jar }));
    assert.equal(back.statusCode, 302, other);
    assert.equal(new URL(back.headers!.location).searchParams.get('state'), other);
    assert.ok(cookieOf(back as never)!.startsWith(flow.cookie.split('=')[0] + '='), 'only this sign-in\'s cookie is cleared');
  }
});

test('cancel needs the cookie too, and clears it', async () => {
  const clientId = register([CLAUDE]);
  const page = await call(ev('GET', '/authorize', { queryStringParameters: goodQuery(clientId) }));
  const request = /name="request" value="([^"]+)"/.exec(page.body!)![1];
  const mine = cookieOf(page as never)!.split(';')[0];
  const body = new URLSearchParams({ request, decision: 'deny' }).toString();
  assert.equal((await call(ev('POST', '/authorize/consent', { body }))).statusCode, 400);
  const r = await call(ev('POST', '/authorize/consent', { body, cookies: [mine] }));
  assert.equal(r.statusCode, 302);
  assert.equal(new URL(r.headers!.location).searchParams.get('error'), 'access_denied');
  assert.match(cookieOf(r as never)!, /Max-Age=0/);
});

test('a batch is capped and answered one message after another', async () => {
  const order: string[] = [];
  const slow: Backend = {
    tools: [{ name: 't', description: 'x', inputSchema: { type: 'object' } }],
    callTool: async (_n, a) => {
      order.push(`start ${a.i}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end ${a.i}`);
      return { content: [{ type: 'text', text: String(a.i) }] };
    },
  };
  const msgs = (n: number) => Array.from({ length: n }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 't', arguments: { i } } }));
  const ok = (await handleBatch(msgs(3), slow, 'x')) as { replies: unknown[] };
  assert.equal(ok.replies.length, 3);
  assert.deepEqual(order, ['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2'], 'never two at once');
  assert.deepEqual(await handleBatch(msgs(MAX_BATCH + 1), slow, 'x'), { tooMany: true });
  assert.equal(((await handleBatch(msgs(MAX_BATCH), slow, 'x')) as { replies: unknown[] }).replies.length, MAX_BATCH);
});

test('the MCP endpoint wants a valid token and says where to sign in', async () => {
  const want = `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`;
  for (const headers of [{}, { authorization: 'Bearer not.a.jwt' }, { authorization: 'Basic abc' }]) {
    const r = await call(ev('POST', '/mcp', { headers, body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' }));
    assert.equal(r.statusCode, 401, JSON.stringify(headers));
    assert.equal(r.headers!['www-authenticate'], want);
  }
  const get = await call(ev('GET', '/mcp'));
  assert.equal(get.statusCode, 405);
  assert.equal(get.headers!.allow, 'POST');
  assert.equal((await call(ev('GET', '/nope'))).statusCode, 404);
  assert.equal((await call(ev('POST', '/mcp', { body: 'x'.repeat(100_001) }))).statusCode, 413);
});

