import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { LeaseStore, WorkItem } from './single-flight';

/** One day past the lease, so an abandoned claim cleans itself up (a finished item keeps its own expiry). */
const CLAIM_GRACE_SECONDS = 86400;

/**
 * The lease store on the Artifacts table. The claim is a single conditional UpdateItem: DynamoDB decides who wins.
 * It updates (not replaces) the item, so a refresh keeps what is already there (shared speaker names) and a finished
 * item stays readable while it is made again.
 */
export function dynamoLeaseStore(db: Pick<DynamoDBDocumentClient, 'send'>, table: string): LeaseStore {
  return {
    async tryClaim(key, owner, nowSec, leaseUntil, refresh) {
      const free = refresh
        ? 'attribute_not_exists(artifactKey) OR #s <> :running OR leaseUntil < :now'
        : 'attribute_not_exists(artifactKey) OR #s = :failed OR (#s = :running AND leaseUntil < :now) OR (#s = :done AND expiresAt < :now)';
      try {
        await db.send(
          new UpdateCommand({
            TableName: table,
            Key: { artifactKey: key },
            UpdateExpression: 'SET #s = :running, #o = :owner, leaseUntil = :lease, expiresAt = if_not_exists(expiresAt, :cleanup)',
            ConditionExpression: free,
            ExpressionAttributeNames: { '#s': 'status', '#o': 'owner' },
            // DynamoDB refuses a value the expressions do not use, so :failed and :done are sent only when the condition has them.
            ExpressionAttributeValues: {
              ':running': 'running',
              ':owner': owner,
              ':now': nowSec,
              ':lease': leaseUntil,
              ':cleanup': leaseUntil + CLAIM_GRACE_SECONDS,
              ...(refresh ? {} : { ':failed': 'failed', ':done': 'done' }),
            },
          })
        );
        return true;
      } catch (e) {
        if (e instanceof ConditionalCheckFailedException || (e as { name?: string }).name === 'ConditionalCheckFailedException') return false;
        throw e;
      }
    },
    async get(key) {
      const r = await db.send(new GetCommand({ TableName: table, Key: { artifactKey: key } }));
      return (r.Item as WorkItem | undefined) ?? null;
    },
  };
}

/** The owner extends its lease while it works. False if it no longer owns the work (someone took over). */
export async function renewLease(db: Pick<DynamoDBDocumentClient, 'send'>, table: string, key: string, owner: string, leaseUntil: number): Promise<boolean> {
  try {
    await db.send(
      new UpdateCommand({
        TableName: table,
        Key: { artifactKey: key },
        UpdateExpression: 'SET leaseUntil = :lease',
        ConditionExpression: '#o = :owner AND #s = :running',
        ExpressionAttributeNames: { '#o': 'owner', '#s': 'status' },
        ExpressionAttributeValues: { ':lease': leaseUntil, ':owner': owner, ':running': 'running' },
      })
    );
    return true;
  } catch (e) {
    if ((e as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw e;
  }
}
