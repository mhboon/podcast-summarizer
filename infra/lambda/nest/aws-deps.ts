import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { notSetUp } from './client';
import { NEST_PARAMETERS } from './config';
import type { NestDeps } from './deps';

export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

export const document = (removeUndefinedValues = false) => DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues } });

/** What the connect pages need. The capture Lambda adds to it in capture-deps.ts, so this one stays free of WebRTC. */
export function nestAwsDeps(db = document()): NestDeps {
  const kms = new KMSClient({});
  const ssm = new SSMClient({});
  // Shares the token key with Spotify and Garmin; the context keeps one app's ciphertext from being opened as another's.
  const context = (userId: string) => ({ userId, app: 'nest' });
  // Read once per container. A missing parameter is not remembered, so adding it works without a redeploy.
  const values = new Map<string, string>();
  async function parameter(name: string): Promise<string> {
    const hit = values.get(name);
    if (hit) return hit;
    const r = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true })).catch((e: unknown) => {
      throw (e as { name?: string }).name === 'ParameterNotFound' ? notSetUp(name) : e;
    });
    const value = r.Parameter?.Value;
    if (!value) throw notSetUp(name);
    values.set(name, value);
    return value;
  }
  return {
    async app() {
      const [projectId, clientId, clientSecret] = await Promise.all([parameter(NEST_PARAMETERS.projectId), parameter(NEST_PARAMETERS.clientId), parameter(NEST_PARAMETERS.clientSecret)]);
      return { projectId, clientId, clientSecret };
    },
    async seal(userId, text) {
      const r = await kms.send(new EncryptCommand({ KeyId: env('TOKEN_KEY_ID'), Plaintext: Buffer.from(text, 'utf8'), EncryptionContext: context(userId) }));
      return Buffer.from(r.CiphertextBlob!).toString('base64');
    },
    async open(userId, sealed) {
      const r = await kms.send(new DecryptCommand({ KeyId: env('TOKEN_KEY_ID'), CiphertextBlob: Buffer.from(sealed, 'base64'), EncryptionContext: context(userId) }));
      return Buffer.from(r.Plaintext!).toString('utf8');
    },
    async putConnection(connection) {
      await db.send(new PutCommand({ TableName: env('NEST_CONNECTIONS_TABLE'), Item: connection }));
    },
    fetch: (...args) => fetch(...args),
  };
}
