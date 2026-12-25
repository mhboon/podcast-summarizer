/**
 * Connecting a Spotify account. The person signs in with Cognito first (in this browser), and only then goes
 * to Spotify, so a Spotify account can only be linked to whoever is actually sitting at the browser. Both legs
 * are tied to that browser with the same kind of cookie as the MCP sign-in: a link someone else made is useless.
 */
import { createHash, createHmac } from 'node:crypto';
import { ctxFromToken, type Ctx } from '../mcp/auth';
import { bindingOk, cookieName, hashNonce, newNonce, SCOPES, withParams, type Cognito } from '../mcp/oauth';
import { notExpired, sign, verify } from '../mcp/signing';
import { AUTHORIZE_URL, SPOTIFY_SCOPES, tokenCall } from './client';
import type { SpotifyDeps } from './deps';

const LIFETIME_SECONDS = 900;
const expiry = (now: number) => Math.floor(now / 1000) + LIFETIME_SECONDS;
const WRONG_BROWSER = 'This sign-in does not belong to this browser, or has expired. Please open the connect link again.';

export type Step = { location: string; nonce: string } | { error: string };

/** The PKCE verifier comes from the cookie's nonce, so it never appears in an address. */
const pkce = (key: Buffer, nonce: string) => createHmac('sha256', key).update(`spotify-pkce.${nonce}`).digest('base64url');

export function startConnect(key: Buffer, cognito: Cognito, now = Date.now(), nonce = newNonce()): { location: string; nonce: string } {
  const state = sign('spotify-login', key, { nh: hashNonce(nonce), exp: expiry(now) });
  const challenge = createHash('sha256').update(pkce(key, nonce)).digest('base64url');
  const location = withParams(`${cognito.base}/oauth2/authorize`, {
    client_id: cognito.clientId,
    response_type: 'code',
    redirect_uri: cognito.callback,
    scope: SCOPES.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return { location, nonce };
}

/** The cookie's nonce, when the state is ours, fresh, and from this browser. */
function boundNonce(state: Record<string, unknown> | null, cookies: Record<string, string>, now: number): string | null {
  if (!state || !notExpired(state, now) || typeof state.nh !== 'string') return null;
  const nonce = cookies[cookieName(state.nh)];
  return nonce && bindingOk(nonce, state.nh) ? nonce : null;
}

/** Whether this /callback belongs to connecting Spotify (and not to an MCP client's sign-in). */
export const isConnectState = (state: string | undefined, key: Buffer): boolean => !!verify('spotify-login', key, state);

/** Back from Cognito: now that we know who this is, on to Spotify. */
export async function afterLogin(
  query: Record<string, string | undefined>,
  cookies: Record<string, string>,
  key: Buffer,
  cognito: Cognito,
  deps: SpotifyDeps,
  who: (token: string) => Promise<Ctx | null> = ctxFromToken,
  now = Date.now()
): Promise<Step> {
  const nonce = boundNonce(verify('spotify-login', key, query.state), cookies, now);
  if (!nonce) return { error: WRONG_BROWSER };
  if (!query.code || !/^[\w.~-]{1,2000}$/.test(query.code)) return { error: 'The sign-in was not completed.' };
  const res = await deps.fetch(`${cognito.base}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: cognito.clientId, code: query.code, redirect_uri: cognito.callback, code_verifier: pkce(key, nonce) }),
  });
  const token = res.ok ? ((await res.json()) as { access_token?: string }).access_token : undefined;
  const ctx = token ? await who(token) : null;
  if (!ctx) return { error: 'This account may not use this service.' };
  const app = await deps.app();
  const location = withParams(AUTHORIZE_URL, {
    client_id: app.clientId,
    response_type: 'code',
    redirect_uri: `${process.env.MCP_BASE}/spotify/callback`,
    scope: SPOTIFY_SCOPES.join(' '),
    state: sign('spotify-state', key, { sub: ctx.userId, nh: hashNonce(nonce), exp: expiry(now) }),
    show_dialog: 'true',
  });
  return { location, nonce };
}

/** Back from Spotify: exchange the code and store the refresh token, encrypted, for that person. */
export async function finishConnect(
  query: Record<string, string | undefined>,
  cookies: Record<string, string>,
  key: Buffer,
  deps: SpotifyDeps,
  now = Date.now()
): Promise<{ cookie: string } | { error: string }> {
  const state = verify('spotify-state', key, query.state);
  const nonce = boundNonce(state, cookies, now);
  if (!nonce || typeof state!.sub !== 'string') return { error: WRONG_BROWSER };
  if (!query.code || query.code.length > 2000) return { error: 'Spotify was not connected.' };
  const sub = state!.sub;
  const answer = await tokenCall(deps, await deps.app(), { grant_type: 'authorization_code', code: query.code, redirect_uri: `${process.env.MCP_BASE}/spotify/callback` });
  if ('error' in answer || !answer.refresh_token) return { error: 'Spotify did not accept the sign-in. Please open the connect link again.' };
  const me = await deps.fetch('https://api.spotify.com/v1/me', { headers: { authorization: `Bearer ${answer.access_token}` } });
  if (!me.ok) return { error: 'Spotify refused this account. It must be added as a user of the Spotify app (dashboard, User Management).' };
  const { id } = (await me.json()) as { id: string };
  await deps.putToken({ userId: sub, sealed: await deps.seal(sub, answer.refresh_token), spotifyUserId: id, connectedAt: new Date(now).toISOString() });
  return { cookie: cookieName(state!.nh as string) };
}
