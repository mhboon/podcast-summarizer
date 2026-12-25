import { UserError } from '../../../src/errors';
import type { SpotifyApp, SpotifyDeps } from './deps';

const API = 'https://api.spotify.com/v1';
export const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
export const SPOTIFY_SCOPES = ['playlist-read-private', 'playlist-modify-private', 'playlist-modify-public'];
/** A longer wait than this is reported to the caller instead of slept through. */
const MAX_RETRY_SECONDS = 5;

export const connectUrl = (): string => `${process.env.MCP_BASE}/spotify/connect`;

export class NotConnected extends UserError {
  constructor() {
    super(`Spotify is not connected (or the connection expired; Spotify ends it after 6 months). Ask the user to open ${connectUrl()} in a browser, sign in, and then try again.`);
  }
}

export interface TokenAnswer {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}

/** Calls Spotify's token endpoint. The request and answer are never logged: both carry secrets. */
export async function tokenCall(deps: SpotifyDeps, app: SpotifyApp, form: Record<string, string>): Promise<TokenAnswer | { error: string }> {
  const res = await deps.fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`,
    },
    body: new URLSearchParams(form),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<TokenAnswer> & { error?: unknown };
  if (!res.ok || typeof body.access_token !== 'string') return { error: typeof body.error === 'string' ? body.error : `http ${res.status}` };
  return body as TokenAnswer;
}

export type Query = Record<string, string | number | undefined>;

export interface Spotify {
  /** The Spotify user id of the connected account. */
  userId: string;
  request<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, query?: Query, body?: unknown): Promise<T>;
}

/** Access tokens live in memory only, per person and per connection. */
const access = new Map<string, { sealed: string; token: string; until: number }>();

async function accessToken(deps: SpotifyDeps, userId: string, force = false): Promise<{ token: string; spotifyUserId: string }> {
  const record = await deps.getToken(userId);
  if (!record) throw new NotConnected();
  const hit = access.get(userId);
  if (!force && hit && hit.sealed === record.sealed && hit.until > Date.now()) return { token: hit.token, spotifyUserId: record.spotifyUserId };

  const app = await deps.app();
  const answer = await tokenCall(deps, app, { grant_type: 'refresh_token', refresh_token: await deps.open(userId, record.sealed) });
  if ('error' in answer) {
    if (answer.error === 'invalid_grant') {
      await deps.deleteToken(userId);
      access.delete(userId);
      throw new NotConnected();
    }
    throw new UserError(`Spotify did not renew the sign-in (${answer.error}). Try again later.`);
  }
  let { sealed } = record;
  if (answer.refresh_token) {
    sealed = await deps.seal(userId, answer.refresh_token);
    await deps.putToken({ ...record, sealed });
  }
  access.set(userId, { sealed, token: answer.access_token, until: Date.now() + (answer.expires_in - 60) * 1000 });
  return { token: answer.access_token, spotifyUserId: record.spotifyUserId };
}

/** A client for one person's account. */
export async function spotifyFor(deps: SpotifyDeps, userId: string): Promise<Spotify> {
  let auth = await accessToken(deps, userId);
  return {
    userId: auth.spotifyUserId,
    async request<T>(method: string, path: string, query: Query = {}, body?: unknown): Promise<T> {
      const q = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
      const url = `${API}/${path}${q.size ? `?${q}` : ''}`;
      let renewed = false;
      for (let attempt = 0; ; attempt++) {
        const res = await deps.fetch(url, {
          method,
          headers: { authorization: `Bearer ${auth.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (res.ok) {
          const text = await res.text();
          return (text ? JSON.parse(text) : {}) as T;
        }
        if (res.status === 401 && !renewed) {
          renewed = true;
          auth = await accessToken(deps, userId, true);
          continue;
        }
        if (res.status === 429) {
          const wait = Number(res.headers.get('retry-after') ?? 1);
          if (attempt < 3 && wait <= MAX_RETRY_SECONDS) {
            await deps.sleep((wait + 1) * 1000);
            continue;
          }
          throw new UserError(`Spotify's rate limit is reached. Try again in ${Math.ceil(wait / 60)} minute(s).`);
        }
        const detail = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message;
        const why = detail ? `: ${detail.slice(0, 200)}` : '';
        if (res.status === 403) throw new UserError(`Spotify refused this${why}. The account must be listed as a user of the Spotify app, and only your own playlists can be changed.`);
        if (res.status === 404) throw new UserError(`Spotify has no such item${why}.`);
        throw new UserError(`Spotify answered ${res.status}${why}.`);
      }
    },
  };
}
