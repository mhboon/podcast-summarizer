import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** In the Lambda the layer puts it at /opt/bin/ffmpeg. FFMPEG_PATH is for tests on a computer that has its own. */
const ffmpegPath = () => process.env.FFMPEG_PATH ?? '/opt/bin/ffmpeg';

/** Every part is made the same way, so the pieces can be joined without re-encoding: mono, 24 kHz, 64 kbit/s MP3. */
const ENCODE = ['-vn', '-ac', '1', '-ar', '24000', '-c:a', 'libmp3lame', '-b:a', '64k'];
/** One stream goes in: the first audio track. Cover art and video tracks stay out. */
const FIRST_AUDIO = ['-map', '0:a:0'];

/** The containers and audio codecs an episode can have (see MEDIA_FORMATS in shared/media.ts) or Polly returns. */
export const FORMATS = ['mp3', 'mov', 'wav', 'flac', 'ogg', 'amr', 'matroska'];
export const CODECS = ['mp3float', 'aac', 'flac', 'opus', 'vorbis', 'amrnb', 'amrwb', 'pcm_u8', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_alaw', 'pcm_mulaw'];

/**
 * Goes before every -i that names a file. ffmpeg looks at the content, not the name, and by itself it opens anything it
 * knows: a "podcast" can be a playlist that makes it fetch addresses, or carry a video track whose decoder has a hole.
 * The program in the layer is built without those (scripts/build-ffmpeg.sh); this holds with any ffmpeg.
 */
const only = (formats: string[], codecs: string[]) => ['-protocol_whitelist', 'file', '-format_whitelist', formats.join(','), '-codec_whitelist', codecs.join(',')];
const EPISODE = only(FORMATS, CODECS);

const BASE = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];

async function ffmpeg(args: string[], timeoutMs = 240_000): Promise<{ stderr: string }> {
  try {
    const r = await run(ffmpegPath(), args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    return { stderr: String(r.stderr) };
  } catch (e) {
    const err = e as { stderr?: string; message?: string; killed?: boolean };
    // ffmpeg's own message can quote file names and codec details; it goes to the log, not to the caller
    throw new Error(`ffmpeg failed${err.killed ? ' (timed out)' : ''}: ${String(err.stderr ?? err.message).slice(0, 500)}`, { cause: e });
  }
}

/** Arguments only, never a shell: the only variable parts are numbers and paths this program made. */
export async function cutClip(input: string, start: number, end: number, out: string): Promise<void> {
  const len = end - start;
  const fade = Math.min(0.05, len / 4);
  await ffmpeg([...BASE, '-ss', start.toFixed(3), '-t', len.toFixed(3), ...EPISODE, '-i', input, ...FIRST_AUDIO, ...ENCODE, '-af', `afade=t=in:d=${fade.toFixed(3)},afade=t=out:st=${(len - fade).toFixed(3)}:d=${fade.toFixed(3)}`, out]);
}

/** Speech from Polly, or anything else, brought to the same format as the clips. */
export async function normalize(input: string, out: string): Promise<void> {
  await ffmpeg([...BASE, ...EPISODE, '-i', input, ...FIRST_AUDIO, ...ENCODE, out]);
}

export async function silence(seconds: number, out: string): Promise<void> {
  await ffmpeg([...BASE, '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', seconds.toFixed(3), ...ENCODE, out]);
}

/** `listFile` has one `file '<path>'` line per part (see concatList). The parts are MP3s this program made. */
export async function join(listFile: string, out: string): Promise<void> {
  await ffmpeg([...BASE, ...only(['concat', 'mp3'], ['mp3float']), '-f', 'concat', '-safe', '0', '-i', listFile, ...FIRST_AUDIO, '-c', 'copy', out]);
}

export const concatList = (paths: string[]): string => paths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n';

/** Length in seconds, read from ffmpeg's own report (no separate probe program is needed). */
export async function durationOf(file: string): Promise<number> {
  const r = await run(ffmpegPath(), ['-nostdin', '-hide_banner', ...EPISODE, '-i', file, ...FIRST_AUDIO, '-f', 'null', '-'], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }).catch((e: { stderr?: string }) => ({ stderr: String(e.stderr ?? '') }));
  const times = [...String(r.stderr).matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const last = times[times.length - 1];
  if (!last) throw new Error('Could not read the length of the finished audio');
  return Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
}
