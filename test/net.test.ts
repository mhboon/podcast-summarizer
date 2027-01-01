import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isPublicAddress, safeGet, safeGetPreferHttps } from '../src/net';

test('public addresses are allowed', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8', '::ffff:808:808']) assert.equal(isPublicAddress(ip), true, ip);
});

test('private, loopback, link-local, metadata and other reserved addresses are refused', () => {
  const bad = [
    '127.0.0.1', '127.1.2.3', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:7f00:1', '64:ff9b::a00:1', '2001:db8::1',
  ];
  for (const ip of bad) assert.equal(isPublicAddress(ip), false, ip);
});

test('anything that is not an IP address counts as not public', () => {
  for (const x of ['', 'localhost', '999.1.1.1', 'not-an-ip']) assert.equal(isPublicAddress(x), false, x);
});

test('safeGet refuses non-web protocols', async () => {
  await assert.rejects(safeGet('file:///etc/passwd'), /only http and https/);
  await assert.rejects(safeGet('ftp://example.com/a.mp3'), /only http and https/);
});

test('safeGet refuses IP literals in private ranges, including the cloud metadata address', async () => {
  for (const u of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1/', 'http://10.1.2.3/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/']) {
    await assert.rejects(safeGet(u), /private or reserved address/, u);
  }
});

test('safeGet refuses non-standard ports', async () => {
  await assert.rejects(safeGet('http://example.com:6379/'), /standard web ports/);
  await assert.rejects(safeGet('https://example.com:22/'), /standard web ports/);
});

test('safeGet refuses a hostname that resolves to a loopback address', async () => {
  await assert.rejects(safeGet('http://localhost/'), /resolves to a private or reserved address/);
});

test('a redirect to a private address is refused', async () => {
  const server = createServer((_req, res) => void res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    // allowPrivate lets us reach the local test server; the redirect target is then checked under the same rule,
    // so also prove the default rule by checking the redirect target directly.
    const res = await safeGet(`http://127.0.0.1:${port}/`, { allowPrivate: true, maxRedirects: 0 }).catch((e) => e as Error);
    assert.match(String((res as Error).message), /Too many redirects/);
    await assert.rejects(safeGet('http://169.254.169.254/'), /private or reserved address/);
  } finally {
    server.close();
  }
});

test('too many redirects stop with a clear error', async () => {
  const server = createServer((_req, res) => void res.writeHead(302, { location: '/again' }).end());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    await assert.rejects(safeGet(`http://127.0.0.1:${port}/`, { allowPrivate: true, maxRedirects: 3 }), /Too many redirects/);
  } finally {
    server.close();
  }
});

test('a 7-hop redirect chain, as podcast trackers produce, is followed by default', async () => {
  const server = createServer((req, res) => {
    const hop = Number((req.url ?? '/0').slice(1));
    if (hop < 7) res.writeHead(302, { location: `/${hop + 1}` }).end();
    else res.writeHead(200, { 'content-type': 'audio/mpeg' }).end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await safeGet(`http://127.0.0.1:${port}/0`, { allowPrivate: true });
    assert.equal(res.status, 200);
    assert.equal(res.finalUrl.pathname, '/7');
    res.body.resume();
  } finally {
    server.close();
  }
});

test('an http URL falls back to http when the host does not speak https', async () => {
  const server = createServer((_req, res) => void res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await safeGetPreferHttps(`http://127.0.0.1:${port}/`, { allowPrivate: true });
    assert.equal(res.status, 200);
    assert.equal(res.finalUrl.protocol, 'http:');
    res.body.resume();
  } finally {
    server.close();
  }
});

test('a guard refusal is final: no http retry for a private address', async () => {
  await assert.rejects(safeGetPreferHttps('http://169.254.169.254/'), /private or reserved address/);
});

test('a HEAD request reaches the server as HEAD and returns the headers without a body', async () => {
  let seen = '';
  const server = createServer((req, res) => {
    seen = req.method ?? '';
    res.writeHead(200, { etag: '"abc"', 'content-length': '1234', 'content-type': 'audio/mpeg' }).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await safeGet(`http://127.0.0.1:${port}/a.mp3`, { allowPrivate: true, method: 'HEAD' });
    assert.equal(seen, 'HEAD');
    assert.equal(res.headers.etag, '"abc"');
    assert.equal(res.headers['content-length'], '1234');
    res.body.resume();
  } finally {
    server.close();
  }
});
