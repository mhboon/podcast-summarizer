import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { UserError } from '../../../src/errors';
import { bearerToken, ctxFromToken } from './auth';
import type { Deps } from './deps';
import { connectedPage, consentPage, errorPage, garminConnectedPage, garminKeyPage, nestConnectedPage, privacyPage } from './consent';
import * as garmin from '../garmin/connect';
import type { GarminDeps } from '../garmin/deps';
import { GARMIN_INSTRUCTIONS, GARMIN_TOOLS, isGarminTool, runGarminTool } from '../garmin/tools';
import * as nest from '../nest/connect';
import type { GardenDeps } from '../nest/deps';
import { GARDEN_INSTRUCTIONS, GARDEN_TOOLS, isGardenTool, runGardenTool } from '../nest/tools';
import { afterLogin, finishConnect, isConnectState, startConnect } from '../spotify/connect';
import type { SpotifyDeps } from '../spotify/deps';
import { isSpotifyTool, runSpotifyTool, SPOTIFY_INSTRUCTIONS, SPOTIFY_TOOLS } from '../spotify/tools';
import { answerConsent, authorizationServerMetadata, COOKIE_SECONDS, cookieName, finishSignIn, hashNonce, clientTokenAnswer, protectedResourceMetadata, registerClient, startAuthorize, tokenRequest } from './oauth';
import { handleBatch, MAX_BATCH, type Backend } from './protocol';
import { runTool, TOOLS } from './tools';

const MAX_BODY = 100_000;
const json = (statusCode: number, body: unknown, headers: Record<string, string> = {}): APIGatewayProxyResultV2 => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  body: JSON.stringify(body),
});

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

/**
 * A page for people (the consent screen): nothing may frame it or run script on it. There is no
 * `form-action`: every value on the page is escaped, and a restriction would only get in the way of
 * the redirects after the form (Cognito, then the app's own address) in browsers that check them.
 */
const html = (statusCode: number, body: string, cookies?: string[]): APIGatewayProxyResultV2 => ({
  statusCode,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  },
  ...(cookies ? { cookies } : {}),
  body,
});

const redirect = (location: string, cookies?: string[]): APIGatewayProxyResultV2 => ({
  statusCode: 302,
  headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  ...(cookies ? { cookies } : {}),
});

// Lax: sent when Cognito sends the browser back to /callback (a plain navigation), not on a form posted from another site.
const ATTRS = 'Secure; HttpOnly; Path=/; SameSite=Lax';
const setBinding = (nonce: string) => `${cookieName(hashNonce(nonce))}=${nonce}; ${ATTRS}; Max-Age=${COOKIE_SECONDS}`;
const clearBinding = (name: string) => `${name}=; ${ATTRS}; Max-Age=0`;
/** The sign-in cookies this browser sent (name -> value). */
const readCookies = (event: APIGatewayProxyEventV2): Record<string, string> =>
  Object.fromEntries((event.cookies ?? []).map((c) => c.trim()).filter((c) => c.startsWith('__Host-mcp_tx_') && c.includes('=')).map((c) => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
/** Only messages meant for the person reach the page; anything else goes to the log without its details. */
const connectFailed = (e: unknown, app = 'spotify') => {
  if (!(e instanceof UserError)) console.error(`${app} connect failed`, e instanceof Error ? e.name : 'unknown error');
  return html(500, errorPage(e instanceof UserError ? e.message : 'Something went wrong. Please open the connect link again.'));
};

/** All routes. `key` supplies the secret that signs client ids, consent requests and sign-in state. */
export async function route(
  event: APIGatewayProxyEventV2,
  key: () => Promise<Buffer>,
  deps: Deps,
  spotify?: SpotifyDeps,
  garminDeps?: GarminDeps,
  gardenDeps?: GardenDeps
): Promise<APIGatewayProxyResultV2> {
  const base = env('MCP_BASE');
  const cognito = { base: env('COGNITO_BASE'), clientId: env('MCP_CLIENT_ID'), callback: `${base}/callback` };
  const method = event.requestContext.http.method;
  const path = event.rawPath.replace(/\/+$/, '') || '/';
  const body = event.isBase64Encoded && event.body ? Buffer.from(event.body, 'base64').toString('utf8') : event.body ?? '';
  if (body.length > MAX_BODY) return json(413, { error: 'too large' });

  // --- discovery
  if (method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
    return json(200, protectedResourceMetadata(base), { 'cache-control': 'public, max-age=300' });
  }
  if (method === 'GET' && path === '/.well-known/oauth-authorization-server') {
    return json(200, authorizationServerMetadata(base), { 'cache-control': 'public, max-age=300' });
  }

  // --- OAuth in front of Cognito
  if (method === 'POST' && path === '/register') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    const r = registerClient(parsed, await key());
    return json(r.status, r.body);
  }
  if (method === 'GET' && path === '/authorize') {
    const r = startAuthorize(event.queryStringParameters ?? {}, await key());
    return 'error' in r ? html(400, errorPage(r.error)) : html(200, consentPage(r.consent.clientName, r.consent.redirectUri, r.consent.request), [setBinding(r.consent.nonce)]);
  }
  if (method === 'POST' && path === '/authorize/consent') {
    // A form posted from another site says so in this header; the cookie below is the real defence.
    const site = event.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') return html(400, errorPage('This request did not come from the sign-in page.'));
    const form = new URLSearchParams(body);
    const r = answerConsent(form, await key(), cognito, readCookies(event));
    if ('error' in r) return html(400, errorPage(r.error));
    // Allow: the cookie is issued again, so the time to sign in (a first sign-in includes choosing a password) starts now.
    // Cancel: this sign-in's cookie is cleared.
    return redirect(r.location, [r.allowed ? setBinding(r.nonce) : clearBinding(r.cookie)]);
  }
  // --- connecting Spotify: Cognito sign-in first, then Spotify (see lambda/spotify/connect.ts)
  if (spotify && method === 'GET' && path === '/spotify/connect') {
    const r = startConnect(await key(), cognito);
    return redirect(r.location, [setBinding(r.nonce)]);
  }
  if (spotify && method === 'GET' && path === '/spotify/callback') {
    try {
      const r = await finishConnect(event.queryStringParameters ?? {}, readCookies(event), await key(), spotify);
      return 'error' in r ? html(400, errorPage(r.error)) : html(200, connectedPage(), [clearBinding(r.cookie)]);
    } catch (e) {
      return connectFailed(e);
    }
  }
  // --- connecting Garmin: Cognito sign-in, then a form for the API key (see lambda/garmin/connect.ts)
  if (garminDeps && method === 'GET' && path === '/garmin/connect') {
    const r = garmin.startConnect(await key(), cognito);
    return redirect(r.location, [setBinding(r.nonce)]);
  }
  if (garminDeps && method === 'POST' && path === '/garmin/key') {
    const site = event.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') return html(400, errorPage('This request did not come from the connect page.'));
    try {
      const r = await garmin.saveKey(new URLSearchParams(body), readCookies(event), await key(), garminDeps);
      return 'error' in r ? html(400, errorPage(r.error)) : html(200, garminConnectedPage(), [clearBinding(r.cookie)]);
    } catch (e) {
      if (e instanceof garmin.KeyNotAccepted) return html(400, errorPage('Garmin did not accept this key. Check it, or create a new one, and open the connect link again.'));
      return connectFailed(e, 'garmin');
    }
  }
  // --- connecting Nest cameras: Cognito sign-in first, then Google (see lambda/nest/connect.ts)
  if (gardenDeps && method === 'GET' && path === '/nest/connect') {
    const r = nest.startConnect(await key(), cognito);
    return redirect(r.location, [setBinding(r.nonce)]);
  }
  if (gardenDeps && method === 'GET' && path === '/nest/callback') {
    try {
      const r = await nest.finishConnect(event.queryStringParameters ?? {}, readCookies(event), await key(), gardenDeps);
      return 'error' in r ? html(400, errorPage(r.error)) : html(200, nestConnectedPage(r.cameras, r.missing), [clearBinding(r.cookie)]);
    } catch (e) {
      return connectFailed(e, 'nest');
    }
  }
  if (method === 'GET' && path === '/privacy') return html(200, privacyPage());
  if (method === 'GET' && path === '/callback') {
    const query = event.queryStringParameters ?? {};
    if (garminDeps && garmin.isConnectState(query.state, await key())) {
      try {
        const step = await garmin.afterLogin(query, readCookies(event), await key(), cognito, garminDeps);
        return 'error' in step ? html(400, errorPage(step.error)) : html(200, garminKeyPage(step.form, step.email), [setBinding(step.nonce)]);
      } catch (e) {
        return connectFailed(e, 'garmin');
      }
    }
    if (gardenDeps && nest.isConnectState(query.state, await key())) {
      try {
        const step = await nest.afterLogin(query, readCookies(event), await key(), cognito, gardenDeps);
        return 'error' in step ? html(400, errorPage(step.error)) : redirect(step.location, [setBinding(step.nonce)]);
      } catch (e) {
        return connectFailed(e, 'nest');
      }
    }
    // Cognito knows one return address, so its answer for connecting Spotify arrives here too.
    if (spotify && isConnectState(query.state, await key())) {
      try {
        const step = await afterLogin(query, readCookies(event), await key(), cognito, spotify);
        return 'error' in step ? html(400, errorPage(step.error)) : redirect(step.location, [setBinding(step.nonce)]);
      } catch (e) {
        return connectFailed(e);
      }
    }
    const r = finishSignIn(query, await key(), readCookies(event));
    return 'error' in r ? html(400, errorPage(r.error)) : redirect(r.location, [clearBinding(r.cookie)]);
  }
  if (method === 'POST' && path === '/token') {
    const form = new URLSearchParams(body);
    const k = await key();
    const r = tokenRequest(form, k, cognito);
    if ('error' in r) return json(400, { error: r.code ?? 'invalid_request', error_description: r.error });
    const res = await fetch(`${cognito.base}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: r.form,
    });
    // The client gets Cognito's answer without the ID token and with the refresh token sealed. Nothing is logged.
    const answer = clientTokenAnswer(res.status, await res.text(), k, form.get('client_id') ?? '');
    return { statusCode: answer.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache' }, body: answer.body };
  }

  // --- the MCP endpoint
  if (path === '/mcp') {
    if (method !== 'POST') return { statusCode: 405, headers: { allow: 'POST' }, body: '' }; // stateless: no server-to-client stream
    const challenge = { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` };
    const token = bearerToken(event.headers.authorization);
    const ctx = token ? await ctxFromToken(token) : null;
    if (!ctx) return json(401, { error: 'unauthorized' }, challenge);

    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const backend: Backend = {
      tools: [...TOOLS, ...(spotify ? SPOTIFY_TOOLS : []), ...(garminDeps ? GARMIN_TOOLS : []), ...(gardenDeps ? GARDEN_TOOLS : [])],
      callTool: (name, args) => {
        if (spotify && isSpotifyTool(name)) return runSpotifyTool(ctx, name, args, spotify);
        if (garminDeps && isGarminTool(name)) return runGarminTool(ctx, name, args, garminDeps);
        if (gardenDeps && isGardenTool(name)) return runGardenTool(ctx, name, args, gardenDeps);
        return runTool(ctx, name, args, deps);
      },
    };
    const messages = Array.isArray(message) ? message : [message];
    if (messages.length === 0) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    const instructions = [spotify && SPOTIFY_INSTRUCTIONS, garminDeps && GARMIN_INSTRUCTIONS, gardenDeps && GARDEN_INSTRUCTIONS].filter(Boolean).join('\n\n');
    const batch = await handleBatch(messages, backend, 'podcast-summarizer', instructions || undefined);
    if ('tooMany' in batch) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: `At most ${MAX_BATCH} messages per request` } });
    const { replies } = batch;
    if (replies.length === 0) return { statusCode: 202, body: '' }; // notifications only
    return json(200, Array.isArray(message) ? replies : replies[0]);
  }

  return json(404, { error: 'not found' });
}
