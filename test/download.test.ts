import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { downloadAudio } from '../src/download';

const body = Buffer.alloc(300_000, 7);
const server = createServer((req, res) => {
  if (req.url === '/redir') return void res.writeHead(302, { location: '/a.mp3' }).end();
  if (req.url === '/a.mp3') return void res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': body.length }).end(body);
  if (req.url === '/page') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<html/>');
  res.writeHead(403).end();
});
test.before(() => new Promise<void>((r) => server.listen(0, '127.0.0.1', r)));
test.after(() => server.close());
/** The test server is on 127.0.0.1, which the guard refuses by default. */
const LOCAL = { allowPrivate: true };
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

test('downloads through a redirect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dl-'));
  const r = await downloadAudio(`${base()}/redir`, join(dir, 'a.mp3'), LOCAL);
  assert.equal(r.bytes, body.length);
  assert.deepEqual(await readFile(r.path), body);
});

test('errors name the host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dl-'));
  await assert.rejects(downloadAudio(`${base()}/nope`, join(dir, 'x.mp3'), LOCAL), /127\.0\.0\.1:\d+ answered HTTP 403/);
  await assert.rejects(downloadAudio(`${base()}/page`, join(dir, 'y.mp3'), LOCAL), /web page, not audio/);
  await assert.rejects(downloadAudio('http://127.0.0.1:1/a.mp3', join(dir, 'z.mp3'), LOCAL), /could not reach 127\.0\.0\.1:1/);
});

test('a file over the size limit is refused before it is saved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dl-'));
  await assert.rejects(downloadAudio(`${base()}/a.mp3`, join(dir, 'big.mp3'), { ...LOCAL, maxBytes: 1000 }), /over the .* limit|more than/);
});

test('by default a local address is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dl-'));
  await assert.rejects(downloadAudio(`${base()}/a.mp3`, join(dir, 'a.mp3')), /Refusing 127\.0\.0\.1:\d+/);
});
