import type { Construct } from 'constructs';
import { Tags } from 'aws-cdk-lib';

/**
 * Every CloudFormation stack of this app starts with this prefix. The AWS account is shared with other
 * apps (their stacks live in the same account), and deploying a stack with an existing name would
 * *update that other stack*.
 */
export const STACK_PREFIX = 'PodcastSummarizer';

/** The tag on every resource, to be activated as a cost allocation tag so the real bill can be compared with per-run estimates. */
export const APP_TAG = { key: 'app', value: 'podcast-summarizer' } as const;

/** `stackName('Auth')` is `PodcastSummarizerAuthStack`. Throws on anything that would break the prefix rule. */
export function stackName(part: string): string {
  if (!/^[A-Z][A-Za-z0-9]*$/.test(part)) throw new Error(`Stack name part must be PascalCase letters and digits, got "${part}"`);
  return `${STACK_PREFIX}${part}Stack`;
}

/** Stack names that other apps in the same account already use; refuse to ever collide with them. */
const FOREIGN_PREFIXES = ['Popla', 'Tasklister'];
const FOREIGN_NAMES = ['GithubOidcStack', 'CDKToolkit'];

export function assertOwnStackName(name: string): void {
  if (!name.startsWith(STACK_PREFIX)) throw new Error(`Stack "${name}" must start with ${STACK_PREFIX}`);
  if (FOREIGN_NAMES.includes(name) || FOREIGN_PREFIXES.some((p) => name.startsWith(p))) {
    throw new Error(`Stack "${name}" collides with another app's stack`);
  }
}

export function tagApp(scope: Construct): void {
  Tags.of(scope).add(APP_TAG.key, APP_TAG.value);
}
