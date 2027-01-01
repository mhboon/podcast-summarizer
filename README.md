# podcast-summarizer

MCP server (closed group, no UI) that summarizes podcast episodes into English. See `CLAUDE.md` for conventions.

```bash
nvm use && npm install
npm test && npm run lint && npm run build
```

See `ARCHITECTURE.md` for the design and `CLAUDE.md` for working conventions.

## Changing the domain

Set the `MCP_DOMAIN` variable to the new name (inside the same zone) and `AUTH_DOMAIN_SEED` to the **old** one, which
keeps Cognito's sign-in address (changing that fails the deploy). Then run the Deploy workflow. Afterwards remove the
connector in Claude and add it again with `https://<new domain>/mcp`, and update the Spotify app's redirect URI.

## Spotify playlist tools

The same MCP server can search Spotify, manage your playlists (add and remove songs by artist and title, for example
from an end-of-year list Claude has read) and build playlists from a list of artists
(latest singles from MusicBrainz). For popular tracks Claude searches Last.fm on the web by default; ask for
ListenBrainz to have the server rank them instead. Setup, once:

1. **Spotify app** ([developer dashboard](https://developer.spotify.com/dashboard)): create an app for the Web API with
   redirect URI `https://<MCP_DOMAIN>/spotify/callback`. Under User Management, add every Spotify account that will
   connect. In development mode the app owner needs Premium and the number of users is small (5 as of 2026).
2. **ListenBrainz token** (free): sign in and copy it from [your settings](https://listenbrainz.org/settings/).
3. **SSM parameters** (type `SecureString`, region eu-west-1; the console keeps them out of your shell history):
   `/podcast-summarizer/spotify/client-id`, `/podcast-summarizer/spotify/client-secret`,
   `/podcast-summarizer/listenbrainz/token`.
4. **Connect** (each member): open `https://<MCP_DOMAIN>/spotify/connect`, sign in, allow. Spotify ends the connection
   after 6 months; the tools then give the link again.

## Garmin tools

The same MCP server can read your own Garmin data (activities, sleep, HRV, stress, Body Battery, heart rate, weight
and more) through Garmin's [Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api).
Read only, and each member sees only their own account. There is nothing for the admin to set up.

1. Create a key on [Garmin Connect](https://connect.garmin.com/app/settings/personalApiToken).
2. Open `https://<MCP_DOMAIN>/garmin/connect`, sign in, and enter the key in the form. Never paste it into a chat:
   entered there, it does not pass through Claude. It is stored encrypted for your account.

`garmin_disconnect` deletes the stored key. Garmin's terms do not allow commercial use of this API.

## Garden photos

Takes a photo with two Nest cameras six times a day and keeps the ones in daylight. Claude can look at them, take new
ones when asked, and keep notes of its advice (tools `garden_*`). Setup, once:

1. **Google Cloud project**: enable the Smart Device Management API. In Google Auth Platform choose *External*, add the
   scope `https://www.googleapis.com/auth/sdm.service`, and **publish the app**: in testing, the connection ends after
   7 days. Create a *Web application* client with redirect URI `https://<MCP_DOMAIN>/nest/callback`.
2. **[Device Access console](https://console.nest.google.com/device-access)** (US$5, once): create a project with that
   client ID. Events (Pub/Sub) stay off.
3. **SSM parameters** (type `SecureString`, region eu-west-1): `/podcast-summarizer/nest/project-id` (the Device Access
   project, a UUID), `/podcast-summarizer/nest/client-id` and `/podcast-summarizer/nest/client-secret`.
4. **Connect**: open `https://<MCP_DOMAIN>/nest/connect`, sign in, and turn on the cameras.

Which rooms, when, and how long photos are kept is set in `infra/lambda/nest/config.ts`.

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
that only the deploy job can use it, which runs no project or dependency code except the CDK CLI, and that the
workflow names only `PodcastSummarizerMcpStack` and its dependencies.

A daily run deploys updates that Dependabot merged. Nobody watches that one, so it uses
`cdk deploy --require-approval broadening`: a stack that would get new IAM permissions or an opened security group is not
changed, and the run fails. Look at what changed (a dependency
update?) **before you merge or start anything else**, because a run you start yourself, by merging or with Run workflow,
deploys without asking. If it is fine, start the Deploy workflow by hand; running the failed run again keeps the check.

What this does and does not stop:

- It catches new statements in roles and policies, managed policies on a role or user, resource policies and security
  group rules, as the CDK CLI shows them.
- It does not catch changed Lambda code, a nested stack (the contents are not looked at), an IAM user or access key
  without a policy, or newer types such as `AWS::IAM::UserPolicy`. So it stops accidents and simple tampering, not an
  attacker who knows it is there.
- Stacks deployed before the refused one stay deployed, and the files of the refused one are already in the CDK bucket.
