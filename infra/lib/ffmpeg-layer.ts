import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

const KINDS = {
  /** For files made by strangers: no video decoders in it. */
  audio: { dir: 'ffmpeg', description: 'Static audio-only ffmpeg at /opt/bin/ffmpeg' },
  /** One H.264 picture to JPEG, and nothing else. */
  picture: { dir: 'ffmpeg-picture', description: 'Static H.264-to-JPEG ffmpeg at /opt/bin/ffmpeg' },
} as const;

/** One of the two programs scripts/build-ffmpeg.sh makes, at /opt/bin/ffmpeg. */
export function ffmpegLayer(scope: Construct, kind: keyof typeof KINDS): lambda.LayerVersion {
  const { dir, description } = KINDS[kind];
  const source = path.join(__dirname, '../layers', dir);
  if (process.env.REQUIRE_FFMPEG === '1' && !existsSync(path.join(source, 'bin/ffmpeg'))) {
    throw new Error(`REQUIRE_FFMPEG=1 but layers/${dir}/bin/ffmpeg is missing. Run infra/scripts/build-ffmpeg.sh first.`);
  }
  return new lambda.LayerVersion(scope, 'FfmpegLayer', {
    code: lambda.Code.fromAsset(source, { exclude: ['README.md'] }),
    description,
    compatibleRuntimes: [lambda.Runtime.NODEJS_26_X],
  });
}
