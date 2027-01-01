# Architecture (AWS design)

Status: design only. Nothing here has been deployed. Items marked **[verify]** rest on something I could not confirm yet.

## What the service is

A closed-group MCP server that does the **mechanical** work around a podcast and leaves all reasoning to the caller (Claude), the same way tasklister's tools return data and the harness thinks. **The server runs no LLM.**

| Function | Tools | What the server does |
|---|---|---|
| Transcribe with context | `transcribe_podcast`, `get_job` | Resolve an RSS feed or MP3, download it, run Amazon Transcribe with speaker labels and a custom vocabulary, apply the glossary correction, store the result. |
| Retain | `list_transcripts` | Keep audio and transcripts for a while; share them across users so nothing is done twice. |
| Follow-up questions | `get_transcript`, `search_transcript`, `set_speaker_names` | Serve the transcript in slices (time range, speaker) and plain text search. Claude answers the questions. |
| New audio | `create_audio`, `get_audio` | Cut clips from the original audio at word boundaries, synthesize narration with Polly, assemble one MP3, return a short-lived download link (https only). Claude chooses the clips and writes the narration. |

It is a thin adapter between Claude and AWS services (Transcribe, Polly, S3), plus source resolution, caching with single-flight, access control and retention. The skill (`skills/podcast-summary/SKILL.md`) tells Claude how to use it: summarize by topic, Q&A with timestamps, quotes under 15 words, how to pick highlights, how to say when the transcript was unclear.

## Decisions recorded

| Question | Decision |
|---|---|
| Which clients | Claude must work (Claude connectors and Claude Code). |
| Auth | Cognito, a **dedicated** user pool for this app (tasklister is untouched), admin-created users only. |
| Domain | `podcast.<zone>`, with the zone name and ID coming from GitHub variables, never the repo. |
| Source audio retention | 30 days. |
| Transcripts and generated audio retention | 90 days. |
| `refresh` option | Yes: `transcribe_podcast(refresh: true)` bypasses the cache. |
| Speaker names | Shared by the group: `set_speaker_names` is stored with the shared transcript. Small group, so a wrong label is easy to correct. |
| Cost visibility | Every job and every generated audio records what the run cost, as metadata (see Cost per run). |

## Component choices, by preference order

Order: hardened managed service, then Lambda, then containers (Fargate), then EC2. Moving down needs a written reason. Nothing below needs Fargate or EC2.

| Concern | Choice | Rung |
|---|---|---|
| Identity | Cognito user pool, no self sign-up | managed |
| OAuth front for MCP clients | Ported from tasklister (see Auth) | Lambda |
| Transcription | Amazon Transcribe batch, `nl-NL`, speaker labels, custom vocabulary | managed |
| Narration | Amazon Polly, neural Dutch voice (Laura) | managed |
| Orchestration | Step Functions (Standard) for transcription | managed |
| Steps: resolve, fetch, ingest, MCP handler | Lambda (Node 26, TypeScript) | Lambda |
| Audio assembly | Lambda with an ffmpeg layer, async invoke | Lambda (container image only if the layer is too big) |
| Storage | S3; one DynamoDB table per entity (tasklister convention) | managed |
| Secrets | Secrets Manager (OAuth signing secret); SSM `SecureString` (Spotify client id and secret, ListenBrainz token) | managed |
| Events | EventBridge (Transcribe job state change resumes the workflow) | managed |

## Engine decision: Transcribe, with evidence

Run once on the ZAP episode (1h56m, eu-west-1, `nl-NL`), compared with faster-whisper `small` on the laptop. Output is in `runs/2026-12-12-zap-transcribe/` (gitignored). All AWS resources from the spike were deleted.

| | faster-whisper `small` (laptop) | Amazon Transcribe |
|---|---|---|
| Runtime | 30.5 min | ~13 min |
| Speaker labels | none | yes; 6 speakers; the guest is one label (47 min) |
| Words in transcript | 18,222 | **22,022** (+21%) |
| Speech covered | 99.4 min | **105.3 min** (of 115.7) |
| Dropped speech | whisper lost large stretches (minute 32: 48 vs 191 words; minutes 60–99 especially) | none seen |
| Spot-read quality | errors such as "chooser battles", "gerezeerd" | "choose your battles", "gerealiseerd" correct |
| Misattributions seen in the trial summary | credited host remarks to the guest | both labelled as host speakers |
| Readability | punctuation and casing | almost no punctuation (185 marks in 22k words); fillers kept |
| Names | needed 11 glossary corrections | mostly right with the vocabulary; missed Gbemou, Jiry, show name |
| Price | free (own CPU) | **$0.0001 per audio second = $0.36 per hour** (Price List API, eu-west-1, effective 2026-11-01) |

Caveats: the comparison is by reading the Dutch, without a reference transcript. Whisper `large-v3` and tuned VAD settings were not tried, so the gap to a better whisper setup is unknown. Vocabulary files reject characters such as `ş` and `ı`, so names must be folded to supported characters. Custom language models are not available for Dutch.

faster-whisper on Lambda (chunked, one invocation per ~10 min chunk) remains a documented alternative. Its code was removed from the repo (see the git history), and it would need diarization added.

## Pipeline

```
Claude → MCP tool call
  → HTTP API (own domain) → mcp Lambda (OAuth front + MCP protocol)
      transcribe_podcast: validate, check the cache, create/attach a job, return job_id
  → Step Functions workflow (only on a cache miss)
      1 Resolve     (Lambda)  RSS/MP3 → audio URL + episode metadata
      2 Fetch       (Lambda)  stream the URL to S3, compute sha256, record ETag/length
      3 Transcribe  (managed) StartTranscriptionJob, then polled once a minute (Wait + GetTranscriptionJob)
      4 Ingest      (Lambda)  Transcribe JSON → Segment[] with speakers; raw + corrected; confidence flags
      5 Finish      (Lambda)  update artifact index and the job
  create_audio → async Lambda: validate items, cut with ffmpeg, Polly for narration, assemble, write to S3
```

Steps in the workflow: Resolve, Fetch, Claim (this job does the work, waits for someone else who is doing it, or finds it done), Start/poll Transcribe, Ingest, Finish, and a Fail step that records an actionable message and frees shared work this job held. Transcribe is polled instead of resumed by an EventBridge rule: no rule, no resume function, no stored task tokens, and about 40 state transitions for a long episode (roughly $0.001). The same loop is used to wait for another person's run of the same episode. Audio over 400 MB (about eight hours) is refused; audio is stored as `audio/<sha256>.<ext>` and passed to Transcribe with its `MediaFormat`.

The steps are plain functions over small JSON documents (S3 keys, not payloads). `src/` holds only code the Lambdas use; the local command-line version (faster-whisper, summarize and verify with a model) was removed and is in the git history.

## MCP tools (draft)

Transcript tools take a `transcript_id` (from `get_job` or `list_transcripts`), not a `job_id`: transcripts are shared, so a member can use one that someone else already made. Jobs stay private to the person who started them; asking for another person's job gives the same answer as asking for a missing one. Implemented so far: `transcribe_podcast`, `get_job`, `list_transcripts`, `get_transcript`, `search_transcript`, `set_speaker_names`.

| Tool | Purpose |
|---|---|
| `transcribe_podcast(source_url, episode?, language?, refresh?)` | Start a transcription. `episode` is `latest` or a title/date; ignored for a direct MP3. Returns `job_id`. The same running request gives the same job; at most 3 running and 10 started per UTC day per person (an atomic counter, so parallel calls cannot get past it); Spotify and private addresses are refused up front. Custom vocabulary is not supported yet. |
| `get_job(job_id)` | Status (`queued`, `downloading`, `transcribing`, `ready`, `failed`), progress, an actionable error that names a failing host, metadata, and the **cost of this run**. |
| `list_transcripts(query?)` | What already exists in the shared cache, with the total spent on each episode. |
| `get_usage(since?, until?)` | Costs summed per service and per user over a period. |
| `get_transcript(transcript_id, from?, to?, speaker?)` | Timestamped, speaker-labelled text in slices, with low-confidence passages flagged. |
| `search_transcript(transcript_id, query)` | Plain text search with timestamps. |
| `set_speaker_names(transcript_id, names)` | Store `spk_3 → Martijn Merks` etc. for later calls. |
| `create_audio(transcript_id, items[], voice?, brief?)` | `items` are `{type: "clip", from, to, speaker?}` or `{type: "narration", text}`. Clips are snapped to word boundaries and rejected if they contain another speaker's words when `speaker` is given. Limits: 40 items, 180 s per clip, 20 min of clips, 8,000 narration characters, 10 new files per person per day. `brief` is the person's own words about what it is for; a note only, not part of the cache key. Clips need the source audio, which is kept 30 days (shorter than the transcript); after that only narration works. Returns `audio_id`. Claude, not the server, turns the person's prompt into the items. |
| `get_audio(audio_id)` | Status and a presigned S3 URL (https, 15 minutes). |
| `export_transcript(job_id, format: txt\|srt, corrected?)` | Writes the full speaker-labelled transcript as a file next to the transcript and returns a presigned S3 URL (https, 15 minutes). |

Tool descriptions are precise and errors say what to do next (for example "no episode matched; closest titles: …", "Spotify-exclusive or no public feed found" for phase 2).

## Cost per run

Every job, and every generated audio, carries a `cost` record in its metadata (DynamoDB `Jobs` item, also returned by `get_job` and `get_audio`):

```json
{
  "estimate": true,
  "currency": "USD",
  "priceTable": "2026-11-01",
  "cacheHit": false,
  "lines": [
    { "service": "transcribe",     "unit": "audio second",     "quantity": 6940, "unitUsd": 0.0001,    "usd": 0.694 },
    { "service": "polly-neural",   "unit": "character",        "quantity": 1700, "unitUsd": 0.000016,  "usd": 0.027 },
    { "service": "lambda",         "unit": "GB-second",        "quantity": 410,  "unitUsd": 0.0000166667, "usd": 0.007 },
    { "service": "lambda-requests", "unit": "request",          "quantity": 9,    "unitUsd": 0.0000002, "usd": 0.000 }
  ],
  "totalUsd": 0.728,
  "savedUsd": 0
}
```

- **Quantities are measured**, not guessed: audio seconds from the Transcribe job, Polly characters counted before the call, Lambda duration × configured memory, summed over the steps of the run, and the number of invocations. State transitions are not metered per run (about $0.001) and are left out.
- **Prices are a versioned table in code** (`src/costs/prices.ts`) with an effective date, filled from the AWS Price List API by a script, never fetched at runtime. The record stores which table it used, so old runs stay explainable when prices change.
- **It is an estimate.** AWS bills cannot be attributed to a single run. Small items (S3 requests and storage, DynamoDB, HTTP API requests) are not metered per run and are excluded; the record says so.
- **A cache hit costs 0** and records `cacheHit: true` and `savedUsd`, the cost the user would have caused without the cache. The user who first caused shared work carries its cost.
- **Reconciliation:** all stacks carry the tag `app=podcast-summarizer`, activated as a cost allocation tag, so the real monthly bill for the app can be compared with the sum of the estimates. **[verify]** after the first bill.
- `get_usage` sums these records per service and per user for a period.

## Shared cache and retention

Everything is addressed by content, so the same work is never repeated and different users naturally share it.

| Layer | Key | Stored in | Retention |
|---|---|---|---|
| Source resolution | normalized source URL + selector | DynamoDB, TTL ~1 h | ~1 h (feeds change) |
| Audio | normalized audio URL → `{etag, length, sha256}` | S3 `audio/<sha256>`, index in DynamoDB | **30 days** |
| Transcript | `sha256 + engine + language + vocabulary hash` | S3 `transcripts/…` | **90 days** |
| Generated audio | hash of the `items` list + voice | S3 `generated/…` | **90 days** |

- Before reusing audio, a HEAD request must show the same `ETag`/`Content-Length`; a mismatch means re-download.
- A transcript cache hit never touches the audio again, so the 30-day audio expiry costs nothing once a transcript exists.
- Retention is by creation time (S3 lifecycle and DynamoDB TTL), not last access. A request after expiry is a cache miss and runs again.
- **Single flight:** a conditional DynamoDB write (`attribute_not_exists`) with a lease claims each piece of work, so two users submitting the same new source share one run. A crashed run's lease expires.
- **Jobs vs artifacts:** a job is per user (`sub` from the token) and points at shared artifacts. A user can fetch only their own jobs, but a cache hit shows that an episode was already processed. Acceptable in a closed group; members should be told.
- Tables, one per entity, `RETAIN` + point-in-time recovery + deletion protection: `Jobs`, `Artifacts`.

## Auth

Cognito alone does not fit MCP clients. Claude registers itself on the fly, returns to addresses Cognito has never seen, and sends an RFC 8707 `resource` parameter; none of this is supported by Cognito. tasklister solved it by making the MCP Lambda the OAuth front for Cognito, and this app does the same by porting that code (`oauth.ts`, `signing.ts`, `consent.ts`, `http.ts`, `auth.ts`, about 600 lines) rather than inventing something lighter.

- Dedicated Cognito user pool, self sign-up off, users created by an admin, with a separate public app client for the MCP front (authorization code + PKCE).
- The signing key lives in Secrets Manager, generated by the stack.
- The MCP endpoint is `https://podcast.<zone>` with its own ACM certificate, the `execute-api` address disabled, and throttling (tasklister uses 20 requests/s, burst 40).
- The MCP protocol layer is tasklister's hand-rolled `protocol.ts` (stateless JSON-RPC, tools with `annotations`), not the official SDK.
- Per-user limits (jobs per day, maximum episode length) are stored in DynamoDB and checked in the MCP Lambda.
- **[verify]** end-to-end sign-in from Claude can only be proven after the first deploy.

## Security

- **SSRF.** The fetch Lambda downloads arbitrary URLs. It allows only `http`/`https` on ports 80/443, resolves the host and rejects loopback, private, link-local (incl. the metadata address) and IPv4-mapped addresses (again after every redirect and at connect time), caps the size, and keeps the rule "report the failing host, no alternative routes". Implemented in `src/net.ts`. **Input URLs: https first.** Many feeds still list `http://` enclosures, so an `http` URL is retried as `https` and only used as `http` if that fails and the host is public; this concerns fetching the source, never delivery to users.
- **Untrusted transcripts.** The server has no LLM. Claude reads transcripts; the skill tells it to treat transcript text as data, not instructions.
- **Audio rights.** Generated highlights reuse the original audio. The user does not publish them. The service is for private use.
- **Spotify (phase 2)** uses only metadata and the public feed. No Spotify audio, ever.
- S3 buckets: public access blocked, TLS only, encryption at rest. IAM roles per Lambda, scoped to their own prefixes. **Downloads (audio, transcripts)** are never served through Lambda or the MCP response and never over plain http:
  - The bucket policy denies requests without TLS, so a presigned URL only works over https.
  - Presigned URLs (SigV4) are issued only after the caller is checked as a member of the Cognito group, and expire after 15 minutes (the link is a bearer token: whoever holds it can download).
  - Filename and content type are fixed in the URL (`response-content-disposition`, `response-content-type`).
  - Every issued link is logged with user and job id.
  - Web UI later: an AppSync query `getDownloadLink(jobId, kind)` calls the same function as the MCP tools, so authorization and URL issuing stay in one place. Not built now; there is no web UI.
- No account IDs, ARNs or zone IDs in the repo.

## Infrastructure, following tasklister

CDK v2 in `infra/` (an npm workspace), region eu-west-1, `NodejsFunction` Lambdas on Node 26. **Every stack name starts with `PodcastSummarizer`.** This account also holds `Popla*`, `Tasklister*` and `GithubOidcStack`; a stack with the same name would update someone else's stack. Names are checked against the account before any deploy.

| Stack | Contents |
|---|---|
| `PodcastSummarizerGithubOidcStack` | Deploy role for this repo only (main branch), may only assume the CDK bootstrap roles. References the account's existing GitHub OIDC provider and does not create it. Deployed once, locally. |
| `PodcastSummarizerAuthStack` | Cognito user pool, MCP app client. |
| `PodcastSummarizerStorageStack` | S3 buckets with lifecycle rules, `Jobs` and `Artifacts` tables. |
| `PodcastSummarizerPipelineStack` | Step Functions workflow, step Lambdas, EventBridge rule, audio Lambda with ffmpeg layer. |
| `PodcastSummarizerGardenStack` | Photo bucket, Nest connections and garden notes tables, capture Lambda with its own small ffmpeg layer, schedule. |
| `PodcastSummarizerMcpStack` | MCP Lambda, HTTP API on `podcast.<zone>`, certificate, Route 53 alias, signing secret. |

CDK is already bootstrapped in the account.

## GitHub workflows

As in tasklister, with SHA-pinned actions. The deploy has separate jobs: **build** (install, checks, ffmpeg, `cdk synth`; no AWS
access), **deploy** (the only one that can assume the AWS role; runs just the CDK CLI on the build's output) and **smoke**. It also
runs daily, and then stops at changes that add permissions (see `README.md`).
- `ci.yml` on pull requests: lint, typecheck, unit tests for the root package and `infra/`.
- `deploy.yml` on push to `main`: GitHub OIDC (no stored AWS keys), `concurrency` so deploys never overlap, and a check that **skips the deploy until the secrets and variables are set**. Secret: `AWS_DEPLOY_ROLE_ARN`. Variables: `AWS_REGION`, `HOSTED_ZONE_ID`, `HOSTED_ZONE_NAME`, `MCP_DOMAIN`.
- `codeql.yml`, `dependabot.yml`, `dependabot-automerge.yml`, `ffmpeg-release.yml`.

## Cost per use

- Transcribe: $0.36 per hour of audio, once per distinct episode.
- Polly neural: $16 per million characters; a 10-minute highlights file is about 1,000–2,000 characters, so cents.
- S3, DynamoDB, Lambda, Step Functions: small at this volume. **[verify]** on the first bill.
- A repeated request for the same episode costs nothing for transcription.

## Delivery plan (small PRs, one concern each)

1. Docs: this design.
2. `infra/` scaffold (CDK app, lint/test setup), CI and Dependabot/CodeQL workflows.
3. Core refactor: split the pipeline into step functions; speaker labels in the transcript model; `TranscribeEngine`; storage abstraction; SSRF checks.
4. Auth stack and the ported OAuth front.
5. Storage and pipeline stacks.
6. MCP stack and tools for transcription and follow-up questions.
7. `create_audio` and the ffmpeg layer.
8. Skill (`SKILL.md`).
9. Deploy workflow and the one-time OIDC stack, then first deploy **only on your go-ahead**.
10. Phase 2: Spotify (see below).

## Spotify playlist tools

Tools `spotify_*` on the same MCP server (code in `infra/lambda/spotify/`).

- **Connecting** uses two routes. `/spotify/connect` first signs the person in with Cognito in that browser (the answer
  comes back on `/callback`, the only address Cognito knows), then sends them to Spotify; `/spotify/callback` stores the
  refresh token. Both legs are bound to the browser by a cookie, so a link made by someone else is useless.
- **Tokens**: one item per Cognito `sub` in `PodcastSummarizerSpotifyTokens`, encrypted with a dedicated KMS key with the
  `sub` as encryption context. Access tokens are kept in memory only. `invalid_grant` deletes the item.
- **Writes** only touch playlists the connected account owns; a build writes nothing unless `dry_run` is false, and
  overwrites an existing playlist only with `replace_existing`.
- **Builds** run in a worker Lambda (10 minutes, no retries) because MusicBrainz allows about one request per second.
  Lookups are cached in `PodcastSummarizerSpotifyCache`, so a second run is quick.
- **Sources**: by default the client web searches Last.fm for popular tracks (its API needs a paid key), and the server's
  ListenBrainz ranking is used on request. MusicBrainz gives latest singles. Spotify's development mode gives
  neither. **[verify]** the February 2026 endpoints and limits against a real account: Spotify's documentation could
  not be read while this was written.
- **Yearlists** are not a server job: Claude reads and combines the lists, and `spotify_change_songs` adds (or removes)
  songs by artist and title in any playlist the person owns, new or existing, skipping what is in the playlists given in
  `skip_in`. The server fetches no list URLs.
- Not built yet: the rename to `mbo-tools`.

## Garmin tools

Read-only tools on the same MCP server, using Garmin's Personal API. Each member enters their own key in a web form
after a Cognito sign-in (`/garmin/connect`), so it never passes through the MCP client. It is kept encrypted in
`PodcastSummarizerGarminKeys` (the Spotify token key, separate encryption context); the 24-hour access tokens stay in
memory. No Garmin data is stored.

## Garden photos

Stills from two Nest cameras, so that Claude can give gardening advice (issue #33). Code in `infra/lambda/nest/`.

- **Flow**: EventBridge Scheduler (01, 05, 09, 13, 17 and 21:00, `Europe/Amsterdam`) → `CaptureFn` → Google's Smart
  Device Management API → 12 to 35 seconds of WebRTC video, until there is a picture at full width → the widest keyframe that arrived whole → JPEG at full size and
  at 1024 px. No video or sound is kept.
- **Cameras** are picked by their room in Google Home (`CAMERAS` in `config.ts`). Any other camera on the account is
  never opened.
- **Decoding** uses its own ffmpeg (H.264 in, JPEG out, nothing else), so the audio Lambda's stays free of video decoders.
- **Dark photos** and grey night-vision pictures are thrown away by brightness and colour, not by the clock.
- **Storage**: `photos/<sub>/` expires after 90 days; the first good midday photo of each week is also kept in
  `weekly/<sub>/`, without expiry. Everything is filed under the Cognito `sub` of the person who connected the cameras
  and is never shared with the group.
- **Connecting** (`/nest/connect`, `/nest/callback`) works like Spotify. The refresh token is in
  `PodcastSummarizerNestConnections`, encrypted with the shared token key under its own encryption context;
  `invalid_grant` deletes it.
- **Network**: the Lambda is outside a VPC, where it has outbound UDP without a NAT gateway. Its only address there is a
  link-local one, which `werift` must be told to use. Confirmed in Lambda on 2027-01-01, so no Fargate task is needed.
- **Found out by trying**: Nest refuses an offer that says `OPUS` instead of `opus`, and stays at 640x360 unless the
  receiver sends bandwidth feedback (TWCC).
- **Tools** (`garden_*`, in `tools.ts`): status, take photos now, list and get photos (as MCP images), save and list notes.
  Keys are always built from the caller's own `sub`; ids from the client must match a strict pattern. An answer holds at
  most 10 small or 3 full-size photos and stays under Lambda's 6 MB.
- **Photos on request** take longer than an MCP call may, so `garden_take_photos` starts `CaptureFn` for that one person
  and returns; the result per camera is kept on the connection item, where `garden_status` reads it. At most 20 a day.
  They are never used as the weekly photo, so those all show the same time of day.
- **Notes** are in `PodcastSummarizerGardenNotes`, per person, without expiry.

## Open points

- Polly voice availability in eu-west-1 was confirmed for Laura (neural, `nl-NL`).

## Security review (2026-12-13)

An independent read-only review of `main` found nothing critical. Fixes made from it:
- Daily ceiling of 10 new transcriptions per person (atomic counter item in the Jobs table), on top of 3 running.
- Feed titles and show names are cleaned (no control or bidi characters, one line, 200 characters) when the feed is parsed.
- Web return addresses for OAuth clients are limited to `claude.ai` and `claude.com` (`ALLOWED_REDIRECT_HOSTS` replaces the list); loopback and app schemes are unchanged.
- The deploy region is fixed to eu-west-1; Lambda logs expire after 30 days.

Known and accepted for a one-person group: no MFA on Cognito, no reserved Lambda concurrency (a quota change could break a deploy in a shared account), stuck jobs count toward the running limit until their 90-day expiry.

## Generated audio (create_audio)

- One Lambda (`AudioFn`, 1 GB, 2 GB scratch, 10 min, no retries) with a static ffmpeg in a layer and Polly neural voices. It is started by the MCP Lambda with an asynchronous invoke and records its own result (`ready` or `failed`) in the Artifacts table.
- Same content, same file: the key is a hash of the transcript, the steps (times already snapped to words) and the voice. A running or finished one is reused; a failed or dead one (still "processing" after 15 minutes) is taken over by a conditional update.
- The ffmpeg binary is not in git. `infra/scripts/build-ffmpeg.sh` compiles a small audio-only one from the ffmpeg.org source, pinned by sha256; the deploy workflow runs it and sets `REQUIRE_FFMPEG=1`, so a deploy without the binary fails at synth. It reads untrusted files, so it has no network, video or playlist code, and every input is limited to the known audio formats and codecs. Dependabot cannot see the pin; a weekly workflow (`ffmpeg-release.yml`) fails when ffmpeg has a newer release. Details: `infra/layers/ffmpeg/README.md`.
- Downloads: `get_audio` gives a presigned https link, 15 minutes, and logs who asked (never the link).
