# Working conventions for this repo

Same conventions as the sibling `tasklister` repo, except where noted.

## Stack
- TypeScript on Node 22, one root package plus the `infra/` CDK workspace (AWS CDK v2, TypeScript; no hand-written CloudFormation, SAM or Terraform).
- Core pipeline in `src/` is transport-independent: CLI, MCP server and (later) Lambdas call `pipeline.ts`.
- Transcription is Python (`worker/`, faster-whisper) because there is no Node equivalent; it is called as a subprocess and later runs as a container.
- Secrets (ANTHROPIC_API_KEY, Spotify client credentials) come from the environment, never from the repo.
- No account IDs, ARNs or hosted-zone IDs in committed code. The account comes from deploy credentials; the zone ID/name and MCP domain come from `HOSTED_ZONE_ID`, `HOSTED_ZONE_NAME` and `MCP_DOMAIN` (GitHub Actions variables in CI).
- **Every CloudFormation stack name here must start with `PodcastSummarizer`** (use `stackName()` in `infra/lib/naming.ts`). The AWS account also holds `Popla*`, `Tasklister*` and `GithubOidcStack`; deploying a stack with an existing name would update someone else's stack. Check the name against the account before any `cdk deploy`.

## AWS architecture rules (see ARCHITECTURE.md)
- Serverless first. Prefer, in order: a hardened managed service, then Lambda, then containers (Fargate), then EC2. Moving down the list needs a written reason.
- Auth is Cognito (admin-created users, no self sign-up).
- Work shared between users is cached by content (audio, transcript, generated audio); a second request for the same source must not repeat any step whose inputs are unchanged.

## Checks
`npm test`, `npm run lint`, `npm run build` (typecheck) at the root and in `infra/`. CI runs all of them on PRs.

## Git workflow
- Never push directly to `main`; branch + PR, one concern each. Do not push without being asked.
- Branch `<type>/<kebab-description>`, Conventional Commits (feat, fix, perf, refactor, docs, chore, test).
- Spotify audio is DRM-protected: never scrape or circumvent it.
