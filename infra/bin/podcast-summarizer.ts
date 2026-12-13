#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { readDomainConfig } from '../lib/config';
import { PodcastSummarizerAuthStack } from '../lib/auth-stack';
import { PodcastSummarizerStorageStack } from '../lib/storage-stack';
import { assertOwnStackName, stackName, tagApp } from '../lib/naming';

const app = new cdk.App();
tagApp(app);

// No account IDs in source: the account comes from whichever credentials deploy (CDK_DEFAULT_ACCOUNT).
// Region defaults to eu-west-1, as in tasklister.
export const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'eu-west-1' };

// Validates the domain settings now, so a bad value fails early. Used by the stacks added in later changes.
export const domain = readDomainConfig({ env: process.env, context: (k) => app.node.tryGetContext(k) });

// Stacks are added one concern at a time (auth, storage, pipeline, MCP). Every stack name comes from
// stackName() in lib/naming.ts so it always starts with "PodcastSummarizer".
const authName = stackName('Auth');
assertOwnStackName(authName);
new PodcastSummarizerAuthStack(app, authName, { env, mcpDomain: domain?.mcpDomain });

const storageName = stackName('Storage');
assertOwnStackName(storageName);
new PodcastSummarizerStorageStack(app, storageName, { env });
