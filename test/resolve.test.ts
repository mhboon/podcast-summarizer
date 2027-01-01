import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeAudioUrl, parseFeed, resolveSource, selectEpisode } from '../src/resolve';

const feed = (items: string) => `<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Show</title>${items}</channel></rss>`;
const item = (title: string, date: string, url: string) =>
  `<item><title>${title}</title><pubDate>${date}</pubDate><description><![CDATA[<p>Hi &amp; <b>bye</b></p>]]></description><enclosure url="${url}" length="1" type="audio/mpeg"/></item>`;

const xml = feed(
  item('AD aan het woord in de ZAP.', 'Mon, 07 Dec 2026 23:14:24 +0000', 'https://x/a.mp3?source=feed') +
    item('Zware week begint 6 minuten te vroeg.', 'Mon, 30 Nov 2026 12:00:00 +0000', 'https://x/b.mp3') +
    item('Never a dull moment in Sittard.', 'Mon, 23 Nov 2026 12:00:00 +0000', 'https://x/c.mp3'),
);

test('titles from a feed are one short clean line, so they are safe to show and to hand to Claude', () => {
  const nasty = `A\u202Eevil\u200B\ttitle\n\n${'x'.repeat(5000)}`;
  const feed = `<rss><channel><title>${'S'.repeat(900)}</title><item><title>${nasty}</title><enclosure url="https://e.example/a.mp3"/></item></channel></rss>`;
  const [ep] = parseFeed(feed);
  assert.ok(ep.title.length <= 200 && ep.show.length <= 200);
  assert.ok(!/[\u202E\u200B\t\n]/.test(ep.title));
  assert.ok(ep.title.startsWith('Aevil title xxx'), ep.title.slice(0, 20));
});

test('parseFeed reads metadata', () => {
  const eps = parseFeed(xml);
  assert.equal(eps.length, 3);
  assert.deepEqual([eps[0].show, eps[0].published], ['Show', '2026-12-07']);
});

test('parseFeed rejects non-feeds with an actionable error', () => {
  assert.throws(() => parseFeed('<html></html>'), /RSS feed/);
  assert.throws(() => parseFeed(feed('')), /no episodes/);
});

test('selectEpisode: latest, title, date', () => {
  const eps = parseFeed(xml);
  assert.equal(selectEpisode(eps).title, 'AD aan het woord in de ZAP.');
  assert.equal(selectEpisode(eps, 'latest').audioUrl, eps[0].audioUrl);
  assert.equal(selectEpisode(eps, 'AD aan het woord in de ZAP.').audioUrl, 'https://x/a.mp3?source=feed');
  assert.equal(selectEpisode(eps, 'ad aan het woord').audioUrl, 'https://x/a.mp3?source=feed');
  assert.equal(selectEpisode(eps, 'dull moment').audioUrl, 'https://x/c.mp3');
  assert.equal(selectEpisode(eps, '2026-11-30').audioUrl, 'https://x/b.mp3');
});

test('selectEpisode: failures list close titles', () => {
  const eps = parseFeed(xml);
  assert.throws(() => selectEpisode(eps, '2020-01-01'), /No episode was published/);
  assert.throws(() => selectEpisode(eps, 'moment week'), /Closest titles/);
  assert.throws(() => selectEpisode(eps, 'zzzz'), /No episode matches/);
});

test('looksLikeAudioUrl', () => {
  assert.ok(looksLikeAudioUrl('https://a/b.mp3?source=feed'));
  assert.ok(!looksLikeAudioUrl('https://a/rss'));
});

test('resolveSource: mp3 passthrough and rss via injected fetch', async () => {
  const mp3 = await resolveSource('https://a/b.mp3');
  assert.deepEqual([mp3.kind, mp3.episode], ['mp3', null]);
  const fake = (async () => new Response(xml)) as typeof fetch;
  const rss = await resolveSource('https://a/rss', 'Zware week', fake);
  assert.equal(rss.audioUrl, 'https://x/b.mp3');
  await assert.rejects(resolveSource('ftp://a/b'), /http/);
  await assert.rejects(resolveSource('nonsense'), /not a URL/);
});
