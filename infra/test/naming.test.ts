import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as sns from 'aws-cdk-lib/aws-sns';
import { assertOwnStackName, stackName, tagApp, STACK_PREFIX } from '../lib/naming';

test('stackName always starts with the prefix and ends with Stack', () => {
  assert.equal(stackName('Auth'), 'PodcastSummarizerAuthStack');
  assert.ok(stackName('Mcp').startsWith(STACK_PREFIX));
});

test('stackName rejects names that are not PascalCase', () => {
  for (const bad of ['', 'auth', 'My-Stack', 'A B']) assert.throws(() => stackName(bad), /PascalCase/, bad);
});

test('assertOwnStackName accepts own stacks', () => {
  assert.doesNotThrow(() => assertOwnStackName(stackName('Storage')));
});

test('assertOwnStackName refuses names without the prefix or that belong to other apps in the account', () => {
  for (const other of ['TasklisterMcpStack', 'PoplaBackendStack', 'GithubOidcStack', 'CDKToolkit', 'AuthStack']) {
    assert.throws(() => assertOwnStackName(other), Error, other);
  }
});

test('tagApp puts the app tag on resources', () => {
  const app = new App();
  tagApp(app);
  const stack = new Stack(app, stackName('Test'));
  new sns.Topic(stack, 'T');
  const tags = Template.fromStack(stack).findResources('AWS::SNS::Topic');
  const props = Object.values(tags)[0] as { Properties: { Tags: { Key: string; Value: string }[] } };
  assert.deepEqual(props.Properties.Tags, [{ Key: 'app', Value: 'podcast-summarizer' }]);
});
