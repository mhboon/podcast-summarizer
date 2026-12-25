import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { UserError } from '../../../src/errors';
import type { Build, SpotifyDeps, TokenRecord } from './deps';
import { PARAMETERS } from './parameters';

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

export function spotifyAwsDeps(): SpotifyDeps {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const kms = new KMSClient({});
  const ssm = new SSMClient({});
  const lambdaClient = new LambdaClient({});
  const tokens = env('SPOTIFY_TOKENS_TABLE');
  const builds = env('SPOTIFY_BUILDS_TABLE');
  const cache = env('SPOTIFY_CACHE_TABLE');
  const now = () => Math.floor(Date.now() / 1000);

  // Read once per container. A missing parameter is not cached, so adding it works without a redeploy.
  const secrets = new Map<string, string>();
  async function secret(name: string): Promise<string> {
    const hit = secrets.get(name);
    if (hit) return hit;
    try {
      const r = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      const value = r.Parameter?.Value;
      if (!value) throw new Error('empty');
      secrets.set(name, value);
      return value;
    } catch (e) {
      if ((e as { name?: string }).name !== 'ParameterNotFound') throw e;
      throw new UserError(`The server is not set up for this yet: the admin must create the SSM parameter ${name}.`);
    }
  }

  return {
    app: async () => ({ clientId: await secret(PARAMETERS.clientId), clientSecret: await secret(PARAMETERS.clientSecret) }),
    listenbrainzToken: () => secret(PARAMETERS.listenbrainzToken),
    async seal(userId, text) {
      const r = await kms.send(new EncryptCommand({ KeyId: env('SPOTIFY_KEY_ID'), Plaintext: Buffer.from(text, 'utf8'), EncryptionContext: { userId } }));
      return Buffer.from(r.CiphertextBlob!).toString('base64');
    },
    async open(userId, sealed) {
      const r = await kms.send(new DecryptCommand({ KeyId: env('SPOTIFY_KEY_ID'), CiphertextBlob: Buffer.from(sealed, 'base64'), EncryptionContext: { userId } }));
      return Buffer.from(r.Plaintext!).toString('utf8');
    },
    async getToken(userId) {
      const r = await db.send(new GetCommand({ TableName: tokens, Key: { userId }, ConsistentRead: true }));
      return (r.Item as TokenRecord | undefined) ?? null;
    },
    async putToken(record) {
      await db.send(new PutCommand({ TableName: tokens, Item: record }));
    },
    async deleteToken(userId) {
      await db.send(new DeleteCommand({ TableName: tokens, Key: { userId } }));
    },
    async cacheGet(key) {
      const r = await db.send(new GetCommand({ TableName: cache, Key: { cacheKey: key } }));
      return r.Item && r.Item.expiresAt > now() ? r.Item.value : undefined;
    },
    async cachePut(key, value, ttlSeconds) {
      await db.send(new PutCommand({ TableName: cache, Item: { cacheKey: key, value, expiresAt: now() + ttlSeconds } }));
    },
    async getBuild(buildId) {
      const r = await db.send(new GetCommand({ TableName: builds, Key: { buildId }, ConsistentRead: true }));
      const item = r.Item as Build | undefined;
      return item && item.expiresAt > now() ? item : null;
    },
    async putBuild(build) {
      await db.send(new PutCommand({ TableName: builds, Item: build }));
    },
    async startBuild(buildId) {
      await lambdaClient.send(new InvokeCommand({ FunctionName: env('SPOTIFY_WORKER_FUNCTION'), InvocationType: 'Event', Payload: JSON.stringify({ buildId }) }));
    },
    async takeDailySlot(userId, day, max) {
      // The same per person and day counter as the other tools, in the jobs table.
      try {
        await db.send(
          new UpdateCommand({
            TableName: env('JOBS_TABLE'),
            Key: { jobId: `quota#${userId}#${day}` },
            UpdateExpression: 'ADD #n :one SET expiresAt = :exp',
            ConditionExpression: 'attribute_not_exists(#n) OR #n < :max',
            ExpressionAttributeNames: { '#n': 'n' },
            ExpressionAttributeValues: { ':one': 1, ':max': max, ':exp': now() + 3 * 86400 },
          })
        );
        return true;
      } catch (e) {
        if ((e as { name?: string }).name === 'ConditionalCheckFailedException') return false;
        throw e;
      }
    },
    fetch: (...args) => fetch(...args),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
