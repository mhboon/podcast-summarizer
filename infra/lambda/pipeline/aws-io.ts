import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { UserError } from '../../../src/errors';
import { safeGetPreferHttps } from '../../../src/net';
import { resolveSource } from '../../../src/resolve';
import { dynamoLeaseStore } from '../shared/dynamo-lease';
import { isLive } from '../shared/single-flight';
import type { PipelineIO } from './types';

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

const isLostCondition = (e: unknown) => e instanceof ConditionalCheckFailedException || (e as { name?: string }).name === 'ConditionalCheckFailedException';

export function awsIo(): PipelineIO {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const s3 = new S3Client({});
  const jobs = env('JOBS_TABLE');
  const artifacts = env('ARTIFACTS_TABLE');
  const Bucket = env('DATA_BUCKET');

  return {
    nowMs: () => Date.now(),

    async getItem(key) {
      const r = await db.send(new GetCommand({ TableName: artifacts, Key: { artifactKey: key } }));
      const item = r.Item as Record<string, unknown> | undefined;
      // DynamoDB deletes expired items lazily: an expired one is gone.
      return item && isLive(item as { expiresAt?: number }, Math.floor(Date.now() / 1000)) ? item : null;
    },
    async putItem(item) {
      await db.send(new PutCommand({ TableName: artifacts, Item: item }));
    },
    async updateJob(jobId, patch) {
      const names: Record<string, string> = {};
      const values: Record<string, unknown> = {};
      const sets = Object.entries(patch).map(([k, v], i) => {
        names[`#k${i}`] = k;
        values[`:v${i}`] = v;
        return `#k${i} = :v${i}`;
      });
      await db.send(
        new UpdateCommand({
          TableName: jobs,
          Key: { jobId },
          UpdateExpression: `SET ${sets.join(', ')}`,
          // Only ever updates a job that exists: a job is created by the tool that starts the workflow.
          ConditionExpression: 'attribute_exists(jobId)',
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        })
      );
    },
    leases: dynamoLeaseStore(db, artifacts),

    resolveSource: (url, episode) => resolveSource(url, episode),

    async headAudio(url) {
      const res = await safeGetPreferHttps(url, { method: 'HEAD', timeoutMs: 20_000 });
      res.body.resume();
      if (res.status < 200 || res.status >= 300) return {};
      const len = Number(res.headers['content-length']);
      return { etag: typeof res.headers.etag === 'string' ? res.headers.etag : undefined, length: Number.isFinite(len) && len > 0 ? len : undefined };
    },

    async s3Exists(key) {
      try {
        await s3.send(new HeadObjectCommand({ Bucket, Key: key }));
        return true;
      } catch (e) {
        if ((e as { name?: string }).name === 'NotFound') return false;
        throw e;
      }
    },

    async downloadToS3(url, key, maxBytes) {
      const host = new URL(url).host;
      let res;
      try {
        res = await safeGetPreferHttps(url, { timeoutMs: 60_000 });
      } catch (e) {
        if (e instanceof UserError) throw e;
        throw new UserError(`Download failed: could not reach ${host} (${(e as Error).message}). The host may block automated downloads; no other route was tried.`);
      }
      const finalHost = res.finalUrl.host;
      if (res.status < 200 || res.status >= 300) {
        res.body.resume();
        throw new UserError(`Download failed: ${finalHost} answered HTTP ${res.status}${finalHost !== host ? ` (redirected from ${host})` : ''}. No other route was tried.`);
      }
      const contentType = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : undefined;
      if (/text\/html/i.test(contentType ?? '')) {
        res.body.destroy();
        throw new UserError(`Download failed: ${finalHost} returned a web page, not audio. Give the direct MP3 URL or the RSS feed.`);
      }
      // Streamed straight into S3 while the hash is computed: nothing is held in memory or on disk.
      const hash = createHash('sha256');
      let bytes = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > maxBytes) return cb(new UserError(`The audio from ${finalHost} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB; that is the limit.`));
          hash.update(chunk);
          cb(null, chunk);
        },
      });
      const upload = new Upload({ client: s3, params: { Bucket, Key: key, Body: meter } });
      try {
        await Promise.all([pipeline(res.body, meter), upload.done()]);
      } catch (e) {
        await upload.abort().catch(() => undefined);
        if (e instanceof UserError) throw e;
        throw new UserError(`Download from ${finalHost} was interrupted: ${(e as Error).message}.`);
      }
      const expected = Number(res.headers['content-length'] ?? 0);
      if (expected && bytes !== expected) throw new UserError(`Download from ${finalHost} is incomplete (${bytes} of ${expected} bytes). Retry.`);
      return { sha256: hash.digest('hex'), bytes, contentType };
    },

    async s3Copy(from, to) {
      await s3.send(new CopyObjectCommand({ Bucket, Key: to, CopySource: `${Bucket}/${encodeURIComponent(from).replace(/%2F/g, '/')}` }));
    },
    async s3Delete(key) {
      await s3.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
    async s3GetText(key) {
      const r = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
      return r.Body!.transformToString('utf8');
    },
    async s3PutJson(key, value) {
      await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: JSON.stringify(value), ContentType: 'application/json' }));
    },

    async completeWork(key, owner, attrs) {
      const names: Record<string, string> = { '#s': 'status', '#o': 'owner' };
      const values: Record<string, unknown> = { ':done': 'done', ':owner': owner };
      const sets = ['#s = :done'];
      Object.entries(attrs).forEach(([k, v], i) => {
        names[`#a${i}`] = k;
        values[`:a${i}`] = v;
        sets.push(`#a${i} = :a${i}`);
      });
      try {
        await db.send(
          new UpdateCommand({
            TableName: artifacts,
            Key: { artifactKey: key },
            UpdateExpression: `SET ${sets.join(', ')} REMOVE leaseUntil`,
            // Only the run that holds the work may finish it; a run that was taken over cannot overwrite.
            ConditionExpression: '#o = :owner AND #s = :running',
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: { ...values, ':running': 'running' },
          })
        );
        return true;
      } catch (e) {
        if (isLostCondition(e)) return false;
        throw e;
      }
    },
    async failWork(key, owner) {
      try {
        await db.send(
          new UpdateCommand({
            TableName: artifacts,
            Key: { artifactKey: key },
            UpdateExpression: 'SET #s = :failed REMOVE leaseUntil',
            ConditionExpression: '#o = :owner AND #s = :running',
            ExpressionAttributeNames: { '#s': 'status', '#o': 'owner' },
            ExpressionAttributeValues: { ':failed': 'failed', ':owner': owner, ':running': 'running' },
          })
        );
      } catch (e) {
        if (!isLostCondition(e)) throw e;
      }
    },
  };
}

