import { Stack, StackProps, CfnOutput, Aws, DefaultStackSynthesizer } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

export interface GithubOidcStackProps extends StackProps {
  /** "owner/repo" */
  githubRepo: string;
  githubOwnerId?: string;
  githubRepoId?: string;
}

const GITHUB_REPO_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;
const GITHUB_ID_REGEX = /^[0-9]+$/;

/** The token subjects that may assume the deploy role: this repo's main branch, and nothing else. */
export function deploySubjects(githubRepo: string, githubOwnerId?: string, githubRepoId?: string): string[] {
  if (!GITHUB_REPO_REGEX.test(githubRepo)) throw new Error(`githubRepo must be "<owner>/<repo>", got "${githubRepo}"`);
  if ((githubOwnerId === undefined) !== (githubRepoId === undefined)) throw new Error('githubOwnerId and githubRepoId must be given together');
  for (const v of [githubOwnerId, githubRepoId]) {
    if (v !== undefined && !GITHUB_ID_REGEX.test(v)) throw new Error(`GitHub IDs must be numeric, got "${v}"`);
  }
  const [owner, repo] = githubRepo.split('/');
  const ref = 'ref:refs/heads/main';
  const subjects = [`repo:${owner}/${repo}:${ref}`];
  if (githubOwnerId !== undefined && githubRepoId !== undefined) subjects.push(`repo:${owner}@${githubOwnerId}/${repo}@${githubRepoId}:${ref}`);
  return subjects;
}

/**
 * One-time bootstrap (run locally, never from CI): a deploy role that GitHub Actions can assume via
 * OIDC, so no AWS keys are stored in GitHub. Not part of the normal app: it exists only when the
 * context value `githubRepo` is given.
 *
 *   npx cdk deploy PodcastSummarizerGithubOidcStack -c githubRepo=<owner>/podcast-summarizer \
 *     -c githubOwnerId=<id> -c githubRepoId=<id>
 *
 * An AWS account holds one OIDC provider per issuer, and this account already has GitHub's, so it is
 * referenced here, not created. Trust is an exact match on the token subject (main branch of this repo
 * only). The role may only assume the CDK bootstrap roles in eu-west-1; the broad permissions stay with
 * CloudFormation's own execution role.
 */
export class PodcastSummarizerGithubOidcStack extends Stack {
  constructor(scope: Construct, id: string, props: GithubOidcStackProps) {
    super(scope, id, props);
    const subjects = deploySubjects(props.githubRepo, props.githubOwnerId, props.githubRepoId);

    const providerArn = `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com`;
    const deployRole = new iam.Role(this, 'GithubDeployRole', {
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com', 'token.actions.githubusercontent.com:sub': subjects },
      }),
      description: 'Assumed by GitHub Actions to deploy the PodcastSummarizer CDK stacks',
    });

    const q = DefaultStackSynthesizer.DEFAULT_QUALIFIER;
    const bootstrapRole = (name: string) => `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/cdk-${q}-${name}-${Aws.ACCOUNT_ID}-eu-west-1`;
    deployRole.addToPolicy(
      new iam.PolicyStatement({ sid: 'AssumeCdkBootstrapRoles', actions: ['sts:AssumeRole'], resources: [bootstrapRole('deploy-role'), bootstrapRole('file-publishing-role')] })
    );
    new CfnOutput(this, 'DeployRoleArn', { value: deployRole.roleArn });
  }
}
