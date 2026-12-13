import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { notExpired, sign, verify } from './signing';

/**
 * OAuth for any MCP client, in front of Cognito.
 *
 * Cognito can't register clients on the fly or accept return addresses it hasn't been told about, and
 * MCP clients need both. So this server is the one return address Cognito knows (`/callback`) and
 * passes people on to the client's own address:
 *
 *   register  -> the client_id is a signed token holding the client's return addresses (nothing stored)
 *   authorize -> a consent page names the client and where it will send you back, then Cognito signs you in
 *   callback  -> back from Cognito, on to the client's registered address with Cognito's code
 *   token     -> forwarded to Cognito, which checks the client's own PKCE verifier
 *
 * The consent page matters: anyone can register a client, so without it a link made by someone
 * else could sign you in and send the result to them. It only helps if it is tied to the browser that
 * saw it: a short-lived cookie holds a random nonce, its hash travels inside the signed consent request
 * and the signed sign-in state, and both steps refuse a browser that doesn't hold the matching cookie.
 * Without that, someone could do the consent step themselves and send the Cognito link to a victim.
 */

/** One cookie per sign-in, named after the nonce's hash, so two sign-ins in one browser don't disturb each other. */
export const cookieName = (nonceHash: string): string => `__Host-mcp_tx_${nonceHash.slice(0, 16)}`;
// Long enough to read the page and then change a temporary password at the first sign-in.
export const COOKIE_SECONDS = 900;

export const newNonce = (): string => randomBytes(32).toString('base64url');
export const hashNonce = (nonce: string): string => createHash('sha256').update(nonce).digest('hex');

/** True only if the cookie's nonce hashes to the value that was signed into the request or state. */
export function bindingOk(cookieNonce: string | undefined, hash: unknown): boolean {
  if (!cookieNonce || typeof hash !== 'string') return false;
  const a = Buffer.from(hashNonce(cookieNonce));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const SCOPES = ['openid', 'email'];
const LIFETIME_SECONDS = 900;
const MAX_URIS = 5;
const MAX_URI_LENGTH = 300;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// App schemes. Some schemes only open a web address in a browser (microsoft-edge:https://...,
// googlechromes://...), which would hand the code to a website while the consent page talks about an
// "app". So an app scheme must be a known MCP client's, or reverse-DNS style (com.example.app, RFC 8252).
const KNOWN_APP_SCHEMES = new Set(['cursor', 'vscode', 'vscode-insiders', 'vscodium', 'windsurf', 'claude', 'zed', 'kiro', 'trae', 'raycast']);
const REVERSE_DNS = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;
const TRAMPOLINE_PREFIXES = ['microsoft-edge', 'googlechrome', 'x-safari', 'opera', 'firefox', 'brave', 'vivaldi', 'intent', 'jar', 'search-ms', 'itms', 'ms-', 'x-web-search', 'javascript', 'data', 'file', 'vbscript', 'blob', 'about', 'ftp', 'ws', 'view-source', 'chrome'];
const appSchemeOk = (scheme: string): boolean =>
  !TRAMPOLINE_PREFIXES.some((p) => scheme === p || scheme.startsWith(p)) && (KNOWN_APP_SCHEMES.has(scheme) || REVERSE_DNS.test(scheme));

/** RFC 9728. `resource` must equal the address as entered in the client, path included. */
export function protectedResourceMetadata(base: string) {
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
  };
}

/** RFC 8414. The endpoints are this server's own. */
export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPES,
  };
}

// ---------------------------------------------------------------- return addresses

/** Control characters (and, if `spaces`, whitespace) are never part of an address or a name. */
const hasControl = (s: string, spaces: boolean) => [...s].some((c) => c.charCodeAt(0) < (spaces ? 33 : 32) || c.charCodeAt(0) === 127);

/**
 * The web hosts a client may be sent back to. This server is for a closed group that uses Claude, so
 * anything else could only be someone trying to receive a sign-in code; open registration would let
 * them. `ALLOWED_REDIRECT_HOSTS` (comma separated) replaces the default.
 */
export function allowedHttpsHosts(): string[] {
  return (process.env.ALLOWED_REDIRECT_HOSTS ?? 'claude.ai,claude.com').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
}

/**
 * A return address we are willing to send a signed-in person to: https on an allowed host, http only on this
 * computer (RFC 8252), or an app's own scheme (a known MCP client's, or reverse-DNS style); never one
 * that runs code or opens a browser. No fragment and no credentials.
 */
export function checkRedirectUri(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > MAX_URI_LENGTH || hasControl(raw, true) || raw.includes('#')) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const scheme = u.protocol.slice(0, -1);
  if (scheme === 'https') return allowedHttpsHosts().includes(u.hostname) ? u : null;
  if (scheme === 'http') return LOOPBACK_HOSTS.has(u.hostname) ? u : null;
  return appSchemeOk(scheme) ? u : null;
}

/**
 * Whether `requested` is one of the registered addresses. An exact match always counts. A registered
 * address on this computer without a port may come back on any port (RFC 8252), nothing else may differ.
 */
export function redirectMatches(registered: string[], requested: unknown): requested is string {
  if (typeof requested !== 'string' || !checkRedirectUri(requested)) return false;
  const want = checkRedirectUri(requested)!;
  return registered.some((r) => {
    if (r === requested) return true;
    const have = checkRedirectUri(r);
    return (
      !!have &&
      have.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(have.hostname) &&
      have.port === '' &&
      want.protocol === have.protocol &&
      want.hostname === have.hostname &&
      want.pathname === have.pathname &&
      want.search === have.search
    );
  });
}

// ---------------------------------------------------------------- registration

const cleanName = (v: unknown): string => {
  // No control or format characters (bidi overrides, zero-width): they can make a name read as another.
  const s = typeof v === 'string' ? [...v.replace(/\p{Cf}/gu, '')].filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127 && c !== '<' && c !== '>').join('').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  return s || 'MCP client';
};

export interface Client {
  uris: string[];
  name: string;
}

/** The client behind a client_id we issued, or null (forged, damaged or for something else). */
export function parseClient(clientId: unknown, key: Buffer): Client | null {
  const p = verify('client', key, clientId);
  if (!p || p.v !== 1 || !Array.isArray(p.uris) || typeof p.name !== 'string') return null;
  if (p.uris.length < 1 || p.uris.length > MAX_URIS || !p.uris.every((u) => typeof u === 'string' && checkRedirectUri(u))) return null;
  return { uris: p.uris as string[], name: p.name };
}

/** RFC 7591. Nothing is stored: the client_id carries the return addresses, signed. */
export function registerClient(body: unknown, key: Buffer, now = Date.now()) {
  const b = (body && typeof body === 'object' ? body : {}) as { redirect_uris?: unknown; client_name?: unknown };
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > MAX_URIS || !uris.every((u) => checkRedirectUri(u))) {
    return { status: 400 as const, body: { error: 'invalid_redirect_uri', error_description: 'Give 1 to 5 return addresses: https, http on this computer, or an app scheme.' } };
  }
  const name = cleanName(b.client_name);
  const iat = Math.floor(now / 1000);
  return {
    status: 201 as const,
    body: {
      client_id: sign('client', key, { v: 1, uris, name, iat }),
      client_id_issued_at: iat,
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  };
}

// ---------------------------------------------------------------- authorize

const PKCE_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const expiry = (now: number) => Math.floor(now / 1000) + LIFETIME_SECONDS;

export interface Consent {
  clientName: string;
  redirectUri: string;
  /** Signed, expires in fifteen minutes: what the consent form sends back. */
  request: string;
  /** Goes into the browser's cookie; only its hash is signed into `request`. */
  nonce: string;
}

/** The first leg: check the client's request, and say what the consent page must show. */
export function startAuthorize(query: Record<string, string | undefined>, key: Buffer, now = Date.now(), nonce = newNonce()): { consent: Consent } | { error: string } {
  const client = parseClient(query.client_id, key);
  if (!client) return { error: 'This sign-in link is not valid: the app is not registered.' };
  if (!redirectMatches(client.uris, query.redirect_uri)) return { error: 'This sign-in link is not valid: the return address was not registered by the app.' };
  if (query.response_type !== 'code') return { error: 'This sign-in link is not valid: unsupported response type.' };
  if (!query.code_challenge || !PKCE_RE.test(query.code_challenge) || query.code_challenge_method !== 'S256') return { error: 'This sign-in link is not valid: PKCE with S256 is required.' };
  if (query.state !== undefined && query.state.length > 500) return { error: 'This sign-in link is not valid: state too long.' };
  const request = sign('request', key, { n: client.name, ru: query.redirect_uri, st: query.state ?? null, cc: query.code_challenge, nh: hashNonce(nonce), exp: expiry(now) });
  return { consent: { clientName: client.name, redirectUri: query.redirect_uri, request, nonce } };
}

/** Adds parameters to a return address (works for https, loopback and app schemes alike). */
export function withParams(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

export interface Cognito {
  base: string; // the Cognito login address
  clientId: string; // the one Cognito app client
  callback: string; // this server's /callback, the only address Cognito knows
}

/**
 * The consent form was answered. "Allow" goes on to Cognito's sign-in with this server as the return
 * address and the client's own PKCE challenge, so Cognito will later check the client's verifier.
 * "Deny" goes back to the client, as OAuth says. Both need the cookie of the browser that saw the page.
 */
export function answerConsent(form: URLSearchParams, key: Buffer, cognito: Cognito, cookies: Record<string, string>, now = Date.now()): { location: string; cookie: string; nonce: string; allowed: boolean } | { error: string } {
  const r = verify('request', key, form.get('request'));
  if (!r || !notExpired(r, now) || typeof r.ru !== 'string' || typeof r.cc !== 'string' || !checkRedirectUri(r.ru)) {
    return { error: 'This sign-in request has expired. Please start again from the app.' };
  }
  const name = typeof r.nh === 'string' ? cookieName(r.nh) : '';
  const nonce = cookies[name];
  if (typeof r.nh !== 'string' || !nonce || !bindingOk(nonce, r.nh)) return { error: 'This sign-in request does not belong to this browser. Please start again from the app.' };
  const st = typeof r.st === 'string' ? r.st : null;
  if (form.get('decision') !== 'allow') return { location: withParams(r.ru, { error: 'access_denied', state: st }), cookie: name, nonce, allowed: false };
  const state = sign('state', key, { ru: r.ru, st, nh: r.nh, exp: expiry(now) });
  const q = new URLSearchParams({
    client_id: cognito.clientId,
    response_type: 'code',
    redirect_uri: cognito.callback,
    scope: SCOPES.join(' '),
    state,
    code_challenge: r.cc,
    code_challenge_method: 'S256',
  });
  return { location: `${cognito.base}/oauth2/authorize?${q.toString()}`, cookie: name, nonce, allowed: true };
}

/** Back from Cognito: on to the client's registered address, with Cognito's code (or its error). */
export function finishSignIn(query: Record<string, string | undefined>, key: Buffer, cookies: Record<string, string>, now = Date.now()): { location: string; cookie: string } | { error: string } {
  const s = verify('state', key, query.state);
  if (!s || !notExpired(s, now) || typeof s.ru !== 'string' || !checkRedirectUri(s.ru)) {
    return { error: 'This sign-in has expired. Please start again from the app.' };
  }
  // Only the browser that saw the consent page may finish: otherwise a link made by someone else
  // would deliver your sign-in to their app.
  const name = typeof s.nh === 'string' ? cookieName(s.nh) : '';
  if (typeof s.nh !== 'string' || !bindingOk(cookies[name], s.nh)) return { error: 'This sign-in does not belong to this browser. Please start again from the app.' };
  const st = typeof s.st === 'string' ? s.st : null;
  if (query.code && /^[\w.~-]{1,2000}$/.test(query.code)) return { location: withParams(s.ru, { code: query.code, state: st }), cookie: name };
  const err = query.error && /^[a-z_]{1,40}$/.test(query.error) ? query.error : 'access_denied';
  return { location: withParams(s.ru, { error: err, state: st }), cookie: name };
}

// ---------------------------------------------------------------- token

// ---------------------------------------------------------------- refresh tokens

/**
 * Cognito's refresh token is never handed to a client as it is: with it, a client could go to Cognito
 * directly (outside this server) and get tokens with more reach than this server gives. It is sealed
 * (AES-256-GCM, key derived from the signing secret, bound to the client it was issued to), so only
 * this server can redeem it.
 */
const sealKey = (key: Buffer) => createHmac('sha256', key).update('refresh-token-seal').digest();
const aad = (clientId: string) => createHash('sha256').update(clientId).digest();

export function sealRefreshToken(token: string, key: Buffer, clientId: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', sealKey(key), iv);
  c.setAAD(aad(clientId));
  const body = Buffer.concat([c.update(token, 'utf8'), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url')}`;
}

/** The Cognito refresh token inside a sealed one, or null (forged, damaged, or another client's). */
export function openRefreshToken(sealed: unknown, key: Buffer, clientId: string): string | null {
  if (typeof sealed !== 'string' || !sealed.startsWith('v1.') || sealed.length > 8000) return null;
  const raw = Buffer.from(sealed.slice(3), 'base64url');
  if (raw.length < 29) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', sealKey(key), raw.subarray(0, 12));
    d.setAAD(aad(clientId));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * What a client gets back from the token endpoint: Cognito's answer without the ID token (the app's own
 * API would accept it as the person's full login) and with the refresh token sealed. Error answers pass
 * as they are; a success we can't read is an error, never passed on.
 */
export function clientTokenAnswer(status: number, body: string, key: Buffer, clientId: string): { status: number; body: string } {
  if (status !== 200) return { status, body };
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    delete parsed.id_token;
    if (typeof parsed.refresh_token === 'string') parsed.refresh_token = sealRefreshToken(parsed.refresh_token, key, clientId);
    return { status, body: JSON.stringify(parsed) };
  } catch {
    return { status: 502, body: JSON.stringify({ error: 'server_error' }) };
  }
}

/** The form to forward to Cognito's token endpoint, or an error message. */
export function tokenRequest(form: URLSearchParams, key: Buffer, cognito: Cognito): { form: URLSearchParams } | { error: string; code?: string } {
  const client = parseClient(form.get('client_id'), key);
  if (!client) return { error: 'unknown client' };
  const out = new URLSearchParams({ client_id: cognito.clientId });
  const grant = form.get('grant_type');
  if (grant === 'authorization_code') {
    const code = form.get('code');
    const verifier = form.get('code_verifier');
    if (!code || code.length > 2000 || !verifier || !PKCE_RE.test(verifier) || !redirectMatches(client.uris, form.get('redirect_uri'))) return { error: 'invalid request' };
    // Cognito issued the code for this server's /callback, so that is what it must see here.
    out.set('grant_type', grant);
    out.set('code', code);
    out.set('redirect_uri', cognito.callback);
    out.set('code_verifier', verifier);
  } else if (grant === 'refresh_token') {
    const token = openRefreshToken(form.get('refresh_token'), key, form.get('client_id') ?? '');
    if (!token) return { error: 'the refresh token is not valid', code: 'invalid_grant' }; // the client signs in again
    out.set('grant_type', grant);
    out.set('refresh_token', token);
  } else {
    return { error: 'unsupported grant type' };
  }
  return { form: out };
}
