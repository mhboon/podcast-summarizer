import { XMLParser } from 'fast-xml-parser';
import { UserError } from './errors';
import { readText, safeGetPreferHttps, type GetOptions } from './net';

export interface Episode {
  title: string;
  show: string;
  /** ISO date (YYYY-MM-DD) */
  published: string | null;
  durationSec: number | null;
  /** Plain text, HTML stripped */
  description: string;
  audioUrl: string;
  guid: string | null;
}

export interface ResolvedSource {
  kind: 'mp3' | 'rss';
  audioUrl: string;
  /** Feed metadata; null for a direct MP3 URL. */
  episode: Episode | null;
}

const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|opus|wav)$/i;

export function looksLikeAudioUrl(url: string): boolean {
  try {
    return AUDIO_EXT.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Feed text that is shown to people and to Claude: no invisible or control characters, one line, bounded. */
export function cleanLabel(v: string, max = 200): string {
  const spaced = v.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ');
  return [...spaced].filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127).join('').trim().slice(0, max);
}

const text = (v: unknown): string => {
  if (v == null) return '';
  if (typeof v === 'object') return text((v as Record<string, unknown>)['#text']);
  return String(v).trim();
};

const ENTITIES: Record<string, string> = { '&nbsp;': ' ', '&amp;': '&', '&quot;': '"', '&#39;': "'", '&#039;': "'" };

/**
 * HTML to plain text for feed descriptions. Tags are removed, then entities are decoded in ONE pass, so
 * "&amp;lt;" becomes "&lt;" and not "<" (no double decoding). "&lt;" and "&gt;" are deliberately left as they are:
 * decoding them could put a tag back into the text, and the result is only ever used as plain text.
 */
export function stripHtml(html: string): string {
  let s = html.replace(/<\s*(br|\/p|\/li|\/h\d)\s*\/?>/gi, '\n');
  // Repeat until stable: removing one tag can join the pieces around it into a new one ("<scr<b>ipt>").
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = s.replace(/<[^>]*>?/g, '');
  }
  return s
    .replace(/&(?:nbsp|amp|quot|#0?39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** "6940", "1:55:40" or "55:40" to seconds. */
export function parseDuration(v: unknown): number | null {
  const s = text(v);
  if (!s) return null;
  const parts = s.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function parseFeed(xml: string): Episode[] {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', processEntities: true });
  let doc;
  try {
    doc = parser.parse(xml);
  } catch {
    throw new UserError('The feed is not valid XML. Give the RSS feed URL or a direct MP3 URL.');
  }
  const channel = doc?.rss?.channel;
  if (!channel) throw new UserError('The URL did not return an RSS feed (no <rss><channel>). Give the RSS feed URL or a direct MP3 URL.');
  const show = cleanLabel(text(channel.title));
  const items: unknown[] = Array.isArray(channel.item) ? channel.item : channel.item ? [channel.item] : [];
  const episodes: Episode[] = [];
  for (const raw of items) {
    const it = raw as Record<string, unknown>;
    const enclosure = it.enclosure as Record<string, string> | undefined;
    const audioUrl = enclosure?.['@_url'];
    if (!audioUrl) continue;
    const pub = text(it.pubDate);
    const d = pub ? new Date(pub) : null;
    episodes.push({
      title: cleanLabel(text(it.title)),
      show,
      published: d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null,
      durationSec: parseDuration(it['itunes:duration']),
      description: stripHtml(text(it['content:encoded']) || text(it.description)),
      audioUrl,
      guid: text(it.guid) || null,
    });
  }
  if (!episodes.length) throw new UserError('The feed has no episodes with an audio enclosure.');
  return episodes;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

function score(query: string, title: string): number {
  const q = norm(query);
  const t = norm(title);
  if (!q || !t) return 0;
  if (q === t) return 1;
  if (t.includes(q) || q.includes(t)) return 0.9;
  const qs = new Set(q.split(' '));
  const ts = new Set(t.split(' '));
  let hit = 0;
  for (const w of qs) if (ts.has(w)) hit++;
  return (hit / Math.max(qs.size, ts.size)) * 0.8;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** "latest" (or empty), an ISO date, or a title: best match wins, close misses are listed in the error. */
export function selectEpisode(episodes: Episode[], selector?: string): Episode {
  const sel = (selector ?? '').trim();
  const byDate = [...episodes].sort((a, b) => (b.published ?? '').localeCompare(a.published ?? ''));
  if (!sel || sel.toLowerCase() === 'latest') return byDate[0];
  if (DATE.test(sel)) {
    const hits = episodes.filter((e) => e.published === sel);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new UserError(`${hits.length} episodes were published on ${sel}: ${hits.map((e) => `"${e.title}"`).join(', ')}. Select by title instead.`);
    throw new UserError(`No episode was published on ${sel}. Nearest: ${byDate.slice(0, 3).map((e) => `${e.published} "${e.title}"`).join('; ')}.`);
  }
  const ranked = episodes.map((e) => ({ e, s: score(sel, e.title) })).sort((a, b) => b.s - a.s);
  const [best, second] = ranked;
  if (best.s >= 0.5 && (!second || best.s - second.s >= 0.1 || best.s === 1)) return best.e;
  const closest = ranked.slice(0, 5).filter((r) => r.s > 0);
  throw new UserError(
    closest.length
      ? `No single episode matches "${sel}". Closest titles: ${closest.map((r) => `"${r.e.title}" (${r.e.published})`).join('; ')}. Use the exact title or a YYYY-MM-DD date.`
      : `No episode matches "${sel}". Use "latest", an exact title or a YYYY-MM-DD date.`,
  );
}

export async function fetchText(url: string, fetchImpl?: typeof fetch, opts: GetOptions = {}): Promise<string> {
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  if (fetchImpl) {
    // Injected fetch: tests only. Production goes through the guarded GET below.
    const res = await fetchImpl(url, { redirect: 'follow', headers: { 'user-agent': 'podcast-summarizer/0.1' }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new UserError(`${host} answered HTTP ${res.status} for the feed URL.`);
    return res.text();
  }
  let res;
  try {
    res = await safeGetPreferHttps(url, { timeoutMs: 60_000, headers: { 'accept-encoding': 'gzip, deflate, br' }, ...opts });
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError(`Could not reach ${host}: ${(e as Error).message}`);
  }
  if (res.status < 200 || res.status >= 300) {
    res.body.resume();
    throw new UserError(`${res.finalUrl.host} answered HTTP ${res.status} for the feed URL.`);
  }
  return readText(res);
}

export async function resolveSource(sourceUrl: string, episodeSelector?: string, fetchImpl?: typeof fetch, net: GetOptions = {}): Promise<ResolvedSource> {
  let u: URL;
  try {
    u = new URL(sourceUrl);
  } catch {
    throw new UserError(`"${sourceUrl}" is not a URL.`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new UserError('Only http(s) URLs are supported.');
  if (looksLikeAudioUrl(sourceUrl)) return { kind: 'mp3', audioUrl: sourceUrl, episode: null };
  const xml = await fetchText(sourceUrl, fetchImpl, net);
  const episode = selectEpisode(parseFeed(xml), episodeSelector);
  return { kind: 'rss', audioUrl: episode.audioUrl, episode };
}
