import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capture, photoKeys, tooDark } from '../lambda/nest/capture';
import { afterLogin, finishConnect, startConnect } from '../lambda/nest/connect';
import type { CaptureDeps, GardenDeps, NestConnection, Picture } from '../lambda/nest/deps';
import { bestKeyframe, widthOf, type VideoPacket } from '../lambda/nest/h264';
import { nestOffer } from '../lambda/nest/stream';
import type { Deps } from '../lambda/mcp/deps';
import { route } from '../lambda/mcp/http';
import { cookieName, hashNonce } from '../lambda/mcp/oauth';

process.env.MCP_BASE = 'https://podcast.example.org';
process.env.MCP_CLIENT_ID = 'c';
process.env.COGNITO_BASE = 'https://login.example';
const KEY = Buffer.from('k'.repeat(48));
const COGNITO = { base: 'https://login.example', clientId: 'c', callback: 'https://podcast.example.org/callback' };
const DAY: Picture = { full: Buffer.from('full'), small: Buffer.from('small'), brightness: 120, saturation: 14 };
const MIDDAY = new Date('2027-01-01T12:00:00Z'); // 13:00 in Amsterdam, a Friday

function fake(opts: { rooms?: string[]; revoked?: boolean; picture?: Picture; broken?: string } = {}) {
  const connections = new Map<string, NestConnection>([['u-me', { userId: 'u-me', sealed: 'u-me:refresh', connectedAt: '' }]]);
  const photos = new Map<string, Buffer>();
  const commands: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const deps: CaptureDeps = {
    app: async () => ({ projectId: 'proj', clientId: 'cid', clientSecret: 'shh' }),
    seal: async (user, text) => `${user}:${text}`,
    open: async (user, sealed) => {
      assert.ok(sealed.startsWith(`${user}:`), 'a token only opens for its owner');
      return sealed.slice(user.length + 1);
    },
    putConnection: async (c) => void connections.set(c.userId, c),
    listConnections: async () => [...connections.values()],
    deleteConnection: async (c) => void connections.delete(c.userId),
    putRound: async (c, lastRound) => void connections.set(c.userId, { ...c, lastRound }),
    putPhoto: async (key, jpeg, keepFirst) => {
      if (!keepFirst || !photos.has(key)) photos.set(key, jpeg);
    },
    takePicture: async (exchange) => {
      assert.equal(await exchange('offer'), 'answer');
      return opts.picture ?? DAY;
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.host === 'login.example') return json({ access_token: 'cognito-access' });
      if (url.host === 'oauth2.googleapis.com') return opts.revoked ? json({ error: 'invalid_grant' }, 400) : json({ access_token: 'at', refresh_token: 'refresh' });
      if (url.pathname.endsWith('/devices')) {
        return json({
          devices: (opts.rooms ?? ['Front door', 'Living Room', 'Back door']).map((room) => ({
            name: `enterprises/proj/devices/${room.replace(' ', '')}`,
            traits: { 'sdm.devices.traits.Info': { customName: `${room} camera` }, 'sdm.devices.traits.CameraLiveStream': { supportedProtocols: ['WEB_RTC'] } },
            parentRelations: [{ displayName: room }],
          })),
        });
      }
      const command = (JSON.parse(String(init?.body)) as { command: string }).command.split('.').at(-1)!;
      const device = /devices\/(\w+):/.exec(url.pathname)![1];
      commands.push(`${command} ${device}`);
      if (opts.broken === device) return json({ error: { status: 'FAILED_PRECONDITION', message: 'offline' } }, 400);
      return json({ results: { answerSdp: 'answer', mediaSessionId: 's1' } });
    },
  };
  return { deps, connections, photos, commands };
}

async function signIn(f: ReturnType<typeof fake>, userId: string) {
  const { location, nonce } = startConnect(KEY, COGNITO);
  const cookies = { [cookieName(hashNonce(nonce))]: nonce };
  const step = await afterLogin({ state: new URL(location).searchParams.get('state')!, code: 'abc' }, cookies, KEY, COGNITO, f.deps, async () => ({ userId, email: 'x@example.org' }));
  assert.ok('location' in step);
  return { cookies, google: new URL(step.location) };
}

test('connecting goes through Google and stores the token sealed for the signed-in person, in that browser only', async () => {
  const f = fake();
  const { cookies, google } = await signIn(f, 'u-new');
  assert.equal(google.origin + google.pathname, 'https://nestservices.google.com/partnerconnections/proj/auth');
  assert.equal(google.searchParams.get('redirect_uri'), 'https://podcast.example.org/nest/callback');
  assert.equal(google.searchParams.get('access_type'), 'offline');
  const state = google.searchParams.get('state')!;
  assert.ok('error' in (await finishConnect({ state, code: 'g' }, {}, KEY, f.deps)), 'another browser');
  assert.ok(!f.connections.has('u-new'));
  const done = await finishConnect({ state, code: 'g' }, cookies, KEY, f.deps);
  assert.ok('cookie' in done);
  assert.deepEqual([done.cameras.sort(), done.missing], [['Back door', 'Front door'], []]);
  assert.equal(f.connections.get('u-new')!.sealed, 'u-new:refresh');
});

test('sharing none of the garden cameras connects nothing; sharing one says which is missing', async () => {
  const none = fake({ rooms: ['Living Room'] });
  const a = await signIn(none, 'u-new');
  assert.ok('error' in (await finishConnect({ state: a.google.searchParams.get('state')!, code: 'g' }, a.cookies, KEY, none.deps)));
  assert.ok(!none.connections.has('u-new'));
  const one = fake({ rooms: ['Back door'] });
  const b = await signIn(one, 'u-new');
  const done = await finishConnect({ state: b.google.searchParams.get('state')!, code: 'g' }, b.cookies, KEY, one.deps);
  assert.ok('missing' in done);
  assert.deepEqual(done.missing, ['Front door']);
});

test('a round photographs the garden cameras only, and stops every stream', async () => {
  const f = fake();
  await capture(f.deps, MIDDAY);
  assert.deepEqual(f.commands.sort(), ['GenerateWebRtcStream Backdoor', 'GenerateWebRtcStream Frontdoor', 'StopWebRtcStream Backdoor', 'StopWebRtcStream Frontdoor']);
  assert.deepEqual([...f.photos.keys()].filter((k) => k.includes('back')).sort(), [
    'photos/u-me/2027-01-01T1300_back-door.jpg',
    'photos/u-me/2027-01-01T1300_back-door.small.jpg',
    'weekly/u-me/2026-12-28_back-door.jpg',
    'weekly/u-me/2026-12-28_back-door.small.jpg',
  ]);
});

test('a broken camera does not cost the other its photo, but the round still fails', async () => {
  const f = fake({ broken: 'Frontdoor' });
  await assert.rejects(capture(f.deps, MIDDAY), /1 photo/);
  assert.ok(f.photos.has('photos/u-me/2027-01-01T1300_back-door.jpg'));
  assert.ok(![...f.photos.keys()].some((k) => k.includes('front')));
  assert.deepEqual(f.connections.get('u-me')!.lastRound, { at: MIDDAY.toISOString(), cameras: [{ camera: 'front-door', result: 'failed' }, { camera: 'back-door', result: 'kept', photo: '2027-01-01T1300_back-door' }] });
});

test('a round someone asked for is for them only, and is never the weekly photo', async () => {
  const f = fake();
  f.connections.set('u-other', { userId: 'u-other', sealed: 'u-other:refresh', connectedAt: '' });
  await capture(f.deps, MIDDAY, 'u-other');
  assert.equal(f.photos.size, 4);
  assert.ok([...f.photos.keys()].every((k) => k.startsWith('photos/u-other/')));
  assert.equal(f.connections.get('u-me')!.lastRound, undefined);
});

test('dark and night-vision pictures are not kept', async () => {
  assert.ok(tooDark({ brightness: 20, saturation: 10 }));
  assert.ok(tooDark({ brightness: 120, saturation: 0.4 }), 'infrared is bright but grey');
  const f = fake({ picture: { ...DAY, saturation: 0 } });
  await capture(f.deps, MIDDAY);
  assert.equal(f.photos.size, 0);
  assert.ok(f.connections.get('u-me')!.lastRound!.cameras.every((c) => c.result === 'too_dark'));
  assert.equal(f.commands.filter((c) => c.startsWith('Stop')).length, 2);
});

test('when Nest does not answer at all, the round is recorded as failed', async () => {
  const f = fake();
  const real = f.deps.fetch;
  f.deps.fetch = async (input, init) => (String(input).endsWith('/devices') ? new Response('{}', { status: 503 }) : real(input, init));
  await assert.rejects(capture(f.deps, MIDDAY, 'u-me'));
  assert.deepEqual(f.connections.get('u-me')!.lastRound, { at: MIDDAY.toISOString(), cameras: [{ camera: 'back-door', result: 'failed' }, { camera: 'front-door', result: 'failed' }] });
});

test('a connection Google has ended is removed', async () => {
  const f = fake({ revoked: true });
  await assert.rejects(capture(f.deps, MIDDAY));
  assert.equal(f.connections.size, 0);
});

test('photo names follow local time, in summer too; only midday is also weekly, filed under its Monday', () => {
  assert.deepEqual(photoKeys('u', 'Back door', new Date('2027-07-04T11:00:00Z')), { recent: 'photos/u/2027-07-04T1300_back-door', weekly: 'weekly/u/2027-06-28_back-door' });
  assert.deepEqual(photoKeys('u', 'Back door', new Date('2027-07-04T23:00:00Z')), { recent: 'photos/u/2027-07-05T0100_back-door' });
});

test('only the capital letters Nest refuses are changed in the offer', () => {
  assert.equal(nestOffer('a=rtpmap:96 OPUS/48000/2\r\na=rtpmap:97 H264/90000\r\n'), 'a=rtpmap:96 opus/48000/2\r\na=rtpmap:97 H264/90000\r\n');
});

/** One picture as three packets: SPS, then an IDR slice in two fragments. `id` tells pictures apart. */
function keyframePackets(seq: number, timestamp: number, id: number): VideoPacket[] {
  const payloads = [[0x67, 1, id], [0x7c, 0x85, id], [0x7c, 0x45, id]];
  return payloads.map((p, i) => ({ sequenceNumber: (seq + i) & 0xffff, timestamp, marker: i === 2, payload: Buffer.from(p) }));
}
const delta = (seq: number, timestamp: number): VideoPacket => ({ sequenceNumber: seq & 0xffff, timestamp, marker: true, payload: Buffer.from([0x41, 9]) });

test('the last whole keyframe is used, whatever the order of the packets, also where the numbers wrap', () => {
  const start = 65533;
  const packets = [delta(start, 1), ...keyframePackets(start + 1, 2, 0xa1), delta(start + 4, 3), ...keyframePackets(start + 5, 4, 0xb2), delta(start + 8, 5)];
  const shuffled = [packets[0], ...packets.slice(1).reverse()];
  const found = bestKeyframe(shuffled)!.data;
  assert.ok(found.includes(0xb2) && !found.includes(0xa1));
  assert.deepEqual(bestKeyframe([...shuffled, packets[6]])!.data, found, 'a packet sent twice changes nothing');
});

test('a keyframe with a lost packet is passed over', () => {
  const packets = [delta(10, 1), ...keyframePackets(11, 2, 0xa1), delta(14, 3), ...keyframePackets(15, 4, 0xb2)];
  const lost = (seq: number) => bestKeyframe(packets.filter((p) => p.sequenceNumber !== seq));
  for (const seq of [15, 16, 17]) assert.ok(lost(seq)?.data.includes(0xa1), `without ${seq}`);
  assert.equal(bestKeyframe([delta(1, 1), delta(2, 2)]), null);
  assert.equal(bestKeyframe([]), null);
});

/** The start of a real baseline SPS, up to the width: that many blocks of 16 pixels. */
function spsOfWidth(blocks: number): number[] {
  const value = blocks.toString(2);
  // ids and counts that are 0 are one bit "1"; picture order type 2 is "011"
  const bits = `1${'1'}011${'1'}0${'0'.repeat(value.length - 1)}${value}1`;
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return [0x67, 66, 0, 40, ...padded.match(/.{8}/g)!.map((b) => parseInt(b, 2))];
}

test('a sharper keyframe wins from a later small one', () => {
  const sized = (seq: number, ts: number, id: number, blocks: number) => keyframePackets(seq, ts, id).map((p, i) => (i ? p : { ...p, payload: Buffer.from(spsOfWidth(blocks)) }));
  const best = bestKeyframe([delta(10, 1), ...sized(11, 2, 0xa1, 120), ...sized(14, 3, 0xb2, 40)])!;
  assert.equal(best.width, 1920);
  assert.ok(best.data.includes(0xa1));
  assert.equal(widthOf(Buffer.from('not video')), 0);
});

test('the connect and privacy pages answer; the sign-in is tied to the browser', async () => {
  const get = (rawPath: string) =>
    route({ rawPath, headers: {}, requestContext: { http: { method: 'GET' } } } as never, async () => KEY, {} as Deps, undefined, undefined, fake().deps as unknown as GardenDeps) as Promise<{ statusCode: number; headers: Record<string, string>; cookies?: string[]; body?: string }>;
  const connect = await get('/nest/connect');
  assert.equal(connect.statusCode, 302);
  assert.match(connect.headers.location, /^https:\/\/login\.example\/oauth2\/authorize/);
  assert.match(connect.cookies![0], /HttpOnly/);
  assert.equal((await get('/nest/callback')).statusCode, 400);
  const privacy = await get('/privacy');
  assert.equal(privacy.statusCode, 200);
  assert.match(privacy.body!, /90 days/);
});
