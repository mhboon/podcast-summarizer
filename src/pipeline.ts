import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { downloadAudio } from './download';
import type { GetOptions } from './net';
import { type Glossary, correctNames, dropPromptEchoes, formatCorrections } from './names';
import { resolveSource, type Episode } from './resolve';
import { summarize } from './summarize';
import type { Llm } from './llm';
import type { TranscriptionEngine } from './transcribe/engine';
import { type Transcript, formatTranscript, stamp } from './types';
import { checkClaims, checkQuotes, checkTimestamps, unclearPassages, type Finding } from './verify';

const exec = promisify(execFile);

export interface PipelineInput {
  sourceUrl: string;
  /** "latest" (default), title or YYYY-MM-DD; only for RSS feeds. */
  episode?: string;
  prompt?: string;
  language?: string;
  qa?: boolean;
  qaGuest?: string;
  /** Names for the engine's initial prompt (file with plain text). */
  initialPromptFile?: string;
  glossary?: Glossary;
}

export interface PipelineDeps {
  engine: TranscriptionEngine;
  llm: Llm;
  outDir: string;
  cacheDir: string;
  onProgress?: (status: string, detail?: string) => void;
  /** Options for the guarded HTTP client. Tests set `allowPrivate` to reach a local server; production leaves it empty. */
  net?: GetOptions;
}

const sha256File = (path: string) =>
  new Promise<string>((res, rej) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (d) => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex')));
  });

async function probeDuration(path: string): Promise<number | null> {
  try {
    const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path]);
    return Number(stdout.trim()) || null;
  } catch {
    return null;
  }
}

export async function runPipeline(input: PipelineInput, deps: PipelineDeps) {
  const { engine, llm, outDir, cacheDir } = deps;
  const progress = deps.onProgress ?? (() => undefined);
  const timings: Record<string, number> = {};
  const time = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      timings[name] = Math.round((Date.now() - t) / 100) / 10;
    }
  };
  await mkdir(outDir, { recursive: true });
  await mkdir(join(cacheDir, 'audio'), { recursive: true });
  await mkdir(join(cacheDir, 'transcripts'), { recursive: true });

  progress('resolving');
  const src = await time('resolve_s', () => resolveSource(input.sourceUrl, input.episode, undefined, deps.net));
  const ep: Partial<Episode> = src.episode ?? { title: new URL(src.audioUrl).pathname.split('/').pop() };

  progress('downloading', new URL(src.audioUrl).host);
  const audioPath = join(cacheDir, 'audio', `${createHash('sha1').update(src.audioUrl).digest('hex').slice(0, 12)}.mp3`);
  const dl = await time('download_s', () => downloadAudio(src.audioUrl, audioPath, deps.net));
  const audioSha = await sha256File(audioPath);
  const probed = await probeDuration(audioPath);

  const promptText = input.initialPromptFile ? await readFile(input.initialPromptFile, 'utf8') : '';
  const promptTag = promptText ? createHash('sha256').update(promptText).digest('hex').slice(0, 8) : 'noprompt';
  const cachePath = join(cacheDir, 'transcripts', `${audioSha.slice(0, 16)}.${engine.cacheTag({ language: input.language })}.${promptTag}.json`);
  let transcript: Transcript;
  let cached = false;
  try {
    transcript = JSON.parse(await readFile(cachePath, 'utf8')) as Transcript;
    cached = true;
  } catch {
    progress('transcribing');
    transcript = await time('transcribe_s', () =>
      engine.transcribe(audioPath, { language: input.language, initialPromptFile: input.initialPromptFile, onProgress: (f) => progress('transcribing', `${Math.round(f * 100)}%`) }),
    );
    await writeFile(cachePath, JSON.stringify(transcript));
  }

  await writeFile(join(outDir, 'transcript_raw.txt'), formatTranscript(transcript.segments));
  await writeFile(join(outDir, 'transcript_raw.json'), JSON.stringify(transcript, null, 1));
  const echoes = dropPromptEchoes(transcript.segments, promptText);
  const renamed = correctNames(echoes.segments, input.glossary ?? { entries: [] });
  const segments = renamed.segments;
  const log = [...echoes.log, ...renamed.log];
  await writeFile(join(outDir, 'transcript_corrected.txt'), formatTranscript(segments));
  await writeFile(join(outDir, 'corrections.log'), formatCorrections(log));

  const duration = ep.durationSec ?? probed ?? transcript.duration;
  progress('summarizing');
  const { markdown, notes } = await time('summarize_s', () =>
    summarize(segments, { ...ep, durationSec: duration }, llm, { prompt: input.prompt, qa: input.qa, qaGuest: input.qaGuest, onProgress: (m) => progress('summarizing', m) }),
  );
  await writeFile(join(outDir, 'notes.md'), notes.map((n, i) => `## Section ${i + 1}\n\n${n}`).join('\n\n'));

  progress('verifying');
  const findings: Finding[] = await time('verify_s', async () => [
    ...checkTimestamps(markdown, transcript.duration),
    ...checkQuotes(markdown, segments),
    ...(await checkClaims(markdown, segments, llm)),
  ]);
  const unclear = unclearPassages(transcript.segments);

  const report = [
    markdown,
    '',
    '---',
    '## Verification against the transcript',
    findings.length ? findings.map((f) => `- **${f.kind}**${f.at ? ` [${f.at}]` : ''}: ${f.text}`).join('\n') : '- All checked timestamps, quotes and claims were found in the transcript.',
    '',
    '## Passages where the transcription was unclear',
    unclear.length ? unclear.map((u) => `- [${u.from}–${u.to}] (${u.reason}) ${u.text}`).join('\n') : '- None flagged by the engine.',
    '',
  ].join('\n');
  await writeFile(join(outDir, 'summary.md'), report);

  const meta = {
    source_url: input.sourceUrl,
    kind: src.kind,
    audio_url: src.audioUrl,
    final_host: dl.finalHost,
    audio_bytes: dl.bytes,
    audio_sha256: audioSha,
    episode: src.episode,
    duration_probe_s: probed,
    transcript: { engine: engine.name, model: transcript.model, language: transcript.language, duration_s: transcript.duration, segments: transcript.segments.length, cached },
    corrections: log.length,
    findings: findings.length,
    unclear_passages: unclear.length,
  };
  await writeFile(join(outDir, 'metadata.json'), JSON.stringify(meta, null, 2));
  await writeFile(
    join(outDir, 'timings.json'),
    JSON.stringify({ ...timings, transcribe_original_s: transcript.timings?.transcribe_s, audio: stamp(transcript.duration) }, null, 2),
  );
  progress('done');
  return { meta, timings, summary: report, findings, unclear };
}
