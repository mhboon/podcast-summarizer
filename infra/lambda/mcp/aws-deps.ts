import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Transcript } from '../../../src/types';
import type { JobItem, TranscriptArtifact } from '../shared/model';
import { PREFIX } from '../shared/retention';
import { isLive } from '../shared/single-flight';
import type { Deps } from './deps';

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

const MAX_TRANSCRIPT_BYTES = 25 * 1024 * 1024;

export function awsDeps(): Deps {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const s3 = new S3Client({});
  const jobs = env('JOBS_TABLE');
  const artifacts = env('ARTIFACTS_TABLE');
  const bucket = env('DATA_BUCKET');

  return {
    async getJob(jobId) {
      const r = await db.send(new GetCommand({ TableName: jobs, Key: { jobId } }));
      // DynamoDB deletes expired items lazily (up to days later): an expired job is gone.
      const job = r.Item as JobItem | undefined;
      return isLive(job, Math.floor(Date.now() / 1000)) ? job! : null;
    },
    async getTranscriptArtifact(id) {
      const r = await db.send(new GetCommand({ TableName: artifacts, Key: { artifactKey: id } }));
      const item = r.Item as TranscriptArtifact | undefined;
      return item && item.kind === 'transcript' && isLive(item, Math.floor(Date.now() / 1000)) ? item : null;
    },
    async listTranscripts(limit) {
      const r = await db.send(
        new QueryCommand({ TableName: artifacts, IndexName: 'byKind', KeyConditionExpression: 'kind = :k', ExpressionAttributeValues: { ':k': 'transcript' }, ScanIndexForward: false, Limit: limit })
      );
      const now = Math.floor(Date.now() / 1000);
      return ((r.Items ?? []) as TranscriptArtifact[]).filter((i) => isLive(i, now));
    },
    async loadTranscript(s3Key) {
      // Only ever read what this app wrote as a transcript.
      if (!s3Key.startsWith(PREFIX.transcript) || s3Key.includes('..')) throw new Error('Refusing to read outside the transcripts prefix');
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: s3Key }));
      if ((r.ContentLength ?? 0) > MAX_TRANSCRIPT_BYTES) throw new Error('Transcript is too large to load');
      return JSON.parse((await r.Body!.transformToString('utf8'))) as Transcript;
    },
    async saveSpeakerNames(id, names) {
      await db.send(
        new UpdateCommand({
          TableName: artifacts,
          Key: { artifactKey: id },
          UpdateExpression: 'SET speakerNames = :n',
          // Never create an item by accident: only a transcript that exists can get names.
          ConditionExpression: 'attribute_exists(artifactKey) AND kind = :k',
          ExpressionAttributeValues: { ':n': names, ':k': 'transcript' },
        })
      );
    },
  };
}
