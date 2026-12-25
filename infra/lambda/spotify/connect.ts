/**
 * Connecting a Spotify account. The person signs in with Cognito first (in this browser), and only then goes
 * to Spotify, so a Spotify account can only be linked to whoever is actually sitting at the browser. Both legs
 * are tied to that browser with the same kind of cookie as the MCP sign-in: a link someone else made is useless.
 */
import { ctxFromToken, type Ctx } from '../mcp/auth';
import { boundNonce, finishLogin, loginExpiry, startLogin, WRONG_BROWSER } from '../mcp/login';
import { cookieName, hashNonce, withParams, type Cognito } from '../mcp/oauth';
import { sign, verify } from '../mcp/signing';
import { AUTHORIZE_URL, SPOTIFY_SCOPES, tokenCall } from './client';
import type { SpotifyDeps } from './deps';

export type Step = { location: string; nonce: string } | { error: string };

export const startConnect = (key: Buffer, cognito: Cognito, now?: number, nonce?: string): { location: string; nonce: string } =>
  startLogin('spotify-login', key, cognito, now, nonce);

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
  const login = await finishLogin('spotify-login', query, cookies, key, cognito, deps.fetch, who, now);
  if ('error' in login) return login;
  const { ctx, nonce } = login;
  const app = await deps.app();
  const location = withParams(AUTHORIZE_URL, {
    client_id: app.clientId,
    response_type: 'code',
    redirect_uri: `${process.env.MCP_BASE}/spotify/callback`,
    scope: SPOTIFY_SCOPES.join(' '),
    state: sign('spotify-state', key, { sub: ctx.userId, nh: hashNonce(nonce), exp: loginExpiry(now) }),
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
