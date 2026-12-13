import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { runPipeline } from '../src/pipeline';
import type { TranscriptionEngine } from '../src/transcribe/engine';

let engineCalls = 0;
const engine: TranscriptionEngine = {
  name: 'fake',
  cacheTag: () => 'fake',
  transcribe: async () => {
    engineCalls++;
    return { language: 'nl', duration: 100, model: 'fake', segments: [{ start: 5, end: 9, text: 'Goedavond Martin Merk, welkom.' }] };
  },
};
const llm = { complete: async () => '## Key points\n- Merks is welcomed [00:00:05]' };

const server = createServer((req, res) => {
  if (req.url === '/a.mp3') return void res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(Buffer.alloc(2000, 1));
  res.writeHead(404).end();
});
test.before(() => new Promise<void>((r) => server.listen(0, '127.0.0.1', r)));
test.after(() => server.close());

test('pipeline writes raw + corrected transcripts, summary, and reuses the transcript cache', async () => {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = await mkdtemp(join(tmpdir(), 'pl-'));
  const run = (out: string) =>
    runPipeline(
      { sourceUrl: `${base}/a.mp3`, glossary: { entries: [{ canonical: 'Martijn Merks', aliases: ['Martin Merk'] }] } },
      { engine, llm, outDir: join(dir, out), cacheDir: join(dir, 'cache'), net: { allowPrivate: true } },
    );
  const r = await run('one');
  assert.equal(await readFile(join(dir, 'one/transcript_raw.txt'), 'utf8'), '[00:00:05] Goedavond Martin Merk, welkom.\n');
  assert.equal(await readFile(join(dir, 'one/transcript_corrected.txt'), 'utf8'), '[00:00:05] Goedavond Martijn Merks, welkom.\n');
  assert.match(await readFile(join(dir, 'one/summary.md'), 'utf8'), /Verification against the transcript/);
  assert.equal(r.meta.corrections, 1);
  await run('two');
  assert.equal(engineCalls, 1, 'second run uses the cached transcript');
});

test('pipeline reports the failing host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-'));
  await assert.rejects(
    runPipeline({ sourceUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/missing.mp3` }, { engine, llm, outDir: dir, cacheDir: dir, net: { allowPrivate: true } }),
    /127\.0\.0\.1:\d+ answered HTTP 404/,
  );
});
