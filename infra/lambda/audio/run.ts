import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UserError } from '../../../src/errors';
import { splitNarration } from '../shared/audio-plan';
import { buildCost, lambdaGbSeconds } from '../shared/costs';
import type { AudioArtifact, CostRecord, TranscriptArtifact } from '../shared/model';
import * as ff from './ffmpeg';

/** What the audio step needs from the outside. The real one is in handler.ts, a fake one is in the tests. */
export interface AudioIO {
  nowMs(): number;
  getAudio(key: string): Promise<AudioArtifact | null>;
  getTranscript(id: string): Promise<TranscriptArtifact | null>;
  /** Downloads the stored source audio to a local file. */
  downloadSource(s3Key: string, file: string): Promise<void>;
  /** Spoken text as MP3 bytes. */
  synthesize(text: string, voice: string): Promise<Uint8Array>;
  /** Uploads the finished file; returns its size. */
  upload(s3Key: string, file: string): Promise<number>;
  markReady(key: string, patch: { s3Key: string; durationSec: number; bytes: number; cost: CostRecord }): Promise<void>;
  markFailed(key: string, message: string): Promise<void>;
}

const GAP_SECONDS = 0.4;

/** Makes one audio file from the stored steps. Always ends by marking the artifact ready or failed. */
export async function makeAudio(io: AudioIO, key: string, s3Key: (key: string) => string, memoryMb: number): Promise<void> {
  const t0 = io.nowMs();
  const item = await io.getAudio(key);
  if (!item || item.status !== 'processing') return;
  const dir = await mkdtemp(path.join(tmpdir(), 'audio-'));
  try {
    const parts: string[] = [];
    let chars = 0;
    let source: string | null = null;
    let n = 0;
    const gap = path.join(dir, 'gap.mp3');
    await ff.silence(GAP_SECONDS, gap);
    for (const step of item.steps) {
      if (parts.length) parts.push(gap);
      const out = path.join(dir, `p${n++}.mp3`);
      if (step.type === 'clip') {
        if (!source) {
          const art = await io.getTranscript(item.transcriptId);
          if (!art?.audioS3Key) throw new UserError('The original audio of this episode is no longer stored, so clips cannot be cut.');
          source = path.join(dir, 'source');
          await io.downloadSource(art.audioS3Key, source);
        }
        await ff.cutClip(source, step.start, step.end, out);
      } else {
        const pieces = splitNarration(step.text);
        const spoken: string[] = [];
        for (const [i, text] of pieces.entries()) {
          chars += text.length;
          const raw = path.join(dir, `s${n}-${i}.mp3`);
          await writeFile(raw, await io.synthesize(text, item.voice));
          const norm = path.join(dir, `s${n}-${i}n.mp3`);
          await ff.normalize(raw, norm);
          spoken.push(norm);
        }
        if (spoken.length === 1) {
          await ff.normalize(spoken[0], out);
        } else {
          const list = path.join(dir, `l${n}.txt`);
          await writeFile(list, ff.concatList(spoken));
          await ff.join(list, out);
        }
      }
      parts.push(out);
    }
    const list = path.join(dir, 'all.txt');
    await writeFile(list, ff.concatList(parts));
    const final = path.join(dir, 'final.mp3');
    await ff.join(list, final);
    const [durationSec, bytes] = [await ff.durationOf(final), (await stat(final)).size];
    const target = s3Key(key);
    await io.upload(target, final);
    const cost = buildCost({ pollyChars: chars, lambdaGbSeconds: lambdaGbSeconds(memoryMb, io.nowMs() - t0), lambdaRequests: 1 });
    await io.markReady(key, { s3Key: target, durationSec: Math.round(durationSec), bytes, cost });
  } catch (e) {
    // Our own messages are for the person; anything else is logged and hidden behind a generic one.
    if (!(e instanceof UserError)) console.error(JSON.stringify({ event: 'audio_failed', key, error: String((e as Error).message).slice(0, 500) }));
    await io.markFailed(key, e instanceof UserError ? e.message : 'The audio could not be made. Try again; if it keeps failing, the log has the reason.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
