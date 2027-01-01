import { UserError } from '../../../src/errors';
import { spotifyFor } from './client';
import type { Build, SpotifyDeps } from './deps';
import { picksFor } from './picks';
import { createPlaylist, findOwnPlaylist, playlistLink, replaceItems } from './playlists';

/** Stop before the Lambda is killed, so the build can say what happened. */
const MARGIN_MS = 45_000;
/** Kept free after the last lookup, for Spotify and for saving the build. */
const FINISH_MS = 20_000;

/** The slow, rate limited part: picks for every artist, then (unless a dry run) the playlist. */
export async function runBuild(deps: SpotifyDeps, buildId: string, remainingMs: () => number): Promise<void> {
  const build = await deps.getBuild(buildId);
  if (!build || build.status !== 'queued') return;
  const b: Build = { ...build, status: 'running', startedAt: Math.floor(Date.now() / 1000) };
  await deps.putBuild(b);
  try {
    const spotify = await spotifyFor(deps, b.userId);
    const p = b.params;
    const deadline = Date.now() + remainingMs() - FINISH_MS;
    for (const artist of p.artists) {
      if (remainingMs() < MARGIN_MS) throw new UserError(`Ran out of time after ${b.done} of ${p.artists.length} artists. Start the same build again: what was found is remembered.`);
      const r = await picksFor(deps, spotify, artist, p, deadline);
      b.picks.push(...r.picks);
      b.notes.push(...r.notes);
      b.done++;
      if (b.done % 5 === 0) await deps.putBuild(b);
    }
    if (!p.dryRun) {
      const uris = [...new Set(b.picks.flatMap((x) => (x.uri ? [x.uri] : [])))];
      // Never write an empty list: replacing with nothing would wipe the playlist.
      if (!uris.length) throw new UserError('None of the tracks were found on Spotify, so no playlist was written.');
      const existing = await findOwnPlaylist(spotify, p.name);
      if (existing && !p.replaceExisting) throw new UserError(`You already have a playlist called "${p.name}". Use replace_existing to overwrite its tracks, or choose another name.`);
      const playlist = existing ?? (await createPlaylist(spotify, p.name, 'Built by mbo-tools', p.public));
      await replaceItems(spotify, playlist.id, uris);
      b.playlist = { id: playlist.id, url: playlistLink(playlist), tracks: uris.length, action: existing ? 'replaced' : 'created' };
    }
    b.status = 'ready';
  } catch (e) {
    if (!(e instanceof UserError)) console.error('build failed', buildId, e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error');
    b.status = 'failed';
    b.error = e instanceof UserError ? e.message : 'Something went wrong on the server. Start the build again.';
  }
  await deps.putBuild(b);
}
