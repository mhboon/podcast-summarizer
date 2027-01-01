import { BlockList, isIP } from 'node:net';
import dns from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Readable } from 'node:stream';
import { UserError } from './errors';

/**
 * Guarded HTTP GET for URLs that users give us. A server-side fetch of an arbitrary URL can be turned against
 * the network it runs in (SSRF), so: only http/https on the normal ports, every address (also after each
 * redirect, and at connect time so a DNS answer cannot change between check and use) must be public.
 */

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as [string, number][]) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as [string, number][]) blocked.addSubnet(net, prefix, 'ipv6');

/** True only for addresses on the public internet. Anything unparseable counts as not public. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  if (family === 6) {
    // IPv4-mapped (::ffff:a.b.c.d or ::ffff:7f00:1): judge the embedded IPv4 address. The mapped range is not in the
    // block list because Node would then match every plain IPv4 address against it.
    const mapped = /^(?:0{0,4}:){0,5}ffff:(.+)$/i.exec(ip);
    if (mapped) {
      const rest = mapped[1];
      if (isIP(rest) === 4) return isPublicAddress(rest);
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
      if (!hex) return false;
      const a = parseInt(hex[1], 16);
      const b = parseInt(hex[2], 16);
      return isPublicAddress(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
    }
  }
  return !blocked.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** Podcast audio links often pass through a chain of 6 or more tracking redirects before the real file. */
const DEFAULT_MAX_REDIRECTS = 10;

export interface GetOptions {
  /** TEST ONLY: skip the address and port checks (a local test server is on 127.0.0.1). */
  allowPrivate?: boolean;
  /** Default 10. */
  maxRedirects?: number;
  /** Idle/connect timeout per request, ms. Default 30 000. */
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Default GET. HEAD is for checking a file's ETag and size without downloading it. */
  method?: 'GET' | 'HEAD';
  /** Default [80, 443]. */
  ports?: number[];
}

export interface GetResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  finalUrl: URL;
  body: IncomingMessage;
}

function checkUrl(u: URL, opts: GetOptions): void {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UserError(`Refusing ${u.protocol.replace(':', '')} URLs: only http and https links are supported.`);
  if (opts.allowPrivate) return;
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (!(opts.ports ?? [80, 443]).includes(port)) throw new UserError(`Refusing ${u.host}: only the standard web ports (80, 443) are allowed.`);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new UserError(`Refusing ${u.host}: that is a private or reserved address, not a public web server.`);
}

function guardedLookup(
  hostname: string,
  options: dns.LookupOptions,
  cb: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
): void {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err, '');
    const bad = addrs.find((a) => !isPublicAddress(a.address));
    if (bad) return cb(new UserError(`Refusing ${hostname}: it resolves to a private or reserved address, not a public web server.`) as NodeJS.ErrnoException, '');
    if (options.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}

function once(u: URL, opts: GetOptions): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: opts.method ?? 'GET',
        headers: { 'user-agent': 'podcast-summarizer/0.1', ...opts.headers },
        lookup: opts.allowPrivate ? undefined : guardedLookup,
        timeout: opts.timeoutMs ?? 30_000,
      },
      resolve
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end();
  });
}

/** GET with manual redirects, each one checked again. The body is the response stream; the caller must consume or destroy it. */
export async function safeGet(url: string, opts: GetOptions = {}): Promise<GetResponse> {
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    throw new UserError(`"${url}" is not a valid URL.`);
  }
  const max = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  for (let i = 0; i <= max; i++) {
    checkUrl(current, opts);
    const res = await once(current, opts);
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      res.resume();
      try {
        current = new URL(location, current);
      } catch {
        throw new UserError(`${current.host} redirected to an invalid address.`);
      }
      continue;
    }
    return { status, headers: res.headers, finalUrl: current, body: res };
  }
  throw new UserError(`Too many redirects from ${new URL(url).host}.`);
}

/**
 * Like safeGet, but an `http:` URL is tried as `https:` first (many feeds still list http enclosures).
 * Only a connection or TLS failure falls back to the original http URL; an HTTP error status from the
 * https server is final, and the fallback goes through the same address checks. Never used for delivery to users.
 */
export async function safeGetPreferHttps(url: string, opts: GetOptions = {}): Promise<GetResponse> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return safeGet(url, opts);
  }
  if (u.protocol !== 'http:') return safeGet(url, opts);
  const upgraded = new URL(url);
  upgraded.protocol = 'https:';
  if (upgraded.port === '80') upgraded.port = '';
  try {
    return await safeGet(upgraded.href, opts);
  } catch (e) {
    // A refusal by the guard is final: do not try again over http.
    if (e instanceof UserError) throw e;
    return safeGet(url, opts);
  }
}

/** Reads a text response, decoding gzip/deflate/br, and stops with an error past `maxBytes`. */
export async function readText(res: GetResponse, maxBytes = 10 * 1024 * 1024): Promise<string> {
  let stream: Readable = res.body;
  const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
  if (enc === 'gzip') stream = stream.pipe(createGunzip());
  else if (enc === 'deflate') stream = stream.pipe(createInflate());
  else if (enc === 'br') stream = stream.pipe(createBrotliDecompress());
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of stream) {
    size += (c as Buffer).length;
    if (size > maxBytes) {
      res.body.destroy();
      throw new UserError(`${res.finalUrl.host} returned more than ${Math.round(maxBytes / 1024 / 1024)} MB of text; that is not a feed.`);
    }
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
