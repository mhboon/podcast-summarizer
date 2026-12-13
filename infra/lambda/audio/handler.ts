import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PollyClient, SynthesizeSpeechCommand } from '@aws-sdk/client-polly';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { generatedS3Key } from '../shared/cache-keys';
import type { AudioArtifact, TranscriptArtifact } from '../shared/model';
import { PREFIX } from '../shared/retention';
import { isLive } from '../shared/single-flight';
import { makeAudio, type AudioIO } from './run';

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

const MAX_SOURCE_BYTES = 450 * 1024 * 1024;

export function awsAudioIO(): AudioIO {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const s3 = new S3Client({});
  const polly = new PollyClient({});
  const table = env('ARTIFACTS_TABLE');
  const Bucket = env('DATA_BUCKET');
  const get = async (key: string) => {
    const r = await db.send(new GetCommand({ TableName: table, Key: { artifactKey: key } }));
    return r.Item as Record<string, unknown> | undefined;
  };
  const finish = (key: string, sets: Record<string, unknown>) => {
    const names: Record<string, string> = { '#st': 'status' };
    const values: Record<string, unknown> = { ':processing': 'processing' };
    const expr = Object.entries(sets).map(([k, v], i) => {
      names[`#k${i}`] = k;
      values[`:v${i}`] = v;
      return `#k${i} = :v${i}`;
    });
    // Only a run that is still the live one may finish it.
    return db.send(new UpdateCommand({ TableName: table, Key: { artifactKey: key }, UpdateExpression: `SET ${expr.join(', ')}`, ConditionExpression: '#st = :processing', ExpressionAttributeNames: names, ExpressionAttributeValues: values }));
  };
  return {
    nowMs: () => Date.now(),
    async getAudio(key) {
      const item = await get(key);
      return item && item.kind === 'audio' && isLive(item as { expiresAt?: number }, Math.floor(Date.now() / 1000)) ? (item as unknown as AudioArtifact) : null;
    },
    async getTranscript(id) {
      const item = await get(id);
      return item && item.kind === 'transcript' ? (item as unknown as TranscriptArtifact) : null;
    },
    async downloadSource(s3Key, file) {
      if (!s3Key.startsWith(PREFIX.audio) || s3Key.includes('..')) throw new Error('Refusing to read outside the audio prefix');
      const r = await s3.send(new GetObjectCommand({ Bucket, Key: s3Key }));
      if ((r.ContentLength ?? 0) > MAX_SOURCE_BYTES) throw new Error('Source audio is too large');
      await pipeline(r.Body as Readable, createWriteStream(file));
    },
    async synthesize(text, voice) {
      const r = await polly.send(new SynthesizeSpeechCommand({ Engine: 'neural', OutputFormat: 'mp3', SampleRate: '24000', TextType: 'text', VoiceId: voice as never, Text: text }));
      return r.AudioStream!.transformToByteArray();
    },
    async upload(s3Key, file) {
      if (!s3Key.startsWith(PREFIX.generated)) throw new Error('Refusing to write outside the generated prefix');
      const size = (await stat(file)).size;
      await s3.send(new PutObjectCommand({ Bucket, Key: s3Key, Body: createReadStream(file), ContentLength: size, ContentType: 'audio/mpeg' }));
      return size;
    },
    async markReady(key, patch) {
      await finish(key, { status: 'ready', s3Key: patch.s3Key, durationSec: patch.durationSec, bytes: patch.bytes, cost: patch.cost });
    },
    async markFailed(key, message) {
      await finish(key, { status: 'failed', error: message }).catch(() => undefined);
    },
  };
}

/** Started by create_audio with just the key of the audio item; the steps are read from the item. */
export async function handler(event: { audioKey?: string }): Promise<void> {
  if (!event.audioKey || !/^gen#[0-9a-f]{32}$/.test(event.audioKey)) throw new Error('Bad audio key');
  await makeAudio(awsAudioIO(), event.audioKey, generatedS3Key, Number(process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE ?? 1024));
}
