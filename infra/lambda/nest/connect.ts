/**
 * Connecting Nest cameras, the same way as Spotify (see lambda/spotify/connect.ts): Cognito sign-in first, then
 * Google, both tied to the browser by a cookie, so cameras are only linked to whoever is sitting there.
 */
import { ctxFromToken, type Ctx } from '../mcp/auth';
import { boundNonce, finishLogin, loginExpiry, startLogin, WRONG_BROWSER } from '../mcp/login';
import { cookieName, hashNonce, withParams, type Cognito } from '../mcp/oauth';
import { sign, verify } from '../mcp/signing';
import { AccessRevoked, authorizeUrl, findCameras, NEST_SCOPE, tokenCall } from './client';
import { CAMERAS } from './config';
import type { NestDeps } from './deps';

const redirectUri = () => `${process.env.MCP_BASE}/nest/callback`;

export const startConnect = (key: Buffer, cognito: Cognito, now?: number, nonce?: string): { location: string; nonce: string } =>
  startLogin('nest-login', key, cognito, now, nonce);

/** Whether this /callback belongs to connecting Nest. */
export const isConnectState = (state: string | undefined, key: Buffer): boolean => !!verify('nest-login', key, state);

/** Back from Cognito: now that we know who this is, on to Google. */
export async function afterLogin(
  query: Record<string, string | undefined>,
  cookies: Record<string, string>,
  key: Buffer,
  cognito: Cognito,
  deps: NestDeps,
  who: (token: string) => Promise<Ctx | null> = ctxFromToken,
  now = Date.now()
): Promise<{ location: string; nonce: string } | { error: string }> {
  const login = await finishLogin('nest-login', query, cookies, key, cognito, deps.fetch, who, now);
  if ('error' in login) return login;
  const { ctx, nonce } = login;
  const app = await deps.app();
  const location = withParams(authorizeUrl(app), {
    client_id: app.clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    scope: NEST_SCOPE,
    // Both are needed to get a refresh token.
    access_type: 'offline',
    prompt: 'consent',
    state: sign('nest-state', key, { sub: ctx.userId, nh: hashNonce(nonce), exp: loginExpiry(now) }),
  });
  return { location, nonce };
}

/** Back from Google: store the refresh token, encrypted, for that person. */
export async function finishConnect(
  query: Record<string, string | undefined>,
  cookies: Record<string, string>,
  key: Buffer,
  deps: NestDeps,
  now = Date.now()
): Promise<{ cookie: string; cameras: string[]; missing: string[] } | { error: string }> {
  const state = verify('nest-state', key, query.state);
  const nonce = boundNonce(state, cookies, now);
  if (!nonce || typeof state!.sub !== 'string') return { error: WRONG_BROWSER };
  if (!query.code || query.code.length > 2000) return { error: 'The cameras were not connected.' };
  const sub = state!.sub;
  const app = await deps.app();
  const tokens = await tokenCall(deps, app, { grant_type: 'authorization_code', code: query.code, redirect_uri: redirectUri() }).catch((e: unknown) => {
    if (e instanceof AccessRevoked) return null;
    throw e;
  });
  if (!tokens?.refresh_token) return { error: 'Google did not accept the sign-in. Please open the connect link again.' };
  const cameras = [...new Set((await findCameras(deps, app, tokens.access_token, CAMERAS)).map((c) => c.name))];
  if (!cameras.length) return { error: `None of the cameras (${CAMERAS.join(', ')}) was shared. Open the connect link again and turn them on.` };
  await deps.putConnection({ userId: sub, sealed: await deps.seal(sub, tokens.refresh_token), connectedAt: new Date(now).toISOString() });
  return { cookie: cookieName(state!.nh as string), cameras, missing: CAMERAS.filter((c) => !cameras.includes(c)) };
}
