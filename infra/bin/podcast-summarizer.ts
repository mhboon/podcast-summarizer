#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { readDomainConfig } from '../lib/config';
import { PodcastSummarizerAuthStack } from '../lib/auth-stack';
import { PodcastSummarizerGardenStack } from '../lib/garden-stack';
import { PodcastSummarizerMcpStack } from '../lib/mcp-stack';
import { PodcastSummarizerPipelineStack } from '../lib/pipeline-stack';
import { PodcastSummarizerGithubOidcStack } from '../lib/github-oidc-stack';
import { PodcastSummarizerStorageStack } from '../lib/storage-stack';
import { assertOwnStackName, stackName, tagApp } from '../lib/naming';

const app = new cdk.App();
tagApp(app);

// No account IDs in source: the account comes from whichever credentials deploy (CDK_DEFAULT_ACCOUNT).
// Region defaults to eu-west-1, as in tasklister.
export const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'eu-west-1' };  // fixed: the CDK CLI fills CDK_DEFAULT_REGION from the caller's profile, which could be any region

// Validates the domain settings now, so a bad value fails early. Used by the stacks added in later changes.
export const domain = readDomainConfig({ env: process.env, context: (k) => app.node.tryGetContext(k) });

// Stacks are added one concern at a time (auth, storage, pipeline, MCP). Every stack name comes from
// stackName() in lib/naming.ts so it always starts with "PodcastSummarizer".
const authName = stackName('Auth');
assertOwnStackName(authName);
const auth = new PodcastSummarizerAuthStack(app, authName, { env, mcpDomain: domain?.mcpDomain, authDomainSeed: domain?.authDomainSeed });

const storageName = stackName('Storage');
assertOwnStackName(storageName);
const storage = new PodcastSummarizerStorageStack(app, storageName, { env });

const pipelineName = stackName('Pipeline');
assertOwnStackName(pipelineName);
const pipeline = new PodcastSummarizerPipelineStack(app, pipelineName, { env, storage });

const gardenName = stackName('Garden');
assertOwnStackName(gardenName);
const garden = new PodcastSummarizerGardenStack(app, gardenName, { env, storage });

// The MCP server needs a domain (certificate, DNS, sign-in return address), so it exists only when one is configured.
if (domain) {
  const mcpName = stackName('Mcp');
  assertOwnStackName(mcpName);
  new PodcastSummarizerMcpStack(app, mcpName, { env, auth, storage, pipeline, garden, hostedZoneId: domain.hostedZoneId, zoneName: domain.zoneName, mcpDomain: domain.mcpDomain });
}

// One-time manual bootstrap only (never deployed by CI); see lib/github-oidc-stack.ts.
const githubRepo = app.node.tryGetContext('githubRepo');
if (githubRepo) {
  const oidcName = stackName('GithubOidc');
  assertOwnStackName(oidcName);
  const optionalString = (v: unknown) => (v === undefined || v === '' ? undefined : String(v));
  new PodcastSummarizerGithubOidcStack(app, oidcName, {
    env,
    githubRepo: String(githubRepo),
    githubOwnerId: optionalString(app.node.tryGetContext('githubOwnerId')),
    githubRepoId: optionalString(app.node.tryGetContext('githubRepoId')),
  });
}
