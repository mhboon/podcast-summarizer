/** Popular tracks (Last.fm) and latest singles (MusicBrainz): Spotify's small-app tier gives neither. */
import { UserError } from '../../../src/errors';
import type { SpotifyDeps } from './deps';

const UA = 'podcast-summarizer/0.1 (personal playlist tool)';
const DAY = 86400;
export const BAD_TITLE = /\b(remix|live|edit|version|instrumental|acoustic|demo|mix|session)\b/i;

export async function popularTitles(deps: SpotifyDeps, artist: string, limit: number, skipVersions: boolean): Promise<string[]> {
  const key = `lastfm#${artist.toLowerCase()}`;
  let titles = (await deps.cacheGet(key)) as string[] | undefined;
  if (!titles) {
    const q = new URLSearchParams({ method: 'artist.gettoptracks', artist, limit: '30', autocorrect: '1', api_key: await deps.lastfmKey(), format: 'json' });
    const res = await deps.fetch(`https://ws.audioscrobbler.com/2.0/?${q}`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000) });
    const body = (await res.json().catch(() => null)) as { toptracks?: { track?: { name: string }[] }; error?: number } | null;
    // Error 6 is "artist not found"; anything else is Last.fm's problem, not an empty result to cache.
    if (!res.ok || !body || (body.error && body.error !== 6)) throw new UserError('Last.fm did not answer properly. Try again later.');
    titles = (body.toptracks?.track ?? []).map((t) => t.name);
    await deps.cachePut(key, titles, 7 * DAY);
  }
  const clean = skipVersions ? titles.filter((t) => !BAD_TITLE.test(t)) : titles;
  return (clean.length ? clean : titles).slice(0, limit);
}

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

export interface Latest {
  title: string | null;
  note?: string;
}

/** The newest MusicBrainz "single" of the exactly named artist. */
export async function latestSingle(deps: SpotifyDeps, artist: string, skipVersions: boolean): Promise<Latest> {
  const key = `mb#${skipVersions ? 'clean' : 'all'}#${artist.toLowerCase()}`;
  const hit = (await deps.cacheGet(key)) as Latest | undefined;
  if (hit) return hit;

  const quoted = artist.replace(/["\\]/g, ' ');
  const found = await musicbrainz<{ artists: { id: string; name: string; score?: number }[] }>(deps, 'artist', { query: `artist:"${quoted}"`, limit: '5' });
  const exact = found.artists.filter((a) => a.name.toLowerCase() === artist.toLowerCase() && (a.score ?? 0) >= 90);
  let result: Latest;
  if (!exact.length) result = { title: null, note: 'no exact artist on MusicBrainz' };
  else {
    const groups = await musicbrainz<{ 'release-groups': { title: string; 'first-release-date'?: string }[] }>(deps, 'release-group', { artist: exact[0].id, type: 'single', limit: '100' });
    const dated = groups['release-groups'].filter((g) => g['first-release-date']);
    const clean = skipVersions ? dated.filter((g) => !BAD_TITLE.test(g.title)) : dated;
    const pool = (clean.length ? clean : dated).sort((a, b) => b['first-release-date']!.localeCompare(a['first-release-date']!));
    result = pool.length
      ? { title: pool[0].title, ...(exact.length > 1 ? { note: 'several artists share this name' } : {}) }
      : { title: null, note: 'no singles on MusicBrainz' };
  }
  await deps.cachePut(key, result, DAY);
  return result;
}
