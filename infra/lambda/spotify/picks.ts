import type { Spotify } from './client';
import type { Pick, SpotifyDeps } from './deps';
import { latestSingle, popularTitles } from './sources';

export interface PickOptions {
  perArtist: number;
  latestSingle: boolean;
  skipVersions: boolean;
}

export interface Track {
  uri: string;
  name: string;
  artists: { name: string }[];
}

const unquote = (s: string) => s.replace(/"/g, ' ');

/** The Spotify track with this title by exactly this artist, or null. */
export async function resolveTrack(deps: SpotifyDeps, spotify: Spotify, artist: string, title: string): Promise<string | null> {
  const key = `uri#${artist.toLowerCase()}#${title.toLowerCase()}`;
  const hit = (await deps.cacheGet(key)) as { uri: string | null } | undefined;
  if (hit) return hit.uri;
  const r = await spotify.request<{ tracks: { items: Track[] } }>('GET', 'search', { q: `track:"${unquote(title)}" artist:"${unquote(artist)}"`, type: 'track', limit: 10 });
  const uri = r.tracks.items.find((t) => t.artists.some((a) => a.name.toLowerCase() === artist.toLowerCase()))?.uri ?? null;
  await deps.cachePut(key, { uri }, (uri ? 30 : 1) * 86400);
  return uri;
}

/** Per artist: the most popular tracks and, when asked, the latest single. ListenBrainz and MusicBrainz must answer before the deadline (epoch ms). */
export async function picksFor(deps: SpotifyDeps, spotify: Spotify, artist: string, opts: PickOptions, deadline: number): Promise<{ picks: Pick[]; notes: string[] }> {
  const picks: Pick[] = [];
  const notes: string[] = [];
  // Both sources look the artist up, so they can have the same thing to say.
  const note = (text?: string) => {
    if (text && !notes.includes(`${artist}: ${text}`)) notes.push(`${artist}: ${text}`);
  };
  const add = async (title: string, kind: Pick['kind']) => {
    if (picks.some((p) => p.title.toLowerCase() === title.toLowerCase())) return;
    const uri = await resolveTrack(deps, spotify, artist, title);
    picks.push({ artist, title, kind, uri });
    if (!uri) notes.push(`${artist}: "${title}" not found on Spotify`);
  };

  const popular = await popularTitles(deps, artist, opts.perArtist, opts.skipVersions, deadline);
  note(popular.note);
  for (const title of popular.titles) await add(title, 'popular');

  if (opts.latestSingle) {
    const latest = await latestSingle(deps, artist, opts.skipVersions, deadline);
    note(latest.note);
    if (latest.title) await add(latest.title, 'latest');
  }
  return { picks, notes };
}
