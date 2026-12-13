import { createWriteStream } from 'node:fs';
import { rename, stat, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { UserError } from './errors';
import { safeGetPreferHttps, type GetOptions } from './net';

export interface Downloaded {
  path: string;
  bytes: number;
  /** Host that served the bytes after redirects */
  finalHost: string;
}

export interface DownloadOptions extends GetOptions {
  /** Refuse larger files (bytes). Default 1 GiB; Amazon Transcribe itself stops at 2 GB. */
  maxBytes?: number;
}

/**
 * Streams the audio to `dest` (never held in memory; episodes can be 150+ MB). Follows redirects, each one
 * checked (see net.ts). On failure the error names the host that failed; no alternative route is tried.
 */
export async function downloadAudio(url: string, dest: string, opts: DownloadOptions = {}): Promise<Downloaded> {
  const host = new URL(url).host;
  const maxBytes = opts.maxBytes ?? 1024 ** 3;
  let res;
  try {
    res = await safeGetPreferHttps(url, { timeoutMs: 30_000, ...opts });
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError(`Download failed: could not reach ${host} (${(e as Error).message}). The host may block automated downloads; no other route was tried.`);
  }
  const finalHost = res.finalUrl.host;
  if (res.status < 200 || res.status >= 300) {
    res.body.resume();
    throw new UserError(`Download failed: ${finalHost} answered HTTP ${res.status}${finalHost !== host ? ` (redirected from ${host})` : ''}. No other route was tried.`);
  }
  const type = String(res.headers['content-type'] ?? '');
  if (/text\/html/i.test(type)) {
    res.body.destroy();
    throw new UserError(`Download failed: ${finalHost} returned a web page, not audio. Give the direct MP3 URL or the RSS feed.`);
  }
  const expected = Number(res.headers['content-length'] ?? 0);
  if (expected > maxBytes) {
    res.body.destroy();
    throw new UserError(`Download refused: ${finalHost} reports ${Math.round(expected / 1024 / 1024)} MB, over the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
  }
  const tmp = `${dest}.part`;
  let received = 0;
  res.body.on('data', (c: Buffer) => {
    received += c.length;
    if (received > maxBytes) res.body.destroy(new Error(`more than ${Math.round(maxBytes / 1024 / 1024)} MB received`));
  });
  try {
    await pipeline(res.body, createWriteStream(tmp));
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw new UserError(`Download from ${finalHost} was interrupted: ${(e as Error).message}.`);
  }
  await rename(tmp, dest);
  const { size } = await stat(dest);
  if (expected && size !== expected) throw new UserError(`Download from ${finalHost} is incomplete (${size} of ${expected} bytes). Retry.`);
  return { path: dest, bytes: size, finalHost };
}
