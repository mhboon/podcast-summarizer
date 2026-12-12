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
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

test('downloads through a redirect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dl-'));
  const r = await downloadAudio(`${base()}/redir`, join(dir, 'a.mp3'));
  assert.equal(r.bytes, body.length);
  assert.deepEqual(await readFile(r.path), body);
});

test('errors name the host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dl-'));
  await assert.rejects(downloadAudio(`${base()}/nope`, join(dir, 'x.mp3')), /127\.0\.0\.1:\d+ answered HTTP 403/);
  await assert.rejects(downloadAudio(`${base()}/page`, join(dir, 'y.mp3')), /web page, not audio/);
  await assert.rejects(downloadAudio('http://127.0.0.1:1/a.mp3', join(dir, 'z.mp3')), /could not reach 127\.0\.0\.1:1/);
});
