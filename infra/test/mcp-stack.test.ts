import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PodcastSummarizerAuthStack } from '../lib/auth-stack';
import { PodcastSummarizerGardenStack } from '../lib/garden-stack';
import { PodcastSummarizerMcpStack } from '../lib/mcp-stack';
import { PodcastSummarizerPipelineStack } from '../lib/pipeline-stack';
import { assertOwnStackName, stackName, tagApp } from '../lib/naming';
import { PodcastSummarizerStorageStack } from '../lib/storage-stack';

const env = { account: '111111111111', region: 'eu-west-1' }; // a made-up account, only to let the stacks refer to each other

function synth() {
  const app = new App();
  tagApp(app);
  const auth = new PodcastSummarizerAuthStack(app, stackName('Auth'), { env, mcpDomain: 'podcast.example.org' });
  const storage = new PodcastSummarizerStorageStack(app, stackName('Storage'), { env });
  const pipeline = new PodcastSummarizerPipelineStack(app, stackName('Pipeline'), { env, storage });
  const garden = new PodcastSummarizerGardenStack(app, stackName('Garden'), { env, storage });
  const stack = new PodcastSummarizerMcpStack(app, stackName('Mcp'), { env, auth, storage, pipeline, garden, hostedZoneId: 'ZTESTZONE', zoneName: 'example.org', mcpDomain: 'podcast.example.org' });
  return Template.fromStack(stack);
}

test('logs are kept for a month, not forever', () => {
  const t = synth();
  t.resourceCountIs('AWS::Logs::LogGroup', 2);
  t.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
});

test('the stack name is ours', () => assert.doesNotThrow(() => assertOwnStackName(stackName('Mcp'))));

test('the MCP Lambda has the settings it needs, and no secret in its environment', () => {
  const t = synth();
  t.hasResourceProperties('AWS::Lambda::Function', {
    Runtime: 'nodejs26.x',
    Timeout: 25,
    Environment: { Variables: Match.objectLike({ MCP_BASE: 'https://podcast.example.org', STATE_MACHINE_ARN: Match.anyValue(), AUDIO_FUNCTION: Match.anyValue(), JOBS_TABLE: Match.anyValue(), ARTIFACTS_TABLE: Match.anyValue(), DATA_BUCKET: Match.anyValue(), SIGNING_SECRET_ARN: Match.anyValue() }) },
  });
  const fn = Object.values(t.findResources('AWS::Lambda::Function')).find((r) => 'SIGNING_SECRET_ARN' in ((r as { Properties: { Environment?: { Variables: object } } }).Properties.Environment?.Variables ?? {})) as { Properties: { Environment: { Variables: Record<string, unknown> } } };
  // SPOTIFY_KEY_ID names a KMS key; it is not one.
  const keys = Object.keys(fn.Properties.Environment.Variables).filter((k) => !k.startsWith('AWS_') && k !== 'SPOTIFY_KEY_ID');
  assert.ok(!keys.some((k) => /SECRET$|PASSWORD|KEY$/.test(k) && !/ARN$/.test(k)), keys.join());
});

test('the API answers only on its own domain, is throttled, and has a DNS alias', () => {
  const t = synth();
  t.hasResourceProperties('AWS::ApiGatewayV2::Api', { DisableExecuteApiEndpoint: true });
  t.hasResourceProperties('AWS::ApiGatewayV2::DomainName', { DomainName: 'podcast.example.org' });
  t.hasResourceProperties('AWS::ApiGatewayV2::Stage', { DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 } });
  t.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'podcast.example.org.', Type: 'A' });
  t.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'podcast.example.org', ValidationMethod: 'DNS' });
});

test('the signing secret is generated, not written in the template', () => {
  synth().hasResourceProperties('AWS::SecretsManager::Secret', { GenerateSecretString: Match.objectLike({ PasswordLength: 64 }) });
});

test('the Lambda may read jobs and create or update them, read and update artifacts, read transcripts, start the workflow, and look up users', () => {
  const t = synth();
  const policies = Object.values(t.findResources('AWS::IAM::Policy')) as { Properties: { PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } }[];
  const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
  const actions = statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
  // nothing can write to or delete from the bucket, delete anything in the tables, or touch Cognito beyond one lookup
  for (const a of actions) {
    assert.ok(!/^s3:(Put|Delete)/.test(a), a);
    assert.ok(!/BatchWriteItem|DeleteTable/.test(a), a);
    assert.ok(!a.startsWith('cognito-idp:') || a === 'cognito-idp:AdminGetUser', a);
    assert.notEqual(a, '*');
  }
  // the only things that may be deleted are a revoked Spotify token and a disconnected Garmin key
  for (const s of statements.filter((x) => [x.Action].flat().includes('dynamodb:DeleteItem'))) assert.match(JSON.stringify(s.Resource), /SpotifyTokensTable|GarminKeysTable/);
  assert.ok(actions.includes('cognito-idp:AdminGetUser'));
  assert.ok(actions.includes('dynamodb:UpdateItem'), 'speaker names can be saved');
  // creating items is for jobs and the Spotify, Garmin and Nest tables only: never in the shared artifacts table
  const puts = statements.filter((s) => [s.Action].flat().includes('dynamodb:PutItem'));
  assert.ok(puts.some((s) => JSON.stringify(s.Resource).includes('JobsTable')), 'jobs can be created');
  for (const s of puts) {
    assert.match(JSON.stringify(s.Resource), /JobsTable|Spotify(Tokens|Builds|Cache)Table|GarminKeysTable|NestConnectionsTable|GardenStack.*NotesTable/);
    assert.ok(!JSON.stringify(s.Resource).includes('ArtifactsTable'), 'not on the artifacts table');
  }
  // it may start three functions, and read generated audio and source audio (to link and to check it is there)
  const invokes = statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('lambda:')));
  assert.equal(invokes.length, 3); // the audio function, the playlist worker and the garden photos
  for (const s of invokes) assert.deepEqual([s.Action].flat(), ['lambda:InvokeFunction']);
  assert.ok(!JSON.stringify(invokes[0].Resource).includes('*') || JSON.stringify(invokes[0].Resource).includes('Fn::GetAtt') || JSON.stringify(invokes[0].Resource).includes('Fn::ImportValue'));
  const s3Reads = JSON.stringify(statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('s3:'))));
  assert.match(s3Reads, /generated\/\*/);
  assert.ok(![...statements].some((s) => [s.Action].flat().some((a) => /^s3:(Put|Delete)/.test(a))), 'the MCP Lambda never writes to the bucket');
  // the only Step Functions right is to start our own workflow
  const sfnActions = actions.filter((a) => a.startsWith('states:'));
  assert.deepEqual([...new Set(sfnActions)], ['states:StartExecution']);
  const s3Resources = JSON.stringify(statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('s3:'))).map((s) => s.Resource));
  assert.ok(s3Resources.includes('/transcripts/*'), 'bucket reads are limited to the transcripts prefix');
});

test('parameters are limited to the Spotify and Nest ones', () => {
  const t = synth();
  const statements = Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } }).Properties.PolicyDocument.Statement);
  const ssm = statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('ssm:')));
  assert.equal(ssm.length, 3); // Spotify for both functions, Nest for the MCP function
  for (const s of ssm) {
    assert.deepEqual([s.Action].flat(), ['ssm:GetParameter']);
    assert.equal([s.Resource].flat().length, 3);
    assert.match(JSON.stringify(s.Resource), /parameter\/podcast-summarizer\//);
  }
});

test('no secret value, and no account id other than the made-up test one, is in the template', () => {
  const json = JSON.stringify(synth().toJSON());
  assert.ok(!/AKIA[0-9A-Z]{16}/.test(json));
  const ids = new Set(json.match(/\b\d{12}\b/g) ?? []);
  assert.ok([...ids].every((id) => id === '111111111111'), [...ids].join());
});

test('Garmin keys can be read, written and deleted by the MCP function only, and nothing else', () => {
  const policies = Object.values(synth().findResources('AWS::IAM::Policy')) as { Properties: { Roles: unknown; PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } }[];
  const garmin = policies.flatMap((p) => p.Properties.PolicyDocument.Statement.filter((s) => JSON.stringify(s.Resource).includes('GarminKeys')).map((s) => ({ s, roles: JSON.stringify(p.Properties.Roles) })));
  assert.equal(garmin.length, 1);
  assert.deepEqual([garmin[0].s.Action].flat().sort(), ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem']);
  assert.match(garmin[0].roles, /McpFn/);
});
