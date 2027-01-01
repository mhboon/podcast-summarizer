import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PodcastSummarizerGardenStack } from '../lib/garden-stack';
import { assertOwnStackName, stackName } from '../lib/naming';
import { PodcastSummarizerStorageStack } from '../lib/storage-stack';

const env = { account: '111111111111', region: 'eu-west-1' }; // made up, so the stacks can refer to each other
const app = new App();
const storage = new PodcastSummarizerStorageStack(app, stackName('Storage'), { env });
const t = Template.fromStack(new PodcastSummarizerGardenStack(app, stackName('Garden'), { env, storage }));

test('the stack name is ours', () => assert.doesNotThrow(() => assertOwnStackName(stackName('Garden'))));

test('photos are private, recent ones expire after 90 days and weekly ones do not', () => {
  t.hasResource('AWS::S3::Bucket', {
    DeletionPolicy: 'Retain',
    Properties: {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      LifecycleConfiguration: { Rules: [Match.objectLike({ Prefix: 'photos/', ExpirationInDays: 90, Status: 'Enabled' })] },
    },
  });
});

test('the schedule runs six times a day in local time and passes its planned time', () => {
  t.hasResourceProperties('AWS::Scheduler::Schedule', {
    ScheduleExpression: 'cron(0 1,5,9,13,17,21 * * ? *)',
    ScheduleExpressionTimezone: 'Europe/Amsterdam',
    Target: Match.objectLike({ Input: '{"scheduledTime":"<aws.scheduler.scheduled-time>"}' }),
  });
});

test('the capture Lambda is outside a VPC, has ffmpeg, and logs for a month', () => {
  t.hasResourceProperties('AWS::Lambda::Function', { Runtime: 'nodejs26.x', VpcConfig: Match.absent(), Layers: Match.anyValue() });
  t.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
});

test('it can add photos but not read or delete them, and only decrypt with the key', () => {
  const statements = Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } }).Properties.PolicyDocument.Statement);
  const actions = statements.flatMap((s) => s.Action).sort();
  assert.deepEqual([...new Set(actions)], ['dynamodb:DeleteItem', 'dynamodb:Scan', 'dynamodb:UpdateItem', 'kms:Decrypt', 'lambda:InvokeFunction', 's3:PutObject', 'ssm:GetParameter']);
  for (const s of statements.filter((x) => [x.Action].flat().includes('ssm:GetParameter'))) assert.match(JSON.stringify(s.Resource), /parameter\/podcast-summarizer\/nest\//);
});
