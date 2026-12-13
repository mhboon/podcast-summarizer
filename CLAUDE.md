# Working conventions for this repo

Same conventions as the sibling `tasklister` repo, except where noted.

## Stack
- TypeScript on Node 22, one npm package (an `infra/` CDK workspace is added with the AWS design).
- Core pipeline in `src/` is transport-independent: CLI, MCP server and (later) Lambdas call `pipeline.ts`.
- Transcription is Python (`worker/`, faster-whisper) because there is no Node equivalent; it is called as a subprocess and later runs as a container.
- Secrets (ANTHROPIC_API_KEY, Spotify client credentials) come from the environment, never from the repo.
- No account IDs, ARNs or hosted-zone IDs in committed code.

## AWS architecture rules (see ARCHITECTURE.md)
- Serverless first. Prefer, in order: a hardened managed service, then Lambda, then containers (Fargate), then EC2. Moving down the list needs a written reason.
- Auth is Cognito (admin-created users, no self sign-up).
- Work shared between users is cached by content (audio, transcript, summary); a second request for the same source must not repeat any step whose inputs are unchanged.

## Checks
`npm test`, `npm run lint`, `npm run build` (typecheck). CI runs all three on PRs.

## Git workflow
- Never push directly to `main`; branch + PR, one concern each. Do not push without being asked.
- Branch `<type>/<kebab-description>`, Conventional Commits (feat, fix, perf, refactor, docs, chore, test).
- Spotify audio is DRM-protected: never scrape or circumvent it.
