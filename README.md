# podcast-summarizer

MCP server (closed group, no UI) that summarizes podcast episodes into English. See `CLAUDE.md` for conventions.

```bash
nvm use && npm install
npm test && npm run lint && npm run build
```

See `ARCHITECTURE.md` for the design and `CLAUDE.md` for working conventions.

## Deploying (one-time setup, then on every merge)

Every merge to `main` deploys, after the checks pass (documentation and skill changes are skipped; the workflow can
also be started by hand from `main`, Actions tab, Run workflow). It needs this setup once:

1. **Check the stack names against the account**: every stack here starts with `PodcastSummarizer`;
   the account also holds `Popla*`, `Tasklister*`, `GithubOidcStack` and `CDKToolkit`.
2. **Create the deploy role** (run locally with admin credentials, never from CI). The account's GitHub OIDC
   provider is reused; the role trusts only this repo's `main` and may only assume the CDK bootstrap roles in eu-west-1:
   ```
   cd infra
   npx cdk deploy PodcastSummarizerGithubOidcStack -c githubRepo=<owner>/podcast-summarizer \
     -c githubOwnerId=<numeric owner id> -c githubRepoId=<numeric repo id>
   ```
3. **In GitHub** (Settings, Secrets and variables, Actions): secret `AWS_DEPLOY_ROLE_ARN` = the `DeployRoleArn`
   output; variables `HOSTED_ZONE_ID`, `HOSTED_ZONE_NAME` and `MCP_DOMAIN` (for example `podcast.<your zone>`).
4. After the first deploy: create the Cognito users (admin-created, group `Members`) and activate the
   `app` cost allocation tag in Billing so the real bill can be compared with the per-run cost records.

The role can assume the CDK bootstrap roles, which are shared with the other apps in the account, so it can in
principle deploy any stack. Its protection is the trust condition (this repo, `main` only), the checks that run before it,
and that the workflow names only `PodcastSummarizerMcpStack` and its dependencies.
