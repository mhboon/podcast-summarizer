import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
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
  const sfn = new SFNClient({});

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
    async listActiveJobs(userId) {
      const r = await db.send(
        new QueryCommand({ TableName: jobs, IndexName: 'byUser', KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': userId }, ScanIndexForward: false, Limit: 25 })
      );
      const now = Math.floor(Date.now() / 1000);
      return ((r.Items ?? []) as JobItem[]).filter((j) => isLive(j, now) && ['queued', 'downloading', 'transcribing'].includes(j.status));
    },
    async takeDailySlot(userId, day, max) {
      // One counter item per person and day, in the jobs table (it has no userId attribute, so it is
      // not in the byUser index and get_job never shows it). The condition makes the count atomic.
      try {
        await db.send(
          new UpdateCommand({
            TableName: jobs,
            Key: { jobId: `quota#${userId}#${day}` },
            UpdateExpression: 'ADD #n :one SET expiresAt = :exp',
            ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
            ExpressionAttributeNames: { '#n': 'n' },
            ExpressionAttributeValues: { ':one': 1, ':max': max, ':exp': Math.floor(Date.now() / 1000) + 3 * 86400 },
          })
        );
        return true;
      } catch (e) {
        if ((e as { name?: string }).name === 'ConditionalCheckFailedException') return false;
        throw e;
      }
    },
    async createJob(job) {
      await db.send(new PutCommand({ TableName: jobs, Item: job, ConditionExpression: 'attribute_not_exists(jobId)' }));
    },
    async startWorkflow(input) {
      await sfn.send(new StartExecutionCommand({ stateMachineArn: env('STATE_MACHINE_ARN'), name: input.jobId, input: JSON.stringify(input) }));
    },
    async markJobFailed(jobId, message) {
      await db.send(
        new UpdateCommand({
          TableName: jobs,
          Key: { jobId },
          UpdateExpression: 'SET #s = :failed, #e = :msg',
          ConditionExpression: 'attribute_exists(jobId)',
          ExpressionAttributeNames: { '#s': 'status', '#e': 'error' },
          ExpressionAttributeValues: { ':failed': 'failed', ':msg': message },
        })
      );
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
