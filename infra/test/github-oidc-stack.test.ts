import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { deploySubjects, PodcastSummarizerGithubOidcStack } from '../lib/github-oidc-stack';
import { assertOwnStackName, stackName } from '../lib/naming';

const env = { account: '111111111111', region: 'eu-west-1' };
const synth = (props: { githubRepo: string; githubOwnerId?: string; githubRepoId?: string }) =>
  Template.fromStack(new PodcastSummarizerGithubOidcStack(new App(), stackName('GithubOidc'), { env, ...props }));

test('the stack name is ours and not the existing GithubOidcStack', () => {
  assert.equal(stackName('GithubOidc'), 'PodcastSummarizerGithubOidcStack');
  assert.doesNotThrow(() => assertOwnStackName(stackName('GithubOidc')));
});

test('only this repo on main can assume the role, and it creates no OIDC provider', () => {
  const t = synth({ githubRepo: 'mhboon/podcast-summarizer', githubOwnerId: '123', githubRepoId: '456' });
  t.resourceCountIs('AWS::IAM::OIDCProvider', 0);
  const role = Object.values(t.findResources('AWS::IAM::Role'))[0].Properties as { AssumeRolePolicyDocument: { Statement: { Action: string; Condition: { StringEquals: Record<string, unknown> } }[] } };
  const [s] = role.AssumeRolePolicyDocument.Statement;
  assert.equal(s.Action, 'sts:AssumeRoleWithWebIdentity');
  assert.equal(s.Condition.StringEquals['token.actions.githubusercontent.com:aud'], 'sts.amazonaws.com');
  assert.deepEqual(s.Condition.StringEquals['token.actions.githubusercontent.com:sub'], [
    'repo:mhboon/podcast-summarizer:ref:refs/heads/main',
    'repo:mhboon@123/podcast-summarizer@456:ref:refs/heads/main',
  ]);
});

test('the role can only assume the two CDK bootstrap roles in eu-west-1, nothing else', () => {
  const t = synth({ githubRepo: 'mhboon/podcast-summarizer' });
  const policy = Object.values(t.findResources('AWS::IAM::Policy'))[0].Properties as { PolicyDocument: { Statement: { Action: string; Resource: unknown[] }[] } };
  assert.equal(policy.PolicyDocument.Statement.length, 1);
  assert.equal(policy.PolicyDocument.Statement[0].Action, 'sts:AssumeRole');
  const res = JSON.stringify(policy.PolicyDocument.Statement[0].Resource);
  assert.equal(policy.PolicyDocument.Statement[0].Resource.length, 2);
  assert.match(res, /deploy-role/);
  assert.match(res, /file-publishing-role/);
  assert.ok(!/\*/.test(res) && !res.includes('us-east-1'));
});

test('bad repository or id values are refused', () => {
  for (const bad of ['', 'no-slash', 'a/b/c', 'a/b c', '-x/y', 'a/../b']) assert.throws(() => deploySubjects(bad), /githubRepo/, bad);
  assert.throws(() => deploySubjects('a/b', '1'), /together/);
  assert.throws(() => deploySubjects('a/b', 'x', '2'), /numeric/);
});
