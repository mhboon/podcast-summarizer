/** Adding and removing songs by artist and title, in any playlist the person owns. */
import { UserError } from '../../../src/errors';
import type { Spotify } from './client';
import type { SpotifyDeps } from './deps';
import type { Track } from './picks';
import { addItems, createPlaylist, findOwnPlaylist, ownPlaylist, playlistId, playlistLink, removeItems, type Playlist } from './playlists';

export const MAX_SONGS = 50;
export const MAX_SKIP_PLAYLISTS = 10;
/** The request is cut off at 25 seconds, so stop in time and say what is left. */
const BUDGET_MS = 18_000;
const MAX_TRACKS_READ = 10_000;

export interface Song {
  artist: string;
  title: string;
}

export interface SongChange {
  /** Id, URI, link or exact name of an existing playlist of the person. */
  playlist?: string;
  newPlaylist?: string;
  public: boolean;
  add: Song[];
  remove: Song[];
  /** Songs that are in any of these are not added. */
  skipIn: string[];
  dryRun: boolean;
}

const plain = (s: string) =>
  s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, ' ').trim();

/** The same song under another release: "(feat. X)", "- 2011 Remaster", "- Radio Edit". Live and remixes stay different. */
export const titleKey = (title: string): string =>
  plain(title)
    .replace(/\s*[([](?:feat|ft|with)\b[^)\]]*[)\]]/g, '')
    .replace(/\s*[([][^)\]]*remaster[^)\]]*[)\]]/g, '')
    .replace(/\s+-\s+(?:[^-]*remaster[^-]*|radio edit|single version|album version)$/g, '')
    .replace(/\s+(?:feat|ft)\.? .*$/, '')
    .trim();

/** A list may write "A & B" or "A feat. B" where Spotify has separate artists (and some names contain "&"). */
const artistKeys = (artist: string): string[] => [plain(artist), ...plain(artist).split(/\s*(?:,|&|\+| feat\.? | ft\.? | x | and )\s*/).filter(Boolean)];

const isSong = (t: Track, song: Song) => titleKey(t.name) === titleKey(song.title) && t.artists.some((a) => artistKeys(song.artist).includes(plain(a.name)));

/** An id, URI or link is taken as such; anything else is the name of one of the person's playlists. */
async function findPlaylist(spotify: Spotify, ref: string): Promise<string> {
  if (/^(spotify:|https:\/\/)/.test(ref)) return playlistId(ref);
  const byName = await findOwnPlaylist(spotify, ref);
  if (byName) return byName.id;
  if (/^[A-Za-z0-9]{22}$/.test(ref)) return ref;
  throw new UserError(`You have no playlist called "${ref}". Give its link, or check the name with spotify_list_playlists.`);
}

async function tracksOf(spotify: Spotify, id: string, deadline: number): Promise<Track[]> {
  const found: Track[] = [];
  for (let offset = 0; offset < MAX_TRACKS_READ; offset += 50) {
    // Half an answer would add songs that are already there, so this is all or nothing.
    if (Date.now() > deadline) throw new UserError('These playlists are too large to read in one go. Compare against fewer at a time.');
    const page = await spotify.request<{ items: { item?: Track | null; track?: Track | null }[]; next: string | null }>('GET', `playlists/${id}/items`, { limit: 50, offset });
    for (const i of page.items) {
      const t = i.item ?? i.track;
      if (t?.uri && t.artists) found.push(t);
    }
    if (!page.next) return found;
  }
  throw new UserError(`A playlist has more than ${MAX_TRACKS_READ} tracks, which is too many to compare.`);
}

async function search(deps: SpotifyDeps, spotify: Spotify, song: Song): Promise<Track | null> {
  const key = `song#${plain(song.artist)}#${titleKey(song.title)}`;
  const hit = (await deps.cacheGet(key)) as { track: Track | null } | undefined;
  if (hit) return hit.track;
  const clean = (s: string) => s.replace(/"/g, ' ');
  let found: Track | null = null;
  // First with the artist as written, then with the first name only ("A & B").
  for (const artist of [...new Set([plain(song.artist), artistKeys(song.artist)[1]])]) {
    const r = await spotify.request<{ tracks: { items: Track[] } }>('GET', 'search', { q: `track:"${clean(titleKey(song.title))}" artist:"${clean(artist)}"`, type: 'track', limit: 10 });
    const t = r.tracks.items.find((x) => isSong(x, song));
    if (t) {
      found = { uri: t.uri, name: t.name, artists: t.artists.map((a) => ({ name: a.name })) };
      break;
    }
  }
  await deps.cachePut(key, { track: found }, (found ? 30 : 1) * 86400);
  return found;
}

const label = (t: Track) => ({ artist: t.artists.map((a) => a.name).join(', '), title: t.name, uri: t.uri });

export async function changeSongs(deps: SpotifyDeps, spotify: Spotify, change: SongChange, budgetMs = BUDGET_MS) {
  const deadline = Date.now() + budgetMs;
  let target: Playlist | null = null;
  if (change.newPlaylist) {
    if (await findOwnPlaylist(spotify, change.newPlaylist)) throw new UserError(`You already have a playlist called "${change.newPlaylist}". Give it as playlist to change it.`);
  } else {
    target = await ownPlaylist(spotify, await findPlaylist(spotify, change.playlist!));
  }
  const current = target ? await tracksOf(spotify, target.id, deadline) : [];
  const others: Track[] = [];
  if (change.add.length) {
    for (const ref of change.skipIn) others.push(...(await tracksOf(spotify, await findPlaylist(spotify, ref), deadline)));
  }

  // Removing matches what is in the playlist itself, so nothing needs searching.
  const removed = new Map<string, Track>();
  const notInPlaylist: Song[] = [];
  for (const song of change.remove) {
    const hits = current.filter((t) => isSong(t, song));
    if (!hits.length) notInPlaylist.push(song);
    for (const t of hits) removed.set(t.uri, t);
  }

  const add = new Map<string, Track>();
  const skipped: Song[] = [];
  const notFound: Song[] = [];
  const notProcessed: Song[] = [];
  const known = [...current.filter((t) => !removed.has(t.uri)), ...others];
  for (const song of change.add) {
    if (known.some((t) => isSong(t, song))) {
      skipped.push(song);
      continue;
    }
    if (Date.now() > deadline) {
      notProcessed.push(song);
      continue;
    }
    const t = await search(deps, spotify, song);
    if (!t) notFound.push(song);
    else if (known.some((k) => k.uri === t.uri) || add.has(t.uri)) skipped.push(song);
    else add.set(t.uri, t);
  }

  let url = target ? playlistLink(target) : undefined;
  if (!change.dryRun) {
    if (!target && add.size) {
      target = await createPlaylist(spotify, change.newPlaylist!, '', change.public);
      url = playlistLink(target);
    }
    if (target && removed.size) await removeItems(spotify, target.id, [...removed.keys()]);
    if (target && add.size) await addItems(spotify, target.id, [...add.keys()]);
  }
  return {
    playlist: target?.name ?? change.newPlaylist,
    ...(url ? { url } : {}),
    dry_run: change.dryRun,
    [change.dryRun ? 'would_add' : 'added']: [...add.values()].map(label),
    [change.dryRun ? 'would_remove' : 'removed']: [...removed.values()].map(label),
    ...(skipped.length ? { skipped_already_there: skipped } : {}),
    ...(notFound.length ? { not_found_on_spotify: notFound } : {}),
    ...(notInPlaylist.length ? { not_in_playlist: notInPlaylist } : {}),
    ...(notProcessed.length ? { not_processed: notProcessed, note: 'Out of time: call again with the not_processed songs.' } : {}),
  };
}
