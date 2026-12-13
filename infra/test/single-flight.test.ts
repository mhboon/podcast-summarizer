import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { dynamoLeaseStore, renewLease } from '../lambda/shared/dynamo-lease';
import { claimWork, isLive, type LeaseStore, type WorkItem } from '../lambda/shared/single-flight';

/** The same rules as the DynamoDB condition, in memory, so the decision logic can be tested end to end. */
function memoryStore(initial: WorkItem[] = []) {
  const items = new Map(initial.map((i) => [i.artifactKey, { ...i }]));
  const store: LeaseStore = {
    async tryClaim(key, owner, now, lease, refresh) {
      const it = items.get(key);
      const free = !it || (refresh ? it.status !== 'running' || (it.leaseUntil ?? 0) < now : it.status === 'failed' || (it.status === 'running' && (it.leaseUntil ?? 0) < now) || (it.status === 'done' && (it.expiresAt ?? Infinity) < now));
      if (!free) return false;
      items.set(key, { ...(it ?? {}), artifactKey: key, status: 'running', owner, leaseUntil: lease });
      return true;
    },
    async get(key) {
      return items.get(key) ?? null;
    },
  };
  return { store, items };
}
const OPTS = { nowSec: 1000, leaseSeconds: 900 };

test('the first request claims the work; the second attaches to it', async () => {
  const { store } = memoryStore();
  assert.deepEqual(await claimWork(store, 'tr#1', 'job-a', OPTS), { outcome: 'claimed' });
  const second = await claimWork(store, 'tr#1', 'job-b', { ...OPTS, nowSec: 1010 });
  assert.deepEqual(second, { outcome: 'running', owner: 'job-a', leaseUntil: 1900 });
});

test('two requests at the same moment: exactly one wins', async () => {
  const { store } = memoryStore();
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => claimWork(store, 'tr#1', `job-${i}`, OPTS)));
  assert.equal(results.filter((r) => r.outcome === 'claimed').length, 1);
  assert.equal(results.filter((r) => r.outcome === 'running').length, 9);
});

test('finished work is used, not repeated', async () => {
  const { store } = memoryStore([{ artifactKey: 'tr#1', status: 'done', expiresAt: 999_999 }]);
  const r = await claimWork(store, 'tr#1', 'job-b', OPTS);
  assert.equal(r.outcome, 'done');
});

test('finished work that has expired but is not yet deleted is redone', async () => {
  const { store } = memoryStore([{ artifactKey: 'tr#1', status: 'done', expiresAt: 500 }]);
  assert.deepEqual(await claimWork(store, 'tr#1', 'job-b', OPTS), { outcome: 'claimed' });
});

test('a crashed run: once its lease has run out, the next request takes over', async () => {
  const { store, items } = memoryStore([{ artifactKey: 'tr#1', status: 'running', owner: 'dead', leaseUntil: 999 }]);
  assert.deepEqual(await claimWork(store, 'tr#1', 'job-b', OPTS), { outcome: 'claimed' });
  assert.equal(items.get('tr#1')!.owner, 'job-b');
});

test('a run whose lease is still valid is never taken over, not even by refresh', async () => {
  const { store } = memoryStore([{ artifactKey: 'tr#1', status: 'running', owner: 'a', leaseUntil: 5000 }]);
  assert.equal((await claimWork(store, 'tr#1', 'b', OPTS)).outcome, 'running');
  assert.equal((await claimWork(store, 'tr#1', 'b', { ...OPTS, refresh: true })).outcome, 'running');
});

test('refresh redoes finished work', async () => {
  const { store } = memoryStore([{ artifactKey: 'tr#1', status: 'done', expiresAt: 999_999 }]);
  assert.deepEqual(await claimWork(store, 'tr#1', 'b', { ...OPTS, refresh: true }), { outcome: 'claimed' });
});

test('a failed run is retried by the next request', async () => {
  const { store } = memoryStore([{ artifactKey: 'tr#1', status: 'failed' }]);
  assert.deepEqual(await claimWork(store, 'tr#1', 'b', OPTS), { outcome: 'claimed' });
});

test('isLive: no expiry means live; past expiry means gone', () => {
  assert.equal(isLive({ expiresAt: 2000 }, 1000), true);
  assert.equal(isLive({ expiresAt: 999 }, 1000), false);
  assert.equal(isLive({}, 1000), true);
  assert.equal(isLive(null, 1000), false);
  assert.equal(isLive(undefined, 1000), false);
});

// ---- the DynamoDB side: what is sent, and how a lost claim is read

function fakeDb(handler: (cmd: UpdateCommand) => unknown) {
  const sent: UpdateCommand[] = [];
  return { sent, db: { send: async (c: UpdateCommand) => (sent.push(c), handler(c)) } as never };
}
const lost = () => {
  throw new ConditionalCheckFailedException({ message: 'x', $metadata: {} });
};

test('the claim is one conditional update that keeps existing attributes and sets a cleanup expiry only if none', async () => {
  const { db, sent } = fakeDb(() => ({}));
  assert.equal(await dynamoLeaseStore(db, 'T').tryClaim('tr#1', 'job-a', 1000, 1900, false), true);
  const input = sent[0].input;
  assert.equal(input.TableName, 'T');
  assert.match(String(input.UpdateExpression), /^SET #s = :running, #o = :owner, leaseUntil = :lease, expiresAt = if_not_exists\(expiresAt, :cleanup\)$/);
  assert.equal(input.ExpressionAttributeValues![':cleanup'], 1900 + 86400);
  assert.ok(!/REMOVE|DELETE/i.test(String(input.UpdateExpression)));
  const cond = String(input.ConditionExpression);
  assert.match(cond, /attribute_not_exists\(artifactKey\)/);
  assert.match(cond, /#s = :failed/);
  assert.match(cond, /#s = :running AND leaseUntil < :now/);
  assert.match(cond, /#s = :done AND expiresAt < :now/);
  assert.ok(!/#s <> :running/.test(cond), 'without refresh, finished work is not claimable');
});

test('with refresh, anything that is not a live run can be claimed', async () => {
  const { db, sent } = fakeDb(() => ({}));
  await dynamoLeaseStore(db, 'T').tryClaim('tr#1', 'a', 1000, 1900, true);
  assert.match(String(sent[0].input.ConditionExpression), /#s <> :running OR leaseUntil < :now/);
});

test('a lost claim is "false", any other error is raised', async () => {
  assert.equal(await dynamoLeaseStore(fakeDb(lost).db, 'T').tryClaim('k', 'a', 1, 2, false), false);
  const boom = fakeDb(() => {
    throw new Error('ProvisionedThroughputExceeded');
  });
  await assert.rejects(dynamoLeaseStore(boom.db, 'T').tryClaim('k', 'a', 1, 2, false), /Throughput/);
});

test('renewing a lease only works for its owner', async () => {
  const ok = fakeDb(() => ({}));
  assert.equal(await renewLease(ok.db, 'T', 'k', 'job-a', 5000), true);
  assert.match(String(ok.sent[0].input.ConditionExpression), /#o = :owner AND #s = :running/);
  assert.equal(await renewLease(fakeDb(lost).db, 'T', 'k', 'job-b', 5000), false);
});
