import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DeleteCommand, paginateScan, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { document, env, nestAwsDeps } from './aws-deps';
import type { CaptureDeps, NestConnection } from './deps';
import { toPicture } from './picture';
import { recordKeyframe } from './stream';

/** What the capture Lambda needs on top. */
export function captureAwsDeps(): CaptureDeps {
  const db = document(true);
  const s3 = new S3Client({});
  const TableName = env('NEST_CONNECTIONS_TABLE');
  return {
    ...nestAwsDeps(db),
    async listConnections() {
      const all: NestConnection[] = [];
      for await (const page of paginateScan({ client: db }, { TableName, ConsistentRead: true })) all.push(...((page.Items ?? []) as NestConnection[]));
      return all;
    },
    async deleteConnection({ userId, sealed }) {
      await db
        .send(new DeleteCommand({ TableName, Key: { userId }, ConditionExpression: 'sealed = :sealed', ExpressionAttributeValues: { ':sealed': sealed } }))
        .catch((e: unknown) => {
          if ((e as { name?: string }).name !== 'ConditionalCheckFailedException') throw e;
        });
    },
    async putRound({ userId, sealed }, round) {
      await db
        .send(new UpdateCommand({ TableName, Key: { userId }, UpdateExpression: 'SET lastRound = :r', ConditionExpression: 'sealed = :sealed', ExpressionAttributeValues: { ':r': round, ':sealed': sealed } }))
        .catch((e: unknown) => {
          if ((e as { name?: string }).name !== 'ConditionalCheckFailedException') throw e; // disconnected or connected again meanwhile
        });
    },
    async putPhoto(key, jpeg, keepFirst) {
      await s3
        .send(new PutObjectCommand({ Bucket: env('GARDEN_BUCKET'), Key: key, Body: jpeg, ContentType: 'image/jpeg', ...(keepFirst ? { IfNoneMatch: '*' } : {}) }))
        .catch((e: unknown) => {
          if (!keepFirst || (e as { name?: string }).name !== 'PreconditionFailed') throw e;
        });
    },
    async takePicture(exchange) {
      return toPicture(await recordKeyframe(exchange));
    },
  };
}
