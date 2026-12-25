import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PodcastSummarizerStorageStack, TTL_ATTRIBUTE } from '../lib/storage-stack';
import { assertOwnStackName, stackName, tagApp } from '../lib/naming';
import { expiresAt, PREFIX, resolutionExpiresAt, RETENTION_DAYS } from '../lambda/shared/retention';

function synth() {
  const app = new App();
  tagApp(app);
  return Template.fromStack(new PodcastSummarizerStorageStack(app, stackName('Storage')));
}

type Rule = { Id: string; Prefix: string; ExpirationInDays?: number; Status: string };
const rules = (t: Template): Rule[] => {
  const b = Object.values(t.findResources('AWS::S3::Bucket'))[0] as { Properties: { LifecycleConfiguration: { Rules: Rule[] } } };
  return b.Properties.LifecycleConfiguration.Rules;
};

test('the stack name is ours', () => {
  assert.doesNotThrow(() => assertOwnStackName(stackName('Storage')));
});

test('the bucket is private, encrypted, over TLS only, and kept when the stack goes', () => {
  const t = synth();
  t.resourceCountIs('AWS::S3::Bucket', 1);
  t.hasResourceProperties('AWS::S3::Bucket', {
    PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
    OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
  });
  t.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
  // enforceSSL: a policy statement that denies when SecureTransport is false
  t.hasResourceProperties('AWS::S3::BucketPolicy', {
    PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]) },
  });
});

test('each kind expires after the agreed time, per prefix', () => {
  const byId = Object.fromEntries(rules(synth()).map((r) => [r.Id, r]));
  assert.equal(byId.audio.ExpirationInDays, 30);
  assert.equal(byId.transcripts.ExpirationInDays, 90);
  assert.equal(byId.generated.ExpirationInDays, 90);
  assert.equal(byId.tmp.ExpirationInDays, 1);
  assert.deepEqual([byId.audio.Prefix, byId.transcripts.Prefix, byId.generated.Prefix, byId.tmp.Prefix], ['audio/', 'transcripts/', 'generated/', 'tmp/']);
  for (const r of Object.values(byId)) assert.equal(r.Status, 'Enabled');
});

test('the lifecycle rules and the shared retention constants agree', () => {
  const byId = Object.fromEntries(rules(synth()).map((r) => [r.Id, r]));
  assert.equal(byId.audio.ExpirationInDays, RETENTION_DAYS.audio);
  assert.equal(byId.transcripts.ExpirationInDays, RETENTION_DAYS.transcript);
  assert.equal(byId.generated.ExpirationInDays, RETENTION_DAYS.generated);
  assert.equal(byId.audio.Prefix, PREFIX.audio);
});

test('all tables are on-demand, point-in-time recoverable, deletion protected, kept, and expire items with expiresAt', () => {
  const t = synth();
  t.resourceCountIs('AWS::DynamoDB::Table', 6);
  for (const name of ['PodcastSummarizerJobs', 'PodcastSummarizerArtifacts', 'PodcastSummarizerSpotifyTokens', 'PodcastSummarizerSpotifyBuilds', 'PodcastSummarizerSpotifyCache', 'PodcastSummarizerGarminKeys']) {
    t.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: name,
      BillingMode: 'PAY_PER_REQUEST',
      DeletionProtectionEnabled: true,
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      TimeToLiveSpecification: { AttributeName: TTL_ATTRIBUTE, Enabled: true },
    });
  }
  t.allResources('AWS::DynamoDB::Table', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
  assert.equal(TTL_ATTRIBUTE, 'expiresAt');
});

test('table names carry the app prefix, so they cannot collide with other apps in the account', () => {
  const names = Object.values(synth().findResources('AWS::DynamoDB::Table')).map((r) => (r as { Properties: { TableName: string } }).Properties.TableName);
  for (const n of names) assert.ok(n.startsWith('PodcastSummarizer'), n);
});

test('Spotify refresh tokens have their own rotating key, kept when the stack goes', () => {
  const t = synth();
  t.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
  t.hasResource('AWS::KMS::Key', { DeletionPolicy: 'Retain' });
});

test('jobs can be listed per person, newest first', () => {
  synth().hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'PodcastSummarizerJobs',
    KeySchema: [{ AttributeName: 'jobId', KeyType: 'HASH' }],
    GlobalSecondaryIndexes: [
      Match.objectLike({ IndexName: 'byUser', KeySchema: [{ AttributeName: 'userId', KeyType: 'HASH' }, { AttributeName: 'createdAt', KeyType: 'RANGE' }] }),
    ],
  });
});

test('transcripts can be listed newest first', () => {
  synth().hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'PodcastSummarizerArtifacts',
    GlobalSecondaryIndexes: [Match.objectLike({ IndexName: 'byKind', KeySchema: [{ AttributeName: 'kind', KeyType: 'HASH' }, { AttributeName: 'createdAt', KeyType: 'RANGE' }] })],
  });
});

test('no account id or ARN with an account id is in the template', () => {
  const json = JSON.stringify(synth().toJSON());
  assert.ok(!/\b\d{12}\b/.test(json));
  assert.ok(!/arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:\d{12}/.test(json));
});

test('TTL values: whole days from creation, and a short one for source resolutions', () => {
  const now = 1_800_000_000_000;
  assert.equal(expiresAt('transcript', now), 1_800_000_000 + 90 * 86400);
  assert.equal(expiresAt('audio', now), 1_800_000_000 + 30 * 86400);
  assert.equal(expiresAt('job', now), expiresAt('transcript', now));
  assert.equal(resolutionExpiresAt(now), 1_800_000_000 + 3600);
});
