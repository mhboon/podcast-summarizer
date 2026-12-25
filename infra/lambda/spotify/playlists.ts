import { UserError } from '../../../src/errors';
import type { Spotify } from './client';

export interface Playlist {
  id: string;
  name: string;
  description?: string | null;
  public?: boolean | null;
  collaborative?: boolean;
  owner?: { id: string; display_name?: string | null };
  external_urls?: { spotify?: string };
  /** `items` since Spotify's February 2026 change, `tracks` before. */
  items?: { total?: number };
  tracks?: { total?: number };
}

/** A playlist id from an id, a spotify: URI or an open.spotify.com link. */
export function playlistId(raw: string): string {
  const m = /^(?:spotify:playlist:|https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?playlist\/)?([A-Za-z0-9]{10,40})(?:\?.*)?$/.exec(raw.trim());
  if (!m) throw new UserError('playlist must be a playlist id, spotify:playlist:… URI or open.spotify.com link.');
  return m[1];
}

export async function myPlaylists(spotify: Spotify, offset: number): Promise<{ items: (Playlist | null)[]; next: string | null; total: number }> {
  return spotify.request('GET', 'me/playlists', { limit: 50, offset });
}

export async function findOwnPlaylist(spotify: Spotify, name: string): Promise<Playlist | null> {
  for (let offset = 0; offset < 2000; offset += 50) {
    const page = await myPlaylists(spotify, offset);
    const hit = page.items.find((p): p is Playlist => !!p && p.name === name && p.owner?.id === spotify.userId);
    if (hit) return hit;
    if (!page.next) break;
  }
  return null;
}

/** Write tools only ever touch playlists the connected account owns. */
export async function ownPlaylist(spotify: Spotify, raw: string): Promise<Playlist> {
  const p = await spotify.request<Playlist>('GET', `playlists/${playlistId(raw)}`);
  if (p.owner?.id !== spotify.userId) throw new UserError(`"${p.name}" is not your playlist, so it is not changed. Make your own copy first.`);
  return p;
}

const chunks = <T>(list: T[], size = 100): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

export async function addItems(spotify: Spotify, id: string, uris: string[], position?: number): Promise<void> {
  let at = position;
  for (const part of chunks(uris)) {
    await spotify.request('POST', `playlists/${id}/items`, {}, { uris: part, ...(at !== undefined ? { position: at } : {}) });
    if (at !== undefined) at += part.length;
  }
}

export async function replaceItems(spotify: Spotify, id: string, uris: string[]): Promise<void> {
  await spotify.request('PUT', `playlists/${id}/items`, {}, { uris: uris.slice(0, 100) });
  await addItems(spotify, id, uris.slice(100));
}

export async function removeItems(spotify: Spotify, id: string, uris: string[]): Promise<void> {
  for (const part of chunks(uris)) await spotify.request('DELETE', `playlists/${id}/items`, {}, { items: part.map((uri) => ({ uri })) });
}

export async function createPlaylist(spotify: Spotify, name: string, description: string, isPublic: boolean): Promise<Playlist> {
  return spotify.request('POST', 'me/playlists', {}, { name, description, public: isPublic });
}

export const playlistLink = (p: Playlist): string => p.external_urls?.spotify ?? `https://open.spotify.com/playlist/${p.id}`;
