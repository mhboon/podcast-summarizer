import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { UserError } from '../errors';
import type { Transcript } from '../types';
import type { TranscribeOptions, TranscriptionEngine } from './engine';

export interface FasterWhisperConfig {
  model: string;
  computeType: string;
  device: string;
  python: string;
  script: string;
}

/** `small` + int8 on CPU unless told otherwise (WHISPER_MODEL, WHISPER_COMPUTE, WHISPER_DEVICE). */
export function defaultConfig(root = process.cwd()): FasterWhisperConfig {
  return {
    model: process.env.WHISPER_MODEL ?? 'small',
    computeType: process.env.WHISPER_COMPUTE ?? 'int8',
    device: process.env.WHISPER_DEVICE ?? 'cpu',
    python: process.env.WHISPER_PYTHON ?? resolve(root, 'worker/.venv/bin/python'),
    script: resolve(root, 'worker/transcribe.py'),
  };
}

export class FasterWhisperEngine implements TranscriptionEngine {
  readonly name = 'faster-whisper';
  constructor(readonly config: FasterWhisperConfig = defaultConfig()) {}

  cacheTag(opts: TranscribeOptions): string {
    return `${this.config.model}-${this.config.computeType}-${opts.language ?? 'auto'}`;
  }

  async transcribe(audioPath: string, opts: TranscribeOptions): Promise<Transcript> {
    const dir = await mkdtemp(join(tmpdir(), 'fw-'));
    const out = join(dir, 'out.json');
    const args = [this.config.script, audioPath, '--out', out, '--model', this.config.model, '--compute-type', this.config.computeType, '--device', this.config.device];
    if (opts.language) args.push('--language', opts.language);
    if (opts.initialPromptFile) args.push('--initial-prompt-file', opts.initialPromptFile);
    try {
      await new Promise<void>((res, rej) => {
        const p = spawn(this.config.python, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        p.stderr.on('data', (d: Buffer) => {
          for (const l of d.toString().split('\n')) {
            const m = /^PROGRESS ([\d.]+)/.exec(l);
            if (m) opts.onProgress?.(Number(m[1]));
            else if (l.trim()) err = (err + '\n' + l).slice(-2000);
          }
        });
        p.on('error', (e) => rej(new UserError(`Could not start the transcription worker (${this.config.python}): ${e.message}. See README: set up worker/.venv.`)));
        p.on('close', (code) => (code === 0 ? res() : rej(new Error(`Transcription worker exited with code ${code}:${err}`))));
      });
      return JSON.parse(await readFile(out, 'utf8')) as Transcript;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export const sha256 = (buf: string | Buffer) => createHash('sha256').update(buf).digest('hex');
