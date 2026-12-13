import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { PodcastSummarizerPipelineStack } from '../lib/pipeline-stack';
import { PodcastSummarizerStorageStack } from '../lib/storage-stack';
import { assertOwnStackName, stackName, tagApp } from '../lib/naming';

const env = { account: '111111111111', region: 'eu-west-1' }; // made up, so the stacks can refer to each other

function synth() {
  const app = new App();
  tagApp(app);
  const storage = new PodcastSummarizerStorageStack(app, stackName('Storage'), { env });
  return Template.fromStack(new PodcastSummarizerPipelineStack(app, stackName('Pipeline'), { env, storage }));
}

type State = { Type: string; Next?: string; End?: boolean; Resource?: string; Catch?: { ErrorEquals: string[]; Next: string; ResultPath: string }[]; Default?: string; Choices?: { Next: string }[]; Parameters?: Record<string, unknown>; Seconds?: number };
type Definition = { StartAt: string; States: Record<string, State>; TimeoutSeconds?: number };

/** The workflow definition with every reference to another resource replaced by "REF", as a plain object. */
function definition(t: Template): Definition {
  const sm = Object.values(t.findResources('AWS::StepFunctions::StateMachine'))[0] as { Properties: { DefinitionString: unknown } };
  const flat = (v: unknown): string => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object' && 'Fn::Join' in v) return (v as { 'Fn::Join': [string, unknown[]] })['Fn::Join'][1].map(flat).join('');
    return 'REF';
  };
  return JSON.parse(flat(sm.Properties.DefinitionString)) as Definition;
}

const next = (s: State): string[] => [s.Next, s.Default, ...(s.Choices ?? []).map((c) => c.Next), ...(s.Catch ?? []).map((c) => c.Next)].filter((x): x is string => !!x);

test('every step Lambda has its own log group that expires', () => {
  const t = synth();
  const groups = Object.values(t.findResources('AWS::Logs::LogGroup'));
  assert.equal(groups.length, 9, 'seven step functions, the audio function and the workflow');
  for (const g of groups) assert.equal((g.Properties as { RetentionInDays: number }).RetentionInDays, 30);
});

test('the stack name is ours', () => assert.doesNotThrow(() => assertOwnStackName(stackName('Pipeline'))));

test('every state can be reached, and every path ends in success or failure', () => {
  const d = definition(synth());
  const seen = new Set<string>();
  const todo = [d.StartAt];
  while (todo.length) {
    const n = todo.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    assert.ok(d.States[n], `state ${n} exists`);
    todo.push(...next(d.States[n]));
  }
  assert.deepEqual([...seen].sort(), Object.keys(d.States).sort(), 'no unreachable state');
  for (const [name, s] of Object.entries(d.States)) {
    if (s.Type === 'Succeed' || s.Type === 'Fail') continue;
    assert.ok(s.Next || s.End || s.Type === 'Choice', `${name} goes somewhere`);
  }
  const ends = Object.entries(d.States).filter(([, s]) => s.Type === 'Succeed' || s.Type === 'Fail').map(([n]) => n).sort();
  assert.deepEqual(ends, ['Job failed', 'Ready']);
});

test('the happy path is Resolve, Fetch, Claim, then Transcribe, Ingest, Finish', () => {
  const d = definition(synth());
  assert.equal(d.StartAt, 'Resolve');
  assert.equal(d.States.Resolve.Next, 'Fetch audio');
  assert.equal(d.States['Fetch audio'].Next, 'Claim');
  assert.equal(d.States.Claim.Next, 'Who does the work?');
  const who = d.States['Who does the work?'] as unknown as { Choices: { Next: string; StringEquals: string }[]; Default: string };
  assert.deepEqual(who.Choices.map((c) => [c.StringEquals, c.Next]), [['claimed', 'Language given?'], ['running', 'Wait for other run']]);
  assert.equal(who.Default, 'Finish', 'done work goes straight to finish');
  assert.equal(d.States['Start Transcribe'].Next, 'Wait for Transcribe');
  assert.equal(d.States['Wait for Transcribe'].Next, 'Get Transcribe job');
  assert.equal(d.States.Ingest.Next, 'Finish');
  assert.equal(d.States.Finish.Next, 'Ready');
});

test('waiting for Transcribe and for another run both loop back, with a pause, until done', () => {
  const d = definition(synth());
  const poll = d.States['Transcribe done?'] as unknown as { Choices: { Next: string; StringEquals: string }[]; Default: string };
  assert.deepEqual(poll.Choices.map((c) => [c.StringEquals, c.Next]), [['COMPLETED', 'Ingest'], ['FAILED', 'Transcribe failed']]);
  assert.equal(poll.Default, 'Wait for Transcribe');
  assert.equal(d.States['Wait for Transcribe'].Seconds, 60);
  const other = d.States['Other run done?'] as unknown as { Choices: { Next: string; StringEquals: string }[]; Default: string };
  assert.deepEqual(other.Choices.map((c) => [c.StringEquals, c.Next]), [['done', 'Finish'], ['running', 'Wait for other run']]);
  assert.equal(other.Default, 'Claim', 'the other run is gone: claim again');
  assert.equal(d.States['Wait for other run'].Seconds, 30);
});

test('every step that can fail is caught and ends in "Fail job"; a failed Transcribe job too', () => {
  const d = definition(synth());
  const risky = Object.entries(d.States).filter(([, s]) => s.Type === 'Task' && s.Resource && !/Fail job/.test(s.Resource));
  const names = risky.map(([n]) => n).filter((n) => n !== 'Fail job');
  assert.ok(names.length >= 8, names.join());
  for (const n of names) {
    const c = d.States[n].Catch;
    assert.ok(c && c.length === 1, `${n} is caught`);
    assert.deepEqual([c[0].ErrorEquals, c[0].Next, c[0].ResultPath], [['States.ALL'], 'Fail job', '$.failure'], n);
  }
  assert.equal(d.States['Transcribe failed'].Next, 'Fail job');
  assert.equal(d.States['Fail job'].Next, 'Job failed');
});

test('Transcribe is started with speaker labels, our output key, and either a language or detection', () => {
  const d = definition(synth());
  for (const name of ['Start Transcribe', 'Start Transcribe (detect language)']) {
    const p = d.States[name].Parameters as Record<string, unknown>;
    assert.match(String(d.States[name].Resource), /aws-sdk:transcribe:startTranscriptionJob/);
    assert.deepEqual(p.Settings, { ShowSpeakerLabels: true, MaxSpeakerLabels: 10 });
    assert.equal(p['TranscriptionJobName.$'], '$.transcribeJobName');
    assert.equal(p['OutputKey.$'], '$.rawOutputKey');
    assert.equal(p['MediaFormat.$'], '$.mediaFormat');
  }
  assert.equal((d.States['Start Transcribe'].Parameters as Record<string, unknown>)['LanguageCode.$'], '$.languageCode');
  assert.equal((d.States['Start Transcribe (detect language)'].Parameters as Record<string, unknown>).IdentifyLanguage, true);
  assert.match(String((d.States['Get Transcribe job'] as State).Resource), /^arn:.*:states:::aws-sdk:transcribe:getTranscriptionJob$/);
});

test('a stuck run is stopped after three hours', () => {
  assert.equal(definition(synth()).TimeoutSeconds, 10800);
});

test('the state machine may only use Transcribe jobs with our name prefix, and only our audio and scratch prefixes', () => {
  const t = synth();
  const policies = Object.values(t.findResources('AWS::IAM::Policy')) as { Properties: { PolicyName: string; PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } }[];
  const sm = policies.find((p) => /Workflow/.test(p.Properties.PolicyName))!;
  const stmts = sm.Properties.PolicyDocument.Statement;
  const transcribe = stmts.filter((s) => [s.Action].flat().some((a) => a.startsWith('transcribe:')));
  assert.ok(transcribe.length >= 1);
  for (const s of transcribe) assert.match(JSON.stringify(s.Resource), /transcription-job\/ps-\*/);
  const s3 = stmts.filter((s) => [s.Action].flat().some((a) => a.startsWith('s3:')));
  const flat = JSON.stringify(s3);
  assert.ok(flat.includes('/audio/*') && flat.includes('/tmp/transcribe/*'));
  assert.ok(!stmts.some((s) => [s.Action].flat().includes('*')), 'no wildcard action');
});

test('each step function gets only the rights it needs', () => {
  const t = synth();
  const policies = Object.values(t.findResources('AWS::IAM::Policy')) as { Properties: { PolicyName: string; PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } }[];
  const actionsOf = (name: RegExp) => policies.filter((p) => name.test(p.Properties.PolicyName)).flatMap((p) => p.Properties.PolicyDocument.Statement.flatMap((s) => [s.Action].flat()));
  // nobody may delete or create-by-batch in the tables, or delete anything outside scratch
  for (const [n, a] of policies.map((p) => [p.Properties.PolicyName, p.Properties.PolicyDocument.Statement.flatMap((s) => [s.Action].flat())] as const)) {
    for (const x of a) assert.ok(!/DeleteItem|BatchWriteItem|DeleteTable|PutBucketPolicy|DeleteBucket/.test(x), `${n}: ${x}`);
  }
  const check = actionsOf(/CheckOther/);
  assert.ok(check.includes('dynamodb:GetItem') && !check.some((x) => /Update|Put|s3:/.test(x)), 'the check step only reads');
  assert.ok(!actionsOf(/Ingest/).some((x) => /s3:PutObject/.test(x) === false && /s3:Put/.test(x)));
  assert.ok(actionsOf(/ResolveFn/).includes('dynamodb:PutItem'));
  assert.ok(!actionsOf(/FinishFn/).some((x) => /Put|s3:/.test(x)), 'finish only reads artifacts and updates the job');
});

test('the functions: Node 22, memory as metered, the long one for downloading', () => {
  const t = synth();
  const fns = Object.values(t.findResources('AWS::Lambda::Function')).filter((r) => (r as { Properties: { Runtime?: string } }).Properties.Runtime === 'nodejs22.x') as { Properties: { MemorySize: number; Timeout: number; Handler: string } }[];
  assert.equal(fns.length, 8, 'seven steps and the audio function');
  const by = Object.fromEntries(fns.map((f) => [f.Properties.Handler.split('.').pop(), f.Properties]));
  assert.deepEqual([by.fetchAudio.MemorySize, by.fetchAudio.Timeout], [1024, 900]);
  assert.equal(by.ingest.MemorySize, 1024);
  for (const n of ['resolve', 'claim', 'checkOther', 'finish', 'fail']) assert.equal(by[n].MemorySize, 256, n);
});

test('errors are logged, and no account id or secret other than the made-up test account is in the template', () => {
  const t = synth();
  t.hasResourceProperties('AWS::StepFunctions::StateMachine', { LoggingConfiguration: { Level: 'ERROR' } });
  const json = JSON.stringify(t.toJSON());
  assert.ok(!/AKIA[0-9A-Z]{16}/.test(json));
  assert.ok([...new Set(json.match(/\b\d{12}\b/g) ?? [])].every((id) => id === '111111111111'));
});

test('the audio function has ffmpeg from a layer, little power, and one try', () => {
  const t = synth();
  const fns = Object.values(t.findResources('AWS::Lambda::Function')).map((f) => f.Properties as Record<string, unknown>);
  const audio = fns.find((f) => (f.Layers as unknown[] | undefined)?.length)!;
  assert.ok(audio, 'one function has the layer');
  assert.equal((audio.EphemeralStorage as { Size: number }).Size, 2048);
  assert.equal(audio.Timeout, 600);
  assert.equal(fns.filter((f) => (f.Layers as unknown[] | undefined)?.length).length, 1, 'no other function carries ffmpeg');
  t.hasResourceProperties('AWS::Lambda::EventInvokeConfig', { MaximumRetryAttempts: 0 });
  t.resourceCountIs('AWS::Lambda::LayerVersion', 1);
});

test('the audio function may speak with Polly, read source audio, write generated audio, and update artifacts; nothing else', () => {
  const t = synth();
  const policies = Object.values(t.findResources('AWS::IAM::Policy')).filter((p) => JSON.stringify(p).includes('AudioFnServiceRole'));
  assert.equal(policies.length, 1);
  const statements = (policies[0].Properties as { PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } }).PolicyDocument.Statement;
  const actions = statements.flatMap((s) => [s.Action].flat()).sort();
  assert.ok(actions.includes('polly:SynthesizeSpeech'));
  assert.ok(!actions.some((a) => /Delete|BatchWrite|PutItem|dynamodb:Query|dynamodb:Scan|transcribe|states:|lambda:/i.test(a)), actions.join(','));
  const s3 = JSON.stringify(statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('s3:'))));
  assert.match(s3, /audio\/\*/);
  assert.match(s3, /generated\/\*/);
  assert.ok(!/transcripts\/|tmp\//.test(s3));
});
