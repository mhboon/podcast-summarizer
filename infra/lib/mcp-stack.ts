import * as path from 'node:path';
import { Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import { PHOTO_PREFIX } from '../lambda/nest/config';
import { PREFIX } from '../lambda/shared/retention';
import { PARAMETERS } from '../lambda/spotify/parameters';
import type { PodcastSummarizerAuthStack } from './auth-stack';
import { nestParameterArns, type PodcastSummarizerGardenStack } from './garden-stack';
import type { PodcastSummarizerPipelineStack } from './pipeline-stack';
import type { PodcastSummarizerStorageStack } from './storage-stack';

export interface McpStackProps extends StackProps {
  auth: PodcastSummarizerAuthStack;
  storage: PodcastSummarizerStorageStack;
  pipeline: PodcastSummarizerPipelineStack;
  garden: PodcastSummarizerGardenStack;
  hostedZoneId: string;
  zoneName: string;
  /** e.g. podcast.<zone> */
  mcpDomain: string;
}

/**
 * The MCP server: one stateless Lambda behind an HTTP API on its own domain. It is also the OAuth front for
 * Cognito (see lambda/mcp/oauth.ts). Every /mcp request carries an access token that is checked here, and only
 * members of the Members group get through.
 */
export class PodcastSummarizerMcpStack extends Stack {
  constructor(scope: Construct, id: string, props: McpStackProps) {
    super(scope, id, props);
    const { auth, storage, pipeline, garden, mcpDomain } = props;
    if (!auth.mcpClient || !auth.authBaseUrl) throw new Error('The auth stack has no MCP sign-in: is MCP_DOMAIN set?');

    // Signs client ids, consent requests and sign-in state. Generated here, never in code or in the template.
    // Replacing it signs out nobody; it only makes every registered app register again.
    const signingSecret = new secretsmanager.Secret(this, 'McpSigningSecret', {
      description: "Signs the MCP server's client ids, consent requests and sign-in state",
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });

    const spotifyEnv = {
      JOBS_TABLE: storage.jobsTable.tableName,
      MCP_BASE: `https://${mcpDomain}`,
      SPOTIFY_TOKENS_TABLE: storage.spotifyTokensTable.tableName,
      SPOTIFY_BUILDS_TABLE: storage.spotifyBuildsTable.tableName,
      SPOTIFY_CACHE_TABLE: storage.spotifyCacheTable.tableName,
      SPOTIFY_KEY_ID: storage.spotifyKey.keyArn,
    };

    // Playlist builds are slow (MusicBrainz allows about one request per second), so they run on their own.
    const worker = new NodejsFunction(this, 'SpotifyWorkerFn', {
      entry: path.join(__dirname, '../lambda/spotify/worker.ts'),
      runtime: lambda.Runtime.NODEJS_26_X,
      timeout: Duration.minutes(10),
      memorySize: 256,
      retryAttempts: 0,
      logGroup: new logs.LogGroup(this, 'SpotifyWorkerLogs', { retention: logs.RetentionDays.ONE_MONTH }),
      environment: spotifyEnv,
    });

    const fn = new NodejsFunction(this, 'McpFn', {
      entry: path.join(__dirname, '../lambda/mcp/index.ts'),
      runtime: lambda.Runtime.NODEJS_26_X,
      timeout: Duration.seconds(25),
      memorySize: 512,
      logGroup: new logs.LogGroup(this, 'McpLogs', { retention: logs.RetentionDays.ONE_MONTH }),
      environment: {
        ARTIFACTS_TABLE: storage.artifactsTable.tableName,
        DATA_BUCKET: storage.bucket.bucketName,
        ...spotifyEnv,
        SPOTIFY_WORKER_FUNCTION: worker.functionName,
        GARMIN_KEYS_TABLE: storage.garminKeysTable.tableName,
        NEST_CONNECTIONS_TABLE: garden.connectionsTable.tableName,
        GARDEN_BUCKET: garden.bucket.bucketName,
        GARDEN_NOTES_TABLE: garden.notesTable.tableName,
        GARDEN_CAPTURE_FUNCTION: garden.captureFn.functionName,
        TOKEN_KEY_ID: storage.spotifyKey.keyArn,
        STATE_MACHINE_ARN: pipeline.stateMachine.stateMachineArn,
        AUDIO_FUNCTION: pipeline.audioFn.functionName,
        USER_POOL_ID: auth.userPool.userPoolId,
        MCP_CLIENT_ID: auth.mcpClient.userPoolClientId,
        COGNITO_BASE: auth.authBaseUrl,
        SIGNING_SECRET_ARN: signingSecret.secretArn,
      },
    });
    // Least privilege: jobs are read only; artifacts are read and updated (speaker names); only transcripts can be read from the bucket.
    // Jobs: read, create (transcribe_podcast) and update (to mark a job that could not start). No delete.
    storage.jobsTable.grantReadData(fn);
    storage.jobsTable.grant(fn, 'dynamodb:PutItem', 'dynamodb:UpdateItem');
    // Start the workflow, and nothing else about it.
    pipeline.stateMachine.grantStartExecution(fn);
    // Artifacts: read, and update only (set_speaker_names). No create, no delete.
    storage.artifactsTable.grantReadData(fn);
    storage.artifactsTable.grant(fn, 'dynamodb:UpdateItem');
    storage.bucket.grantRead(fn, `${PREFIX.transcript}*`);
    // Generated audio: link to a finished file (read), and check that an episode's source audio is still stored (clips need it).
    storage.bucket.grantRead(fn, `${PREFIX.generated}*`);
    storage.bucket.grantRead(fn, `${PREFIX.audio}*`);
    pipeline.audioFn.grantInvoke(fn);
    signingSecret.grantRead(fn);
    // To read the account behind a token (the access token has no e-mail address) and see if it is still enabled.
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:AdminGetUser'], resources: [auth.userPool.userPoolArn] }));

    // Spotify, for both functions: tokens (including removing one Spotify has revoked), builds, the lookup cache,
    // the key, and the three parameters holding the app's credentials and the ListenBrainz token.
    const parameterArns = Object.values(PARAMETERS).map((name) => this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: name.slice(1) }));
    for (const f of [fn, worker]) {
      storage.spotifyTokensTable.grant(f, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem');
      storage.spotifyBuildsTable.grant(f, 'dynamodb:GetItem', 'dynamodb:PutItem');
      storage.spotifyCacheTable.grant(f, 'dynamodb:GetItem', 'dynamodb:PutItem');
      storage.spotifyKey.grant(f, 'kms:Encrypt', 'kms:Decrypt');
      f.addToRolePolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: parameterArns }));
    }
    worker.grantInvoke(fn);
    // Garmin: only the MCP function reads keys; it may delete one when the person disconnects.
    storage.garminKeysTable.grant(fn, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem');

    // Garden: store a new connection and see how it is doing, read photos, write and read notes, and start a round of photos.
    garden.connectionsTable.grant(fn, 'dynamodb:GetItem', 'dynamodb:PutItem');
    garden.notesTable.grant(fn, 'dynamodb:PutItem', 'dynamodb:Query');
    for (const prefix of Object.values(PHOTO_PREFIX)) garden.bucket.grantRead(fn, `${prefix}*`);
    garden.captureFn.grantInvoke(fn);
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: nestParameterArns(this) }));

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.hostedZoneId, zoneName: props.zoneName });
    const certificate = new acm.Certificate(this, 'McpCertificate', { domainName: mcpDomain, validation: acm.CertificateValidation.fromDns(zone) });
    const domainName = new apigwv2.DomainName(this, 'McpDomain', { domainName: mcpDomain, certificate });

    const api = new apigwv2.HttpApi(this, 'McpApi', {
      apiName: 'podcast-summarizer-mcp',
      // Only the real domain: no second, unprotected address.
      disableExecuteApiEndpoint: true,
      defaultDomainMapping: { domainName },
    });
    api.addRoutes({ path: '/{proxy+}', methods: [apigwv2.HttpMethod.ANY], integration: new HttpLambdaIntegration('McpIntegration', fn) });
    // The address is open to the internet, so cap how fast it can be called.
    const stage = api.defaultStage?.node.defaultChild as apigwv2.CfnStage;
    stage.defaultRouteSettings = { throttlingRateLimit: 20, throttlingBurstLimit: 40 };

    new route53.ARecord(this, 'McpA', {
      zone,
      recordName: mcpDomain,
      target: route53.RecordTarget.fromAlias(new targets.ApiGatewayv2DomainProperties(domainName.regionalDomainName, domainName.regionalHostedZoneId)),
    });
  }
}
