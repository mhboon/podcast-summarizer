import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { GarminDeps, KeyRecord } from './deps';

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

export function garminAwsDeps(): GarminDeps {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const kms = new KMSClient({});
  const table = env('GARMIN_KEYS_TABLE');
  // Shares the token key with Spotify; the context keeps one app's ciphertext from being opened as the other's.
  const context = (userId: string) => ({ userId, app: 'garmin' });
  return {
    async seal(userId, text) {
      const r = await kms.send(new EncryptCommand({ KeyId: env('SPOTIFY_KEY_ID'), Plaintext: Buffer.from(text, 'utf8'), EncryptionContext: context(userId) }));
      return Buffer.from(r.CiphertextBlob!).toString('base64');
    },
    async open(userId, sealed) {
      const r = await kms.send(new DecryptCommand({ KeyId: env('SPOTIFY_KEY_ID'), CiphertextBlob: Buffer.from(sealed, 'base64'), EncryptionContext: context(userId) }));
      return Buffer.from(r.Plaintext!).toString('utf8');
    },
    async getKey(userId) {
      const r = await db.send(new GetCommand({ TableName: table, Key: { userId }, ConsistentRead: true }));
      return (r.Item as KeyRecord | undefined) ?? null;
    },
    async putKey(record) {
      await db.send(new PutCommand({ TableName: table, Item: record }));
    },
    async deleteKey(userId) {
      await db.send(new DeleteCommand({ TableName: table, Key: { userId } }));
    },
    fetch: (...args) => fetch(...args),
  };
}
