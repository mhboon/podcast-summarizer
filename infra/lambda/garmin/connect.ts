/**
 * Entering a Garmin Personal API key. Garmin only shows the key on its own site, so the person copies it into
 * a form here: they sign in with Cognito first, and the key goes from their browser to this server without
 * passing through Claude or the chat. It is checked with Garmin and stored encrypted for that person.
 */
import { ctxFromToken, type Ctx } from '../mcp/auth';
import { boundNonce, finishLogin, loginExpiry, startLogin, WRONG_BROWSER } from '../mcp/login';
import { cookieName, hashNonce, type Cognito } from '../mcp/oauth';
import { sign, verify } from '../mcp/signing';
import { exchangeKey, KeyRefused } from './client';
import type { GarminDeps } from './deps';

/** Printable, no spaces (it goes into a header), and short enough for KMS. */
const KEY_FORMAT = /^[!-~]{8,3000}$/;

export const startConnect = (key: Buffer, cognito: Cognito, now?: number, nonce?: string): { location: string; nonce: string } =>
  startLogin('garmin-login', key, cognito, now, nonce);

/** Whether this /callback belongs to connecting Garmin. */
export const isConnectState = (state: string | undefined, key: Buffer): boolean => !!verify('garmin-login', key, state);

/** Back from Cognito: the signed value the key form carries, naming who signed in. */
export async function afterLogin(
  query: Record<string, string | undefined>,
  cookies: Record<string, string>,
  key: Buffer,
  cognito: Cognito,
  deps: GarminDeps,
  who: (token: string) => Promise<Ctx | null> = ctxFromToken,
  now = Date.now()
): Promise<{ form: string; email: string; nonce: string } | { error: string }> {
  const login = await finishLogin('garmin-login', query, cookies, key, cognito, deps.fetch, who, now);
  if ('error' in login) return login;
  const { ctx, nonce } = login;
  return { form: sign('garmin-form', key, { sub: ctx.userId, nh: hashNonce(nonce), exp: loginExpiry(now) }), email: ctx.email, nonce };
}

/** The posted form: check the key with Garmin and store it for the person who signed in. */
export async function saveKey(
  form: URLSearchParams,
  cookies: Record<string, string>,
  key: Buffer,
  deps: GarminDeps,
  now = Date.now()
): Promise<{ cookie: string } | { error: string }> {
  const state = verify('garmin-form', key, form.get('form'));
  const nonce = boundNonce(state, cookies, now);
  if (!nonce || typeof state!.sub !== 'string') return { error: WRONG_BROWSER };
  const apiKey = (form.get('apiKey') ?? '').trim();
  if (!KEY_FORMAT.test(apiKey)) return { error: 'That does not look like a Garmin Personal API key. Please open the connect link again.' };
  await exchangeKey(deps, apiKey).catch((e: unknown) => {
    // An outage is not a bad key: only a refusal says that.
    throw e instanceof KeyRefused ? new KeyNotAccepted() : e;
  });
  const sub = state!.sub;
  await deps.putKey({ userId: sub, sealed: await deps.seal(sub, apiKey), connectedAt: new Date(now).toISOString() });
  return { cookie: cookieName(state!.nh as string) };
}

export class KeyNotAccepted extends Error {}
