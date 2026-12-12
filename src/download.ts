import { createWriteStream } from 'node:fs';
import { rename, stat, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { UserError } from './errors';

export interface Downloaded {
  path: string;
  bytes: number;
  /** Host that served the bytes after redirects */
  finalHost: string;
}

/**
 * Streams the audio to `dest` (never held in memory; episodes can be 150+ MB). Follows redirects.
 * On failure the error names the host that failed; no alternative route is tried.
 */
export async function downloadAudio(url: string, dest: string, fetchImpl: typeof fetch = fetch): Promise<Downloaded> {
  const host = new URL(url).host;
  let res: Response;
  try {
    res = await fetchImpl(url, { redirect: 'follow', headers: { 'user-agent': 'podcast-summarizer/0.1' }, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new UserError(`Download failed: could not reach ${host} (${(e as Error).message}). The host may block automated downloads; no other route was tried.`);
  }
  const finalHost = res.url ? new URL(res.url).host : host;
  if (!res.ok || !res.body) {
    throw new UserError(`Download failed: ${finalHost} answered HTTP ${res.status}${finalHost !== host ? ` (redirected from ${host})` : ''}. No other route was tried.`);
  }
  const type = res.headers.get('content-type') ?? '';
  if (/text\/html/i.test(type)) throw new UserError(`Download failed: ${finalHost} returned a web page, not audio. Give the direct MP3 URL or the RSS feed.`);
  const tmp = `${dest}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp));
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw new UserError(`Download from ${finalHost} was interrupted: ${(e as Error).message}.`);
  }
  await rename(tmp, dest);
  const { size } = await stat(dest);
  const expected = Number(res.headers.get('content-length') ?? 0);
  if (expected && size !== expected) throw new UserError(`Download from ${finalHost} is incomplete (${size} of ${expected} bytes). Retry.`);
  return { path: dest, bytes: size, finalHost };
}
