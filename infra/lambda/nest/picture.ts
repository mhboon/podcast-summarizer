import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { Picture } from './deps';

const run = promisify(execFile);
/** The picture build from the layer, not the audio Lambda's (scripts/build-ffmpeg.sh). PICTURE_FFMPEG_PATH is for tests. */
const ffmpegPath = () => process.env.PICTURE_FFMPEG_PATH ?? '/opt/bin/ffmpeg';
const SMALL_WIDTH = 1024;

/** One H.264 keyframe to two JPEGs, and how bright and colourful it is. */
export async function toPicture(h264: Buffer): Promise<Picture> {
  const dir = await mkdtemp(path.join(tmpdir(), 'nest-'));
  const file = (name: string) => path.join(dir, name);
  const one = ['-map', '0:v:0', '-frames:v', '1'];
  try {
    await writeFile(file('in.h264'), h264);
    const { stdout } = await run(
      ffmpegPath(),
      [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-protocol_whitelist', 'file', '-format_whitelist', 'h264', '-codec_whitelist', 'h264', '-f', 'h264', '-i', file('in.h264'),
        ...one, '-q:v', '3', '-update', '1', file('full.jpg'),
        ...one, '-vf', `scale='min(${SMALL_WIDTH},iw)':-2`, '-q:v', '4', '-update', '1', file('small.jpg'),
        ...one, '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-',
      ],
      { timeout: 30_000 }
    );
    const stat = (name: string) => {
      const m = new RegExp(`signalstats\\.${name}=([\\d.]+)`).exec(stdout);
      if (!m) throw new Error(`ffmpeg did not report ${name}`);
      return Number(m[1]);
    };
    return { full: await readFile(file('full.jpg')), small: await readFile(file('small.jpg')), brightness: stat('YAVG'), saturation: stat('SATAVG') };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
