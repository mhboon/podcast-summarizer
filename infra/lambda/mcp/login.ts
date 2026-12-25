/**
 * Signing in with Cognito in the browser, before connecting an outside account (Spotify, Garmin) to whoever
 * is actually sitting there. The sign-in is tied to that browser with the same kind of cookie as the MCP
 * sign-in: a link someone else made is useless.
 */
import { createHash, createHmac } from 'node:crypto';
import { ctxFromToken, type Ctx } from './auth';
import { bindingOk, cookieName, hashNonce, newNonce, SCOPES, withParams, type Cognito } from './oauth';
import { notExpired, sign, verify, type Purpose } from './signing';

export const LOGIN_LIFETIME_SECONDS = 900;
export const loginExpiry = (now: number) => Math.floor(now / 1000) + LOGIN_LIFETIME_SECONDS;
export const WRONG_BROWSER = 'This sign-in does not belong to this browser, or has expired. Please open the connect link again.';

/** The PKCE verifier comes from the cookie's nonce, so it never appears in an address. */
const pkce = (purpose: Purpose, key: Buffer, nonce: string) => createHmac('sha256', key).update(`${purpose}.pkce.${nonce}`).digest('base64url');

export function startLogin(purpose: Purpose, key: Buffer, cognito: Cognito, now = Date.now(), nonce = newNonce()): { location: string; nonce: string } {
  const state = sign(purpose, key, { nh: hashNonce(nonce), exp: loginExpiry(now) });
  const challenge = createHash('sha256').update(pkce(purpose, key, nonce)).digest('base64url');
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

/** The cookie's nonce, when the signed value is ours, fresh, and from this browser. */
export function boundNonce(state: Record<string, unknown> | null, cookies: Record<string, string>, now: number): string | null {
  if (!state || !notExpired(state, now) || typeof state.nh !== 'string') return null;
  const nonce = cookies[cookieName(state.nh)];
  return nonce && bindingOk(nonce, state.nh) ? nonce : null;
}

/** Back from Cognito: who signed in, and in which browser. */
export async function finishLogin(
  purpose: Purpose,
  query: Record<string, string | undefined>,
  cookies: Record<string, string>,
  key: Buffer,
  cognito: Cognito,
  fetcher: typeof fetch,
  who: (token: string) => Promise<Ctx | null> = ctxFromToken,
  now = Date.now()
): Promise<{ ctx: Ctx; nonce: string } | { error: string }> {
  const nonce = boundNonce(verify(purpose, key, query.state), cookies, now);
  if (!nonce) return { error: WRONG_BROWSER };
  if (!query.code || !/^[\w.~-]{1,2000}$/.test(query.code)) return { error: 'The sign-in was not completed.' };
  const res = await fetcher(`${cognito.base}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: cognito.clientId, code: query.code, redirect_uri: cognito.callback, code_verifier: pkce(purpose, key, nonce) }),
  });
  const token = res.ok ? ((await res.json()) as { access_token?: string }).access_token : undefined;
  const ctx = token ? await who(token) : null;
  return ctx ? { ctx, nonce } : { error: 'This account may not use this service.' };
}
