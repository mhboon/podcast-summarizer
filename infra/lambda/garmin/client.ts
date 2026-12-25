/**
 * Garmin's Personal API, read only. The endpoints follow Garmin's own client,
 * github.com/garmin/connect-personal-api-python. The key and tokens are never logged.
 */
import { UserError } from '../../../src/errors';
import type { GarminDeps } from './deps';

const API = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
/** A call that hangs must not use up the Lambda's whole time. */
const TIMEOUT_MS = 10_000;

export const connectUrl = (): string => `${process.env.MCP_BASE}/garmin/connect`;
export const KEY_PAGE = 'https://connect.garmin.com/app/settings/personalApiToken';

export class NotConnected extends UserError {
  constructor() {
    super(`Garmin is not connected. Ask the user to open ${connectUrl()} in a browser, sign in and enter their Garmin Personal API key there. They must not paste the key into the chat.`);
  }
}

export class KeyRefused extends UserError {
  constructor() {
    super(`Garmin no longer accepts the stored key (expired or revoked). Ask the user to create a new one at ${KEY_PAGE} and enter it at ${connectUrl()}, not in the chat.`);
  }
}

export class RateLimited extends UserError {
  constructor() {
    super("Garmin's rate limit is reached. Wait a while before asking again.");
  }
}

export interface BearerToken {
  token: string;
  /** Epoch milliseconds. */
  until: number;
}

/** When the token stops being used: a minute before its own `exp`. */
function until(token: string): number {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { exp?: unknown };
    if (typeof exp === 'number') return exp * 1000 - 60_000;
  } catch {
    // not a JWT we can read: fall through
  }
  return Date.now() + 5 * 60_000;
}

export async function exchangeKey(deps: GarminDeps, apiKey: string): Promise<BearerToken> {
  const res = await deps.fetch(`${API}${TOKEN_PATH}`, { method: 'POST', headers: { accept: '*/*', authorization: `ApiKey ${apiKey}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 401 || res.status === 403) throw new KeyRefused();
  if (!res.ok) throw new UserError(`Garmin did not give an access token (http ${res.status}). Try again later.`);
  const token = (await res.text()).trim();
  if (!/^[\w.~+/=-]+$/.test(token)) throw new UserError('Garmin did not give a usable access token.');
  return { token, until: until(token) };
}

/** Access tokens live in memory only, per person and per stored key. */
const access = new Map<string, BearerToken & { sealed: string }>();

async function accessToken(deps: GarminDeps, userId: string, force = false): Promise<string> {
  const record = await deps.getKey(userId);
  if (!record) throw new NotConnected();
  const hit = access.get(userId);
  if (!force && hit && hit.sealed === record.sealed && hit.until > Date.now()) return hit.token;
  const bearer = await exchangeKey(deps, await deps.open(userId, record.sealed));
  access.set(userId, { ...bearer, sealed: record.sealed });
  return bearer.token;
}

export type Get = (path: string, query?: Record<string, string | number | undefined>) => Promise<unknown>;

/** GET requests on one person's account. */
export async function garminFor(deps: GarminDeps, userId: string): Promise<Get> {
  let token = await accessToken(deps, userId);
  return async (path, query = {}) => {
    const q = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    const url = `${API}${path}${q.size ? `?${q}` : ''}`;
    for (let renewed = false; ; renewed = true) {
      const res = await deps.fetch(url, { headers: { accept: 'application/json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.ok) {
        const text = await res.text();
        return text ? (JSON.parse(text) as unknown) : null;
      }
      if (res.status === 401 && !renewed) {
        token = await accessToken(deps, userId, true);
        continue;
      }
      if (res.status === 429) throw new RateLimited();
      if (res.status === 403) throw new UserError('Garmin refused access to this data.');
      if (res.status === 404) throw new UserError('Garmin has no such item.');
      throw new UserError(`Garmin answered ${res.status}. A shorter date range may help.`);
    }
  };
}
