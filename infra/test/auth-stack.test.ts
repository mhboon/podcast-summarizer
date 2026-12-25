import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { PodcastSummarizerAuthStack } from '../lib/auth-stack';
import { assertOwnStackName, stackName, tagApp } from '../lib/naming';

function synth(mcpDomain?: string, authDomainSeed?: string) {
  const app = new App();
  tagApp(app);
  const stack = new PodcastSummarizerAuthStack(app, stackName('Auth'), { mcpDomain, authDomainSeed });
  return Template.fromStack(stack);
}

test('the stack name is ours', () => {
  assert.doesNotThrow(() => assertOwnStackName(stackName('Auth')));
  assert.equal(stackName('Auth'), 'PodcastSummarizerAuthStack');
});

test('the pool has no self sign-up, no recovery by mail, and cannot be deleted by accident', () => {
  const t = synth();
  t.hasResourceProperties('AWS::Cognito::UserPool', {
    AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'admin_only', Priority: 1 }] },
    DeletionProtection: 'ACTIVE',
  });
  t.hasResource('AWS::Cognito::UserPool', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
});

test('there is a Members group', () => {
  synth().hasResourceProperties('AWS::Cognito::UserPoolGroup', { GroupName: 'Members' });
});

test('without a domain there is a pool but no sign-in page and no MCP client', () => {
  const t = synth();
  t.resourceCountIs('AWS::Cognito::UserPoolDomain', 0);
  t.resourceCountIs('AWS::Cognito::UserPoolClient', 0);
});

test('with a domain: a public PKCE-style client whose only return address is the MCP /callback', () => {
  const t = synth('podcast.example.org');
  t.hasResourceProperties('AWS::Cognito::UserPoolClient', {
    GenerateSecret: false,
    AllowedOAuthFlows: ['code'],
    AllowedOAuthFlowsUserPoolClient: true,
    CallbackURLs: ['https://podcast.example.org/callback'],
    SupportedIdentityProviders: ['COGNITO'],
    // refresh only: no password or SRP sign-in with this client id
    ExplicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH'],
    PreventUserExistenceErrors: 'ENABLED',
  });
  t.resourceCountIs('AWS::Cognito::UserPoolClient', 1);
});

test('the sign-in page prefix is derived from the domain and contains nothing personal', () => {
  const t = synth('podcast.example.org');
  const domains = Object.values(t.findResources('AWS::Cognito::UserPoolDomain')) as { Properties: { Domain: string } }[];
  assert.equal(domains.length, 1);
  assert.match(domains[0].Properties.Domain, /^podcast-summarizer-[0-9a-f]{8}$/);
  assert.ok(!domains[0].Properties.Domain.includes('example'));
});

test('no account id or ARN is hard-coded in the template', () => {
  const json = JSON.stringify(synth('podcast.example.org').toJSON());
  assert.ok(!/\b\d{12}\b/.test(json), 'no 12-digit account id');
  assert.ok(!/arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:\d{12}/.test(json), 'no ARN with an account id');
});

test('the sign-in address stays when the MCP domain changes and the first domain is given as seed', () => {
  const prefix = (t: ReturnType<typeof synth>) => Object.values(t.findResources('AWS::Cognito::UserPoolDomain'))[0].Properties.Domain;
  const first = prefix(synth('podcast.example.org'));
  assert.notEqual(prefix(synth('mcp.tools.example.org')), first);
  assert.equal(prefix(synth('mcp.tools.example.org', 'podcast.example.org')), first);
});
