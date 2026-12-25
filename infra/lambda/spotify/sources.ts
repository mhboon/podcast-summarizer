/** Popular tracks (ListenBrainz) and latest singles (MusicBrainz): Spotify's small-app tier gives neither. */
import { UserError } from '../../../src/errors';
import type { SpotifyDeps } from './deps';

const UA = 'podcast-summarizer/0.1 (personal playlist tool)';
const DAY = 86400;
/** More than anyone asks for, so there is something left after skipping versions. */
const KEPT_TITLES = 30;
export const BAD_TITLE = /\b(remix|live|edit|version|instrumental|acoustic|demo|mix|session)\b/i;

let lastMusicBrainz = 0;

/** MusicBrainz asks for at most about one request per second. */
async function musicbrainz<T>(deps: SpotifyDeps, path: string, params: Record<string, string>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = 1100 - (Date.now() - lastMusicBrainz);
    if (wait > 0) await deps.sleep(wait);
    lastMusicBrainz = Date.now();
    const res = await deps.fetch(`https://musicbrainz.org/ws/2/${path}?${new URLSearchParams({ ...params, fmt: 'json' })}`, {
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return (await res.json()) as T;
    if (res.status !== 429 && res.status !== 503) break;
    await deps.sleep(2000 * (attempt + 1));
  }
  throw new UserError('MusicBrainz did not answer. Try again later.');
}

interface Artist {
  id: string | null;
  note?: string;
}

/** The MusicBrainz id of the exactly named artist; both sources below go by it. */
async function findArtist(deps: SpotifyDeps, artist: string): Promise<Artist> {
  const key = `mbid#${artist.toLowerCase()}`;
  const hit = (await deps.cacheGet(key)) as Artist | undefined;
  if (hit) return hit;

  const quoted = artist.replace(/["\\]/g, ' ');
  const found = await musicbrainz<{ artists: { id: string; name: string; score?: number }[] }>(deps, 'artist', { query: `artist:"${quoted}"`, limit: '5' });
  const exact = found.artists.filter((a) => a.name.toLowerCase() === artist.toLowerCase() && (a.score ?? 0) >= 90);
  const result: Artist = !exact.length
    ? { id: null, note: 'no exact artist on MusicBrainz' }
    : { id: exact[0].id, ...(exact.length > 1 ? { note: 'several artists share this name' } : {}) };
  await deps.cachePut(key, result, result.id ? 7 * DAY : DAY);
  return result;
}

/** ListenBrainz says in its headers how long to wait once its allowance is used up. */
async function topRecordings(deps: SpotifyDeps, artistId: string): Promise<{ recording_name: string }[]> {
  const token = await deps.listenbrainzToken();
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await deps.fetch(`https://api.listenbrainz.org/1/popularity/top-recordings-for-artist/${encodeURIComponent(artistId)}`, {
      headers: { 'user-agent': UA, authorization: `Token ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 429) {
      await deps.sleep(1000 * Math.min(Number(res.headers.get('x-ratelimit-reset-in')) || 2, 10));
      continue;
    }
    if (res.status === 401) throw new UserError('ListenBrainz refused the server\'s token. The admin must replace it.');
    const body = (await res.json().catch(() => null)) as unknown;
    // Anything odd is ListenBrainz's problem, not an empty result to cache.
    if (!res.ok || !Array.isArray(body)) break;
    return body as { recording_name: string }[];
  }
  throw new UserError('ListenBrainz did not answer properly. Try again later.');
}

export interface Popular {
  titles: string[];
  note?: string;
}

/** The artist's most listened titles on ListenBrainz, most listened first. */
export async function popularTitles(deps: SpotifyDeps, artist: string, limit: number, skipVersions: boolean): Promise<Popular> {
  const key = `lb#${artist.toLowerCase()}`;
  let all = (await deps.cacheGet(key)) as Popular | undefined;
  if (!all) {
    const { id, note } = await findArtist(deps, artist);
    if (!id) return { titles: [], note };
    // Several recordings can carry one title.
    const unique = new Map<string, string>();
    for (const r of await topRecordings(deps, id)) {
      const lower = r.recording_name.toLowerCase();
      if (!unique.has(lower)) unique.set(lower, r.recording_name);
    }
    all = { titles: [...unique.values()].slice(0, KEPT_TITLES), ...(note ? { note } : {}) };
    if (!all.titles.length) all.note = 'not on ListenBrainz';
    await deps.cachePut(key, all, 7 * DAY);
  }
  const clean = skipVersions ? all.titles.filter((t) => !BAD_TITLE.test(t)) : all.titles;
  return { ...all, titles: (clean.length ? clean : all.titles).slice(0, limit) };
}

export interface Latest {
  title: string | null;
  note?: string;
}

/** The newest MusicBrainz "single" of the exactly named artist. */
export async function latestSingle(deps: SpotifyDeps, artist: string, skipVersions: boolean): Promise<Latest> {
  const key = `mb#${skipVersions ? 'clean' : 'all'}#${artist.toLowerCase()}`;
  const hit = (await deps.cacheGet(key)) as Latest | undefined;
  if (hit) return hit;

  const found = await findArtist(deps, artist);
  let result: Latest;
  if (!found.id) result = { title: null, note: found.note };
  else {
    const groups = await musicbrainz<{ 'release-groups': { title: string; 'first-release-date'?: string }[] }>(deps, 'release-group', { artist: found.id, type: 'single', limit: '100' });
    const dated = groups['release-groups'].filter((g) => g['first-release-date']);
    const clean = skipVersions ? dated.filter((g) => !BAD_TITLE.test(g.title)) : dated;
    const pool = (clean.length ? clean : dated).sort((a, b) => b['first-release-date']!.localeCompare(a['first-release-date']!));
    result = pool.length
      ? { title: pool[0].title, ...(found.note ? { note: found.note } : {}) }
      : { title: null, note: 'no singles on MusicBrainz' };
  }
  await deps.cachePut(key, result, DAY);
  return result;
}
