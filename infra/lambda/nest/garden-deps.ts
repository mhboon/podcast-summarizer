import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetObjectCommand, paginateListObjectsV2, S3Client } from '@aws-sdk/client-s3';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { document, env, nestAwsDeps } from './aws-deps';
import type { GardenDeps, GardenNote, NestConnection } from './deps';

/** What the MCP server needs: the connect pages and the garden tools. */
export function gardenAwsDeps(): GardenDeps {
  const db = document();
  const s3 = new S3Client({});
  const lambda = new LambdaClient({});
  return {
    ...nestAwsDeps(db),
    async getConnection(userId) {
      const r = await db.send(new GetCommand({ TableName: env('NEST_CONNECTIONS_TABLE'), Key: { userId }, ConsistentRead: true }));
      return (r.Item as NestConnection | undefined) ?? null;
    },
    async listPhotos(prefix, from) {
      const names: string[] = [];
      for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket: env('GARDEN_BUCKET'), Prefix: prefix, StartAfter: `${prefix}${from}` })) {
        for (const { Key } of page.Contents ?? []) {
          if (Key?.endsWith('.jpg') && !Key.endsWith('.small.jpg')) names.push(Key.slice(prefix.length, -'.jpg'.length));
        }
      }
      return names;
    },
    async getPhoto(key) {
      try {
        const r = await s3.send(new GetObjectCommand({ Bucket: env('GARDEN_BUCKET'), Key: key }));
        return Buffer.from(await r.Body!.transformToByteArray());
      } catch (e) {
        if ((e as { name?: string }).name === 'NoSuchKey') return null;
        throw e;
      }
    },
    async startRound(userId, at) {
      await lambda.send(new InvokeCommand({ FunctionName: env('GARDEN_CAPTURE_FUNCTION'), InvocationType: 'Event', Payload: JSON.stringify({ userId, requestedAt: at }) }));
    },
    async takeDailySlot(userId, day, max) {
      // The same kind of counter as the other tools have in the jobs table, under its own name.
      try {
        await db.send(
          new UpdateCommand({
            TableName: env('JOBS_TABLE'),
            Key: { jobId: `quota#garden#${userId}#${day}` },
            UpdateExpression: 'ADD #n :one SET expiresAt = :exp',
            ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
            ExpressionAttributeNames: { '#n': 'n' },
            ExpressionAttributeValues: { ':one': 1, ':max': max, ':exp': Math.floor(Date.now() / 1000) + 3 * 86_400 },
          })
        );
        return true;
      } catch (e) {
        if ((e as { name?: string }).name === 'ConditionalCheckFailedException') return false;
        throw e;
      }
    },
    async putNote(note) {
      await db.send(new PutCommand({ TableName: env('GARDEN_NOTES_TABLE'), Item: note }));
    },
    async listNotes(userId, limit) {
      const r = await db.send(
        new QueryCommand({ TableName: env('GARDEN_NOTES_TABLE'), KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': userId }, ScanIndexForward: false, Limit: limit })
      );
      return (r.Items ?? []) as GardenNote[];
    },
  };
}
