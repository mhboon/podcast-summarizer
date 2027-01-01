import { randomUUID } from 'node:crypto';
import { UserError } from '../../../src/errors';
import type { Ctx } from '../mcp/auth';
import type { ToolDef, ToolResult } from '../mcp/protocol';
import { connectUrl, spotifyFor, type Spotify } from './client';
import type { BuildParams, Pick, SpotifyDeps } from './deps';
import { picksFor, type Track } from './picks';
import { addItems, createPlaylist, myPlaylists, ownPlaylist, playlistId, playlistLink, removeItems, replaceItems, type Playlist } from './playlists';
import { changeSongs, MAX_SKIP_PLAYLISTS, MAX_SONGS, type Song } from './songs';

/** Artists answered right away; more than this is a build job (the request would time out). */
export const MAX_DIRECT_ARTISTS = 3;
export const MAX_BUILD_ARTISTS = 100;
export const MAX_BUILDS_PER_DAY = 20;
/** The worker runs 10 minutes at most; a build still unfinished after this is dead. */
export const BUILD_STALE_SECONDS = 15 * 60;
/** The request is cut off at 25 seconds: ListenBrainz and MusicBrainz get this much of it for all artists together. */
const LOOKUP_BUDGET_MS = 16_000;
const MAX_URIS = 500;
const URI = /^spotify:(track|episode):[A-Za-z0-9]{10,40}$/;
const CATALOG_URI = /^spotify:(track|album|artist):([A-Za-z0-9]{10,40})$/;

const str = (description: string) => ({ type: 'string', description });
const bool = (description: string) => ({ type: 'boolean', description });
const int = (minimum: number, maximum: number | undefined, description: string) => ({ type: 'integer', minimum, ...(maximum ? { maximum } : {}), description });
const list = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const CHANGE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const PLAYLIST = str('Playlist id, spotify:playlist:… URI or open.spotify.com link');

/** Sent to the client when it connects. */
export const SPOTIFY_INSTRUCTIONS =
  'Spotify: work in batches, never one song or one artist at a time when a batch will do. ' +
  `Songs known by artist and title: collect them all first, then call spotify_change_songs with up to ${MAX_SONGS} per call. It finds them on Spotify itself, so do not search for each one first. ` +
  `Track URIs: pass up to ${MAX_URIS} in one spotify_edit_playlist_tracks or spotify_create_playlist call. ` +
  'Popular tracks: by default, find them with your own web search of the artist on Last.fm and pass the titles to spotify_change_songs; for a latest single, spotify_search and spotify_get show what an artist released. ' +
  'spotify_popular_tracks and spotify_build_playlist rank by ListenBrainz instead: use them only when the user asks for ListenBrainz. ' +
  'If you cannot search the web or find nothing on Last.fm, say so and offer ListenBrainz. ' +
  `With ListenBrainz and more than ${MAX_DIRECT_ARTISTS} artists: one spotify_build_playlist call with all of them (up to ${MAX_BUILD_ARTISTS}), not repeated spotify_popular_tracks calls. ` +
  'Changes are previewed first: show the user the dry run, then repeat the same call with dry_run false.';

export const SPOTIFY_TOOLS: ToolDef[] = [
  {
    name: 'spotify_status',
    description: "Whether the user's Spotify account is connected, and the link to connect it (the user opens it in a browser).",
    inputSchema: obj({}),
    annotations: READ,
  },
  {
    name: 'spotify_search',
    description: 'Searches the Spotify catalog for tracks, artists or albums, to explore or to pick between versions. Returns at most 10 per call; use offset for more. To put known songs in a playlist, do not search one by one: give them all to spotify_change_songs.',
    inputSchema: obj({ query: str('Search text; Spotify filters such as artist:, year:2025 or genre: work'), type: { type: 'string', enum: ['track', 'artist', 'album'], description: 'Default track' }, offset: int(0, 1000, 'Default 0') }, ['query']),
    annotations: READ,
  },
  {
    name: 'spotify_get',
    description: "Looks up a track, an album (with its tracks) or an artist (with their albums and singles) by its spotify: URI.",
    inputSchema: obj({ uri: str('spotify:track:…, spotify:album:… or spotify:artist:…') }, ['uri']),
    annotations: READ,
  },
  {
    name: 'spotify_list_playlists',
    description: "The user's playlists (their own and followed ones), optionally only those whose name contains a text.",
    inputSchema: obj({ query: str('Only names containing this text'), offset: int(0, undefined, 'Where to continue') }),
    annotations: READ,
  },
  {
    name: 'spotify_get_playlist',
    description: "A playlist's details and its tracks, 50 at a time.",
    inputSchema: obj({ playlist: PLAYLIST, offset: int(0, undefined, 'Where to continue') }, ['playlist']),
    annotations: READ,
  },
  {
    name: 'spotify_create_playlist',
    description: 'Creates a playlist on the user\'s account, private unless public is true. Give all its tracks in this one call.',
    inputSchema: obj({ name: str('Playlist name'), description: str('Optional'), public: bool('Default false'), uris: list('Track URIs to put in it') }, ['name']),
    annotations: ADD,
  },
  {
    name: 'spotify_update_playlist',
    description: "Renames one of the user's own playlists, or changes its description or visibility.",
    inputSchema: obj({ playlist: PLAYLIST, name: str('New name'), description: str('New description'), public: bool('Public or private') }, ['playlist']),
    annotations: CHANGE,
  },
  {
    name: 'spotify_edit_playlist_tracks',
    description: "Changes the tracks of one of the user's own playlists: add and/or remove, or replace_with to set the whole list (the old tracks are gone). Put all changes in one call. Confirm with the user before removing or replacing.",
    inputSchema: obj(
      { playlist: PLAYLIST, add: list('Track URIs to add'), position: int(0, undefined, 'Where to insert added tracks; default at the end'), remove: list('Track URIs to remove (every occurrence)'), replace_with: list('The new full list of track URIs') },
      ['playlist']
    ),
    annotations: CHANGE,
  },
  {
    name: 'spotify_change_songs',
    description:
      `Adds and/or removes songs by artist and title in any playlist the user owns, or in a new one. Use it for lists you found elsewhere (charts, end-of-year lists): read and combine those yourself, then pass the songs here in as few calls as possible, ${MAX_SONGS} per call; it does the searching. skip_in leaves out songs that are already in those playlists (the target playlist is always checked). dry_run is true unless you say otherwise: show the result, then call again with dry_run false. For a new playlist of more than ${MAX_SONGS} songs, create it with the first call and pass it as playlist in the next ones.`,
    inputSchema: obj(
      {
        playlist: str('An existing playlist of the user: link, URI, id or exact name'),
        new_playlist: str('Or the name of a playlist to create'),
        public: bool('Visibility of a new playlist; default false'),
        add: { type: 'array', description: '{"artist":"…","title":"…"}', items: { type: 'object' } },
        remove: { type: 'array', description: '{"artist":"…","title":"…"}: every version of it in the playlist goes', items: { type: 'object' } },
        skip_in: list('Playlists (link, URI, id or exact name) whose songs are not added'),
        dry_run: bool('Only report, change nothing; default true'),
      }
    ),
    annotations: CHANGE,
  },
  {
    name: 'spotify_popular_tracks',
    description: `Only when the user asks for ListenBrainz (otherwise web search Last.fm and use spotify_change_songs). Each artist's most popular tracks (from ListenBrainz) and optionally their latest single (MusicBrainz), with Spotify URIs. At most ${MAX_DIRECT_ARTISTS} artists per call; for more, use spotify_build_playlist with dry_run.`,
    inputSchema: obj(
      { artists: list('Exact artist names'), per_artist: int(1, 5, 'Popular tracks per artist, default 3'), latest_single: bool('Also the latest single; default false'), skip_versions: bool('Skip live, remix, edit and similar titles; default true') },
      ['artists']
    ),
    annotations: READ,
  },
  {
    name: 'spotify_build_playlist',
    description:
      `Only when the user asks for ListenBrainz (otherwise web search Last.fm and use spotify_change_songs). Builds a playlist from a list of artists (for example a festival lineup): per artist the most popular track(s) and the latest single. Runs in the background and returns a build_id; follow it with spotify_get_build. dry_run is true unless you say otherwise: show the user the picks first, then run it again with dry_run false (quick, the picks are remembered). At most ${MAX_BUILD_ARTISTS} artists.`,
    inputSchema: obj(
      {
        name: str('Playlist name'),
        artists: list('Exact artist names, in playlist order'),
        per_artist: int(1, 5, 'Popular tracks per artist, default 1'),
        latest_single: bool('Also the latest single; default true'),
        skip_versions: bool('Skip live, remix, edit and similar titles; default true'),
        public: bool('Visibility of a new playlist; default false'),
        dry_run: bool('Only pick, write nothing; default true'),
        replace_existing: bool('If the user has a playlist with this name, replace all its tracks; default false'),
      },
      ['name', 'artists']
    ),
    annotations: CHANGE,
  },
  {
    name: 'spotify_get_build',
    description: 'Progress and result of spotify_build_playlist: the picks, what was not found, and the playlist link.',
    inputSchema: obj({ build_id: str('From spotify_build_playlist') }, ['build_id']),
    annotations: READ,
  },
];

export const isSpotifyTool = (name: string): boolean => SPOTIFY_TOOLS.some((t) => t.name === name);

const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });

function text(args: Record<string, unknown>, key: string, max = 200): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > max) throw new UserError(`${key} must be text of at most ${max} characters.`);
  return v.trim();
}
function required(args: Record<string, unknown>, key: string, max?: number): string {
  const v = text(args, key, max);
  if (!v) throw new UserError(`${key} is required.`);
  return v;
}
function number(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new UserError(`${key} must be a whole number from ${min} to ${max}.`);
  return v;
}
/** Anything but a real true or false is refused: "false" as text must never switch a dry run off or on. */
function flag(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'boolean') throw new UserError(`${key} must be true or false.`);
  return v;
}
function uris(args: Record<string, unknown>, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > MAX_URIS || !v.every((u) => typeof u === 'string' && URI.test(u))) {
    throw new UserError(`${key} must be a list of at most ${MAX_URIS} spotify:track:… URIs.`);
  }
  return v as string[];
}
function artistNames(args: Record<string, unknown>, max: number): string[] {
  const v = args.artists;
  if (!Array.isArray(v) || !v.every((a) => typeof a === 'string' && a.trim() && a.length <= 100)) throw new UserError('artists must be a list of names.');
  const names = [...new Map((v as string[]).map((a) => [a.trim().toLowerCase(), a.trim()])).values()];
  if (!names.length || names.length > max) throw new UserError(`Give between 1 and ${max} artists.`);
  return names;
}

function songs(args: Record<string, unknown>, key: string): Song[] {
  const v = args[key] ?? [];
  const valid = (x: unknown) => {
    const s = x as Partial<Song> | null;
    return !!s && typeof s.artist === 'string' && typeof s.title === 'string' && !!s.artist.trim() && !!s.title.trim() && s.artist.length <= 200 && s.title.length <= 200;
  };
  if (!Array.isArray(v) || v.length > MAX_SONGS || !v.every(valid)) throw new UserError(`${key} must be a list of at most ${MAX_SONGS} {"artist","title"} objects.`);
  return (v as Song[]).map((s) => ({ artist: s.artist.trim(), title: s.title.trim() }));
}

interface Album { uri: string; name: string; release_date?: string; album_type?: string; artists?: { name: string }[] }
interface Artist { uri: string; name: string; genres?: string[] }
type FullTrack = Track & { album?: Album; duration_ms?: number };

const names = (a?: { name: string }[]) => (a ?? []).map((x) => x.name).join(', ');
const track = (t: FullTrack) => ({ uri: t.uri, title: t.name, artists: names(t.artists), ...(t.album ? { album: t.album.name, released: t.album.release_date } : {}) });
const album = (a: Album) => ({ uri: a.uri, name: a.name, type: a.album_type, released: a.release_date, ...(a.artists ? { artists: names(a.artists) } : {}) });
const artist = (a: Artist) => ({ uri: a.uri, name: a.name, ...(a.genres?.length ? { genres: a.genres } : {}) });
const playlist = (p: Playlist, me: string) => ({
  id: p.id,
  name: p.name,
  ...(p.description ? { description: p.description } : {}),
  public: p.public,
  yours: p.owner?.id === me,
  tracks: p.items?.total ?? p.tracks?.total,
  url: playlistLink(p),
});

async function get(spotify: Spotify, uri: string) {
  const m = CATALOG_URI.exec(uri);
  if (!m) throw new UserError('uri must be spotify:track:…, spotify:album:… or spotify:artist:….');
  const [, kind, id] = m;
  if (kind === 'track') return track(await spotify.request<FullTrack>('GET', `tracks/${id}`));
  if (kind === 'album') {
    const a = await spotify.request<Album & { tracks: { items: Track[]; total: number } }>('GET', `albums/${id}`);
    return { ...album(a), total_tracks: a.tracks.total, tracks: a.tracks.items.map((t) => track(t)) };
  }
  const a = await spotify.request<Artist>('GET', `artists/${id}`);
  const albums = await spotify.request<{ items: Album[]; total: number }>('GET', `artists/${id}/albums`, { include_groups: 'album,single', limit: 10 });
  return { ...artist(a), total_releases: albums.total, releases: albums.items.map(album) };
}

export async function runSpotifyTool(ctx: Ctx, name: string, args: Record<string, unknown>, deps: SpotifyDeps): Promise<ToolResult> {
  try {
    return ok(await run(ctx, name, args, deps));
  } catch (e) {
    if (e instanceof UserError) return { content: [{ type: 'text', text: e.message }], isError: true };
    console.error('tool failed', name, e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error');
    return { content: [{ type: 'text', text: 'Something went wrong on the server. Try again; if it keeps happening, tell the admin.' }], isError: true };
  }
}

async function run(ctx: Ctx, name: string, args: Record<string, unknown>, deps: SpotifyDeps): Promise<unknown> {
  const lookupDeadline = Date.now() + LOOKUP_BUDGET_MS;
  if (name === 'spotify_status') {
    const record = await deps.getToken(ctx.userId);
    return record ? { connected: true, since: record.connectedAt, reconnect_url: connectUrl() } : { connected: false, connect_url: connectUrl() };
  }
  if (name === 'spotify_get_build') {
    const b = await deps.getBuild(required(args, 'build_id'));
    // Builds are private: "not yours" reads the same as "not there".
    if (!b || b.userId !== ctx.userId) throw new UserError('No build with that id.');
    const dead = (b.status === 'queued' || b.status === 'running') && b.startedAt < Math.floor(Date.now() / 1000) - BUILD_STALE_SECONDS;
    return {
      build_id: b.buildId,
      status: dead ? 'failed' : b.status,
      name: b.params.name,
      dry_run: b.params.dryRun,
      progress: `${b.done}/${b.params.artists.length} artists`,
      ...(dead ? { error: 'It stopped without finishing. Start the build again.' } : b.error ? { error: b.error } : {}),
      ...(b.playlist ? { playlist: b.playlist } : {}),
      ...(b.status === 'ready' || b.status === 'failed' ? { picks: b.picks.map(describePick), notes: b.notes } : {}),
    };
  }

  // Everything else needs a connected account; this throws with the connect link when there is none.
  const spotify = await spotifyFor(deps, ctx.userId);
  switch (name) {
    case 'spotify_search': {
      const type = text(args, 'type') ?? 'track';
      if (!['track', 'artist', 'album'].includes(type)) throw new UserError('type must be track, artist or album.');
      const r = await spotify.request<Record<string, { items: unknown[]; total: number }>>('GET', 'search', { q: required(args, 'query'), type, limit: 10, offset: number(args, 'offset', 0, 0, 1000) });
      const page = r[`${type}s`];
      const describe: (x: unknown) => object = type === 'track' ? (x: unknown) => track(x as FullTrack) : type === 'album' ? (x: unknown) => album(x as Album) : (x: unknown) => artist(x as Artist);
      return { total: page.total, results: page.items.map(describe) };
    }
    case 'spotify_get':
      return get(spotify, required(args, 'uri'));
    case 'spotify_list_playlists': {
      const query = text(args, 'query')?.toLowerCase();
      let offset = number(args, 'offset', 0, 0, 10_000);
      const found: ReturnType<typeof playlist>[] = [];
      let next: number | undefined;
      // Without a filter one page; with one, keep looking (but stay well within the request time).
      for (let pages = 0; pages < (query ? 10 : 1); pages++) {
        const page = await myPlaylists(spotify, offset);
        for (const p of page.items) if (p && (!query || p.name.toLowerCase().includes(query))) found.push(playlist(p, spotify.userId));
        offset += 50;
        next = page.next ? offset : undefined;
        if (!page.next) break;
      }
      return { playlists: found, ...(next !== undefined ? { continue_with_offset: next } : {}) };
    }
    case 'spotify_get_playlist': {
      const id = playlistId(required(args, 'playlist'));
      const offset = number(args, 'offset', 0, 0, 100_000);
      const p = await spotify.request<Playlist>('GET', `playlists/${id}`);
      const page = await spotify.request<{ items: { item?: FullTrack | null; track?: FullTrack | null }[]; next: string | null; total: number }>('GET', `playlists/${id}/items`, { limit: 50, offset });
      return {
        ...playlist(p, spotify.userId),
        tracks: page.total,
        offset,
        items: page.items.flatMap((i) => {
          const t = i.item ?? i.track;
          return t?.uri ? [track(t)] : [];
        }),
        ...(page.next ? { continue_with_offset: offset + 50 } : {}),
      };
    }
    case 'spotify_create_playlist': {
      const title = required(args, 'name', 100);
      const tracks = uris(args, 'uris') ?? [];
      const p = await createPlaylist(spotify, title, text(args, 'description', 300) ?? '', flag(args, 'public', false));
      await addItems(spotify, p.id, tracks);
      return { id: p.id, name: title, url: playlistLink(p), tracks_added: tracks.length };
    }
    case 'spotify_update_playlist': {
      const change: Record<string, unknown> = {};
      const title = text(args, 'name', 100);
      const description = text(args, 'description', 300);
      if (title) change.name = title;
      if (description !== undefined) change.description = description;
      if (args.public !== undefined) change.public = flag(args, 'public', false);
      if (!Object.keys(change).length) throw new UserError('Give a name, description or public to change.');
      const p = await ownPlaylist(spotify, required(args, 'playlist'));
      await spotify.request('PUT', `playlists/${p.id}`, {}, change);
      return { id: p.id, changed: change };
    }
    case 'spotify_edit_playlist_tracks': {
      const add = uris(args, 'add');
      const remove = uris(args, 'remove');
      const replace = uris(args, 'replace_with');
      if (replace ? add || remove : !add?.length && !remove?.length) throw new UserError('Give add and/or remove, or replace_with on its own.');
      const position = args.position === undefined ? undefined : number(args, 'position', 0, 0, 100_000);
      const p = await ownPlaylist(spotify, required(args, 'playlist'));
      if (replace) await replaceItems(spotify, p.id, replace);
      if (remove?.length) await removeItems(spotify, p.id, remove);
      if (add?.length) await addItems(spotify, p.id, add, position);
      return { id: p.id, name: p.name, url: playlistLink(p), ...(replace ? { replaced_with: replace.length } : { added: add?.length ?? 0, removed: remove?.length ?? 0 }) };
    }
    case 'spotify_change_songs': {
      const target = text(args, 'playlist');
      const newPlaylist = text(args, 'new_playlist', 100);
      if (!target === !newPlaylist) throw new UserError('Give either playlist or new_playlist.');
      const add = songs(args, 'add');
      const remove = songs(args, 'remove');
      if (!add.length && !remove.length) throw new UserError('Give songs to add or remove.');
      const skip = args.skip_in ?? [];
      if (!Array.isArray(skip) || skip.length > MAX_SKIP_PLAYLISTS || !skip.every((s) => typeof s === 'string' && s.trim() && s.length <= 200)) {
        throw new UserError(`skip_in must be a list of at most ${MAX_SKIP_PLAYLISTS} playlists.`);
      }
      return changeSongs(deps, spotify, { playlist: target, newPlaylist, public: flag(args, 'public', false), add, remove, skipIn: skip as string[], dryRun: flag(args, 'dry_run', true) });
    }
    case 'spotify_popular_tracks': {
      const artists = artistNames(args, MAX_DIRECT_ARTISTS);
      const opts = { perArtist: number(args, 'per_artist', 3, 1, 5), latestSingle: flag(args, 'latest_single', false), skipVersions: flag(args, 'skip_versions', true) };
      const picks: Pick[] = [];
      const notes: string[] = [];
      for (const a of artists) {
        const r = await picksFor(deps, spotify, a, opts, lookupDeadline);
        picks.push(...r.picks);
        notes.push(...r.notes);
      }
      return { picks: picks.map(describePick), notes };
    }
    case 'spotify_build_playlist': {
      const params: BuildParams = {
        name: required(args, 'name', 100),
        artists: artistNames(args, MAX_BUILD_ARTISTS),
        perArtist: number(args, 'per_artist', 1, 1, 5),
        latestSingle: flag(args, 'latest_single', true),
        skipVersions: flag(args, 'skip_versions', true),
        public: flag(args, 'public', false),
        dryRun: flag(args, 'dry_run', true),
        replaceExisting: flag(args, 'replace_existing', false),
      };
      if (!(await deps.takeDailySlot(ctx.userId, `spotify-${new Date().toISOString().slice(0, 10)}`, MAX_BUILDS_PER_DAY))) {
        throw new UserError(`You have started ${MAX_BUILDS_PER_DAY} builds today, which is the daily limit. It resets at midnight UTC.`);
      }
      const nowS = Math.floor(Date.now() / 1000);
      const buildId = randomUUID();
      await deps.putBuild({ buildId, userId: ctx.userId, status: 'queued', createdAt: new Date().toISOString(), startedAt: nowS, params, done: 0, picks: [], notes: [], expiresAt: nowS + 7 * 86400 });
      await deps.startBuild(buildId);
      return { build_id: buildId, status: 'queued', note: `Started; about ${Math.ceil((params.artists.length * (params.latestSingle ? 6 : 4)) / 60)} minute(s), longer when MusicBrainz is busy. Follow it with spotify_get_build.` };
    }
    default:
      throw new UserError('Unknown tool.');
  }
}

const describePick = (p: Pick) => ({ artist: p.artist, title: p.title, kind: p.kind, uri: p.uri });
