import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GardenDeps, GardenNote, NestConnection } from '../lambda/nest/deps';
import { GARDEN_TOOLS, MAX_IMAGE_CHARS, runGardenTool } from '../lambda/nest/tools';

process.env.MCP_BASE = 'https://podcast.example.org';
const ME = { userId: 'u-me', email: 'me@example.org' };
const NOW = Date.parse('2027-03-01T14:00:00Z');
const day = (ago: number) => new Date(NOW - ago * 86_400_000).toISOString().slice(0, 10);

function fake(opts: { connected?: boolean; slots?: number; bytes?: number } = {}) {
  const keys = new Map<string, Buffer>();
  const add = (key: string) => void keys.set(`${key}.jpg`, Buffer.from(`full ${key}`)).set(`${key}.small.jpg`, Buffer.alloc(opts.bytes ?? 30, 1));
  for (let ago = 0; ago < 60; ago++) for (const t of ['0900', '1300', '1700']) add(`photos/u-me/${day(ago)}T${t}_back-door`);
  add(`photos/u-me/${day(0)}T1300_front-door`);
  add('weekly/u-me/2027-02-22_back-door');
  add(`photos/u-other/${day(0)}T1300_back-door`);
  const notes: GardenNote[] = [];
  const started: string[] = [];
  const read: string[] = [];
  let slots = opts.slots ?? 20;
  const deps = {
    getConnection: async (userId: string) => (opts.connected === false ? null : ({ userId, sealed: 'SECRET', connectedAt: 'c', lastRound: { at: 'x', cameras: [] } } satisfies NestConnection)),
    listPhotos: async (prefix: string, from: string) =>
      [...keys.keys()].filter((k) => k.startsWith(prefix) && k > `${prefix}${from}` && !k.endsWith('.small.jpg')).sort().map((k) => k.slice(prefix.length, -4)),
    getPhoto: async (key: string) => (read.push(key), keys.get(key) ?? null),
    startRound: async (userId: string, at: string) => void started.push(`${userId} ${at}`),
    takeDailySlot: async () => slots-- > 0,
    putNote: async (n: GardenNote) => void notes.push(n),
    listNotes: async (userId: string, limit: number) => notes.filter((n) => n.userId === userId).reverse().slice(0, limit),
  } as unknown as GardenDeps;
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await runGardenTool(ME, name, args, deps, NOW);
    const text = r.content.flatMap((c) => (c.type === 'text' ? [c.text] : []));
    return { ...r, text, images: r.content.filter((c) => c.type === 'image').length, json: () => JSON.parse(text[0]) };
  };
  return { run, started, read, notes, keys };
}

test('status shows the connection without the token', async () => {
  const r = await fake().run('garden_status');
  assert.equal(r.json().connected, true);
  assert.ok(!r.text[0].includes('SECRET'));
  const none = (await fake({ connected: false }).run('garden_status')).json();
  assert.deepEqual([none.connected, none.connect], [false, 'https://podcast.example.org/nest/connect']);
});

test('taking photos starts a round for the caller, within a daily limit, and only when connected', async () => {
  const f = fake({ slots: 1 });
  assert.equal((await f.run('garden_take_photos')).json().at, '2027-03-01T14:00:00.000Z');
  assert.deepEqual(f.started, ['u-me 2027-03-01T14:00:00.000Z']);
  assert.ok((await f.run('garden_take_photos')).isError);
  const none = fake({ connected: false });
  const r = await none.run('garden_take_photos');
  assert.ok(r.isError);
  assert.match(r.text[0], /nest\/connect/);
  assert.equal(f.started.length + none.started.length, 1);
});

test('the list is newest first, by period and camera, and only of the caller', async () => {
  const f = fake();
  const all = (await f.run('garden_list_photos', { from: day(1), to: day(0) })).json();
  assert.equal(all.photos.length, 7);
  assert.ok(all.photos[0].taken >= all.photos[6].taken);
  assert.deepEqual(all.photos.find((p: { camera: string }) => p.camera === 'front-door'), { id: `${day(0)}T1300_front-door`, camera: 'front-door', taken: `${day(0)} 13:00` });
  assert.deepEqual((await f.run('garden_list_photos', {})).json().weekly, ['weekly/2027-02-22_back-door']);
  assert.ok((await f.run('garden_list_photos', { from: '2027-02-30' })).isError);
  assert.ok((await f.run('garden_list_photos', { camera: 'living-room' })).isError);
});

test('a review is one midday photo for each of the last 7 days, and of 2, 4 and 8 weeks ago', async () => {
  const f = fake();
  const r = await f.run('garden_get_photos', { review: 'back-door' });
  assert.equal(r.images, 10);
  assert.deepEqual(r.text, [0, 1, 2, 3, 4, 5, 6, 14, 28, 56].map((ago) => `${day(ago)}T1300_back-door`));
  for (const k of [...f.keys.keys()]) if (k.includes(day(14))) f.keys.delete(k);
  assert.ok((await f.run('garden_get_photos', { review: 'back-door' })).text[7].startsWith(day(13)), 'a day close by will do');
});

test('ids cannot reach outside the caller\'s own photos', async () => {
  const f = fake();
  for (const id of ['../u-other/x', `../u-other/${day(0)}T1300_back-door`, `${day(0)}T1300_living-room`, 'weekly/../x', `${day(0)}T1300_back-door.small`, 5]) {
    assert.ok((await f.run('garden_get_photos', { ids: [id] })).isError, String(id));
  }
  assert.deepEqual(f.read, []);
  const ok = await f.run('garden_get_photos', { ids: ['weekly/2027-02-22_back-door'], size: 'full' });
  assert.equal(ok.images, 1);
  assert.deepEqual(f.read, ['weekly/u-me/2027-02-22_back-door.jpg']);
});

test('an answer stays small enough, and says what was left out or is missing', async () => {
  const big = fake({ bytes: 1_000_000 });
  const r = await big.run('garden_get_photos', { review: 'back-door' });
  assert.ok(JSON.stringify(r.content).length < MAX_IMAGE_CHARS + 2_000);
  assert.equal(r.images, 3);
  assert.match(r.text.at(-1)!, /another call/);
  const gone = await big.run('garden_get_photos', { ids: ['2020-01-01T1300_back-door'] });
  assert.ok(gone.isError);
  assert.ok((await big.run('garden_get_photos', { ids: Array.from({ length: 4 }, (_, i) => `${day(i)}T1300_back-door`), size: 'full' })).isError);
  assert.ok((await big.run('garden_get_photos', {})).isError);
});

test('notes come back newest first; an empty or very long one is refused', async () => {
  const f = fake();
  await f.run('garden_save_note', { text: ' Prune the roses ' });
  await f.run('garden_save_note', { text: 'Second' });
  assert.deepEqual((await f.run('garden_list_notes')).json().notes.map((n: { text: string }) => n.text), ['Second', 'Prune the roses']);
  assert.ok((await f.run('garden_save_note', { text: '  ' })).isError);
  assert.ok((await f.run('garden_save_note', { text: 'x'.repeat(9000) })).isError);
  assert.equal(f.notes.length, 2);
});

test('only taking photos and saving notes are marked as changing something', () => {
  assert.deepEqual(GARDEN_TOOLS.filter((t) => !t.annotations!.readOnlyHint).map((t) => t.name), ['garden_take_photos', 'garden_save_note']);
});
