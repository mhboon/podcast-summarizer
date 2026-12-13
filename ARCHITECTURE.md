# Architecture (AWS design, nothing deployed)

Status: design only. Nothing here has been deployed, and no AWS resources were created while writing it.
Items marked **[verify]** rest on documentation I could not confirm, or on a number I could not check.

## Requirements this design answers

1. A closed group of authorized users submit a podcast with an optional prompt, read the English summary and transcript, ask follow-up questions, and request key points with a Q&A section.
2. **Shared cache.** If several users ask for the same source, download and transcription happen once. Summaries are reused when the transcript and the request are identical.
3. **Serverless, managed services first.** Preference order: hardened managed service, then Lambda, then containers (Fargate), then EC2.
4. **Auth is Cognito.**
5. Handle a ~2 h, ~170 MB MP3. The audio is never sent through the MCP request.

## Component choices, by preference order

| Concern | Choice | Rung | Why not a lower rung |
|---|---|---|---|
| Auth | Cognito user pool, admin-created users | managed | |
| API front | API Gateway HTTP API with a JWT authorizer on the pool | managed | Token validation is done by the service, not by our code. |
| Orchestration | Step Functions (Standard) | managed | Retries, timeouts and long waits without code. |
| Transcription (default) | **Amazon Transcribe** batch, `nl-NL` | managed | See the engine decision below. |
| Download, resolve, correct, summarize, verify, MCP handler | Lambda (Node 22, TypeScript) | Lambda | Every step fits in 15 min (the download streams to S3). |
| LLM | Bedrock behind the existing `Llm` interface | managed | No API key to hold. Model ID in config. **[verify]** the chosen Claude model is enabled in the target region. |
| Transcription (alternative) | faster-whisper in a Lambda container image, fanned out per chunk | Lambda | Fargate only if Lambda proves too slow. |
| Storage | S3 (audio, transcripts, summaries), DynamoDB on-demand (jobs, cache index) | managed | |
| Secrets | Secrets Manager (Spotify client credentials, Podcast Index key) | managed | Not needed for Anthropic when using Bedrock. |
| Events | EventBridge (Transcribe job state change) | managed | Avoids polling loops. |

Nothing in this design needs Fargate or EC2.

## Engine decision: Transcribe by default, a spike before building

Reasons for Amazon Transcribe as the default:
- It is the top rung: no code or capacity to run.
- It offers speaker diarization. This addresses the trial's weakest result, where the summary credited hosts' statements to Merks because the whisper transcript had no speaker labels. Transcribe labels up to 30 speakers (`spk_0`…). Batch jobs accept files up to 8 h or 2 GB, so the 170 MB episode is fine.
- Dutch (`nl-NL`) is supported for batch. Custom vocabulary is supported, with a 51,200-byte size limit, and the club glossary is far below that.

Open points, which is why this is a spike and not a decision:
- **[verify]** that diarization works for `nl-NL`. The language table does not say, and the diarization page lists no per-language limits.
- **[verify]** Dutch accuracy on names and football vocabulary. The `small` whisper model needed 11 glossary corrections and 57 passages were flagged unclear.
- **[verify]** price. The pricing API was not reachable from this session (no credentials). Earlier estimates from memory (~$0.024 per audio minute) are not confirmed. Check the Transcribe pricing page before relying on any figure.
- Custom language models are not available for Dutch, so only vocabulary and the post-hoc glossary correction apply.

**Spike (needs your approval, small, one episode):** run the ZAP episode through Transcribe with diarization and a custom vocabulary built from `trial/glossary.json`. Compare it with `runs/2026-12-12-zap/` on the same checks: names, Merks Q&A attribution, unclear passages. If it is not better, switch the default to the Lambda-container faster-whisper engine. The `TranscriptionEngine` interface already allows this.

### faster-whisper on Lambda (the alternative)
The local worker already splits the audio at silences into ~10 min chunks that are independent. A Step Functions Map state can run one Lambda per chunk (container image, up to 10 GB memory, up to 10,240 MB `/tmp`). At the laptop's 0.26× realtime a chunk takes ~2.6 min, so Lambda has headroom in principle, but Lambda's CPU allocation differs from the trial machine. **[verify]** by measuring. Cost: no per-minute fee, only Lambda time and the image storage. It would still have no diarization.

## Pipeline

```
MCP tool call
  → HTTP API (JWT authorizer) → mcp Lambda
      summarize_podcast: validate, create job item, start/attach to the workflow, return job_id
  → Step Functions workflow
      1 Resolve     (Lambda)  RSS/MP3 → audio URL + episode metadata
      2 Fetch       (Lambda)  audio cache lookup, else stream URL → S3
      3 Transcribe  (managed) cache lookup, else Transcribe job; waitForTaskToken, resumed by an EventBridge rule
      4 Ingest      (Lambda)  Transcribe JSON → our Segment[] (+ speaker labels), raw + corrected
      5 Summarize   (Map of Lambdas)  map over windows, then reduce
      6 Verify      (Lambda)  timestamp, quote and claim checks
      7 Finish      (Lambda)  write result, update the job
```

`pipeline.ts` is currently one function. For AWS it is split into these steps as plain functions that take and return small JSON documents (S3 keys, not payloads), so the CLI, local MCP server and the Lambdas share the same code. This is the main code change.

## Shared cache

Everything is addressed by content, so the same work is never repeated and different users naturally share it. Each layer is keyed by the inputs that change its output.

| Layer | Key | Stored in | Reuse rule |
|---|---|---|---|
| Source resolution | normalized source URL + episode selector | DynamoDB, short TTL (~1 h) | Feeds change, so the result is not kept long. |
| Audio | normalized audio URL → `{etag, length, sha256, s3 key}` | S3 `audio/<sha256>`, index in DynamoDB | Before reuse, a HEAD request must show the same `ETag`/`Content-Length`. A mismatch means re-download. The sha256 is computed while streaming, so no second read. |
| Transcript | `sha256 + engine + language + vocabulary hash` | S3 `transcripts/<key>.json` | Reused by anyone with the same audio and settings. Changing the glossary changes the hash and re-transcribes only if it feeds the engine. |
| Corrected transcript | transcript key + glossary hash | S3 | Cheap and derived, so it can also be recomputed. |
| Window notes (map step) | transcript key + window + model + map-prompt version | S3 | Reused across different prompts, which is the big LLM saving. **[verify]** `summarize.ts` map notes must be independent of the user's prompt. If they are not, make them so. |
| Summary | transcript key + hash(prompt, options, model, prompt version) | S3, index in DynamoDB | Identical requests return the stored result immediately. |

**Single flight.** Two users submitting the same new source at the same moment must not start two transcriptions. Each layer has a DynamoDB item with a conditional write (`attribute_not_exists`) that claims the work, with a lease expiry so a crashed run does not block forever. The second request attaches its job to the existing execution and both jobs complete together.

**Jobs vs artifacts.** A job is per user (`sub` from the token) and points at artifact keys. Artifacts are shared. A user can only fetch a job they created, but a cache hit tells that user the episode was already processed. In a closed group this is acceptable, and it should be said to members.

**Retention.**
- Audio: S3 lifecycle expiry (default proposal: 30 days). After that only the transcript is needed, and a later request that hits the transcript cache never touches the audio again.
- Transcripts and summaries: kept, with versioning off.
- A `refresh` option on `summarize_podcast` (bypass the cache for that request) would be a schema addition. I suggest including it so users can recover from a bad transcript. **[decision]**

## Auth

- Cognito user pool, self sign-up off, users created by an admin, MFA required. The app client uses the authorization-code flow with PKCE.
- The HTTP API validates the access token with a JWT authorizer, so there is no custom token code. This replaces tasklister's hand-built OAuth front.
- The MCP server also serves its OAuth discovery metadata (`/.well-known/oauth-protected-resource`) unauthenticated, from the same Lambda.
- **Risk [verify]:** MCP clients may expect Dynamic Client Registration, and my understanding is that Cognito does not offer it. The workaround is a pre-registered app client whose ID the user enters in the client's connector or CLI settings. Whether the clients you use (Claude, Claude Code) accept that must be confirmed before this is built. If one does not, a small registration shim is the fallback. That is the same cost tasklister already paid.
- Per-user limits (daily jobs, maximum episode length) live in DynamoDB and are checked in the MCP Lambda, since a closed group still has runaway-cost risk.

## Security notes specific to this service

- **SSRF.** The fetch Lambda downloads arbitrary URLs. It must allow only `http`/`https`, resolve the host and reject loopback, private and link-local addresses (including after each redirect), cap the size, and keep the "report the failing host, no alternative routes" behavior. The local `download.ts` does not do the address checks yet.
- **Prompt injection.** Transcripts are untrusted text, but the summarizer has no tools, so the worst case is a distorted summary. Keep it that way: no tool use in the `Llm` calls.
- **Spotify.** Phase 2 uses only metadata and the public feed. No audio from Spotify, ever.
- S3 buckets: public access blocked, TLS only, encryption at rest. DynamoDB: point-in-time recovery. IAM roles per Lambda, scoped to its own prefixes.
- No account IDs, ARNs or zone IDs in the repo: names come from CDK context and environment.

## Infrastructure as code

CDK v2 in `infra/`, as in tasklister: `lib/*-stack.ts`, `bin/*.ts`, `NodejsFunction` Lambdas, stack names prefixed `podcast-summarizer-`, region `eu-west-1`. Planned stacks:
- `auth` (Cognito)
- `storage` (S3 buckets, DynamoDB table, lifecycle rules)
- `pipeline` (Lambdas, state machine, EventBridge rule)
- `api` (HTTP API, authorizer, MCP Lambda)

Deployment would follow tasklister's GitHub OIDC workflow. Nothing is deployed without your explicit request.

## Code changes this design requires

1. Split `runPipeline` into the step functions above (no behavior change; local tests keep passing).
2. A storage abstraction for artifacts and the cache index, with a local-file implementation (today's `cache/`) and an S3/DynamoDB one.
3. `BedrockLlm` next to `anthropicLlm` and `claudeCliLlm`.
4. `TranscribeEngine` (start job, ingest result with speakers) next to `FasterWhisperEngine`.
5. Speaker labels in `Segment` and in the transcript text, and a summarizer rule: attribute an answer to a named person only when the speaker label supports it.
6. SSRF checks in `download.ts`.
7. MCP tools: `summarize_podcast`, `get_summary`, `get_transcript`, `ask_podcast`. The local stdio server and the Lambda handler share the tool definitions.

## Decisions I need from you

1. May I run the Transcribe spike on the ZAP episode (a few minutes of Transcribe time on your AWS account, nothing deployed)? If not, I'll build the Lambda-container whisper engine first.
2. Which MCP clients must work: Claude (web/desktop connectors), Claude Code, both? This decides how the Cognito and DCR risk is handled.
3. Audio retention: 30 days, or something else?
4. Include a `refresh` option on `summarize_podcast`?
