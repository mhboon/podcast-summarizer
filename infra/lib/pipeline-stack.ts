import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { Duration, Size, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import type { Construct } from 'constructs';
import { MEMORY_MB } from '../lambda/pipeline/handlers';
import { PREFIX } from '../lambda/shared/retention';
import type { PodcastSummarizerStorageStack } from './storage-stack';

export interface PipelineStackProps extends StackProps {
  storage: PodcastSummarizerStorageStack;
}

/** Transcribe job names start with this (see transcribeJobName), so the workflow may only touch its own jobs. */
const JOB_NAME_PREFIX = 'ps-';

/**
 * Turns a request into a shared transcript. Runs only when the request is not answered from the cache by the MCP tool.
 *
 *   Resolve -> Fetch -> Claim -+-> done ------------------------------+-> Finish
 *                              +-> running -> wait -> Check -> (loop) -+
 *                              +-> claimed -> Start Transcribe -> wait -> Get job -> (loop) -> Ingest -> Finish
 *   any failure -> Fail job (frees shared work this job held, records an actionable message)
 *
 * Transcribe is polled once a minute rather than resumed by an event: fewer parts (no rule, no resume function, no
 * stored tokens), and about 40 state transitions for a two-hour episode, roughly $0.001.
 */
export class PodcastSummarizerPipelineStack extends Stack {
  public readonly stateMachine: sfn.StateMachine;
  /** Makes generated audio (create_audio); started by the MCP Lambda, not by the workflow. */
  public readonly audioFn: NodejsFunction;

  constructor(scope: Construct, id: string, props: PipelineStackProps) {
    super(scope, id, props);
    const { storage } = props;
    const { bucket, jobsTable, artifactsTable } = storage;

    const step = (logicalId: string, handler: string, memorySize: number, timeout: Duration) =>
      new NodejsFunction(this, logicalId, {
        entry: path.join(__dirname, '../lambda/pipeline/handlers.ts'),
        handler,
        runtime: lambda.Runtime.NODEJS_26_X,
        memorySize,
        timeout,
        logGroup: new logs.LogGroup(this, `${logicalId}Logs`, { retention: logs.RetentionDays.ONE_MONTH }),
        environment: { JOBS_TABLE: jobsTable.tableName, ARTIFACTS_TABLE: artifactsTable.tableName, DATA_BUCKET: bucket.bucketName },
      });

    const resolveFn = step('ResolveFn', 'resolve', MEMORY_MB.resolve, Duration.seconds(60));
    const fetchFn = step('FetchFn', 'fetchAudio', MEMORY_MB.fetch, Duration.minutes(15));
    const claimFn = step('ClaimFn', 'claim', MEMORY_MB.claim, Duration.seconds(30));
    const checkFn = step('CheckOtherFn', 'checkOther', MEMORY_MB.checkOther, Duration.seconds(30));
    const ingestFn = step('IngestFn', 'ingest', MEMORY_MB.ingest, Duration.minutes(3));
    const finishFn = step('FinishFn', 'finish', MEMORY_MB.finish, Duration.seconds(30));
    const failFn = step('FailFn', 'fail', MEMORY_MB.fail, Duration.seconds(30));

    // Least privilege, per step. Jobs are only ever updated here (the tool that starts the workflow creates them).
    for (const f of [resolveFn, claimFn, finishFn, failFn]) jobsTable.grant(f, 'dynamodb:UpdateItem');
    artifactsTable.grant(resolveFn, 'dynamodb:GetItem', 'dynamodb:PutItem');
    artifactsTable.grant(fetchFn, 'dynamodb:GetItem', 'dynamodb:PutItem');
    artifactsTable.grant(claimFn, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
    artifactsTable.grant(checkFn, 'dynamodb:GetItem');
    artifactsTable.grant(ingestFn, 'dynamodb:UpdateItem');
    artifactsTable.grant(finishFn, 'dynamodb:GetItem');
    artifactsTable.grant(failFn, 'dynamodb:UpdateItem');
    // Fetch: check and read audio, stream into the scratch prefix, copy to its final key, remove the scratch copy.
    bucket.grantRead(fetchFn, `${PREFIX.audio}*`);
    bucket.grantRead(fetchFn, `${PREFIX.tmp}*`);
    bucket.grantPut(fetchFn, `${PREFIX.tmp}*`);
    bucket.grantPut(fetchFn, `${PREFIX.audio}*`);
    bucket.grantDelete(fetchFn, `${PREFIX.tmp}*`);
    // Ingest: read Transcribe's output, write the transcript, remove the output.
    bucket.grantRead(ingestFn, `${PREFIX.tmp}*`);
    bucket.grantPut(ingestFn, `${PREFIX.transcript}*`);
    bucket.grantDelete(ingestFn, `${PREFIX.tmp}*`);

    // ---- generated audio: one function with ffmpeg (a layer) and Polly. Not part of the transcription workflow.
    const ffmpegDir = path.join(__dirname, '../layers/ffmpeg');
    if (process.env.REQUIRE_FFMPEG === '1' && !existsSync(path.join(ffmpegDir, 'bin/ffmpeg'))) {
      throw new Error('REQUIRE_FFMPEG=1 but layers/ffmpeg/bin/ffmpeg is missing. Run infra/scripts/build-ffmpeg.sh first.');
    }
    const ffmpegLayer = new lambda.LayerVersion(this, 'FfmpegLayer', {
      code: lambda.Code.fromAsset(ffmpegDir, { exclude: ['README.md'] }),
      description: 'Static audio-only ffmpeg at /opt/bin/ffmpeg',
      compatibleRuntimes: [lambda.Runtime.NODEJS_26_X],
    });
    const audioFn = new NodejsFunction(this, 'AudioFn', {
      entry: path.join(__dirname, '../lambda/audio/handler.ts'),
      runtime: lambda.Runtime.NODEJS_26_X,
      memorySize: 1024,
      timeout: Duration.minutes(10),
      // The source audio (up to 400 MB) is copied here to be cut.
      ephemeralStorageSize: Size.gibibytes(2),
      layers: [ffmpegLayer],
      logGroup: new logs.LogGroup(this, 'AudioFnLogs', { retention: logs.RetentionDays.ONE_MONTH }),
      // A run that fails is recorded as failed by itself; a retry would only pay twice.
      retryAttempts: 0,
      environment: { ARTIFACTS_TABLE: artifactsTable.tableName, DATA_BUCKET: bucket.bucketName },
    });
    this.audioFn = audioFn;
    artifactsTable.grant(audioFn, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
    bucket.grantRead(audioFn, `${PREFIX.audio}*`);
    bucket.grantPut(audioFn, `${PREFIX.generated}*`);
    // Polly has no resource to scope this to.
    audioFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['polly:SynthesizeSpeech'], resources: ['*'] }));

    const failJob = new tasks.LambdaInvoke(this, 'Fail job', { lambdaFunction: failFn, payloadResponseOnly: true });
    const jobFailed = new sfn.Fail(this, 'Job failed', { cause: 'The job was recorded as failed; see the job item for the message.' });
    failJob.next(jobFailed);

    const invoke = (label: string, fn: lambda.IFunction) => {
      const t = new tasks.LambdaInvoke(this, label, { lambdaFunction: fn, payloadResponseOnly: true });
      t.addCatch(failJob, { resultPath: '$.failure' });
      return t;
    };
    const resolve = invoke('Resolve', resolveFn);
    const fetchAudio = invoke('Fetch audio', fetchFn);
    const claim = invoke('Claim', claimFn);
    const checkOther = invoke('Check other run', checkFn);
    const ingest = invoke('Ingest', ingestFn);
    const finish = invoke('Finish', finishFn);

    // Transcribe, called directly (no function in between).
    const jobArn = this.formatArn({ service: 'transcribe', resource: 'transcription-job', resourceName: `${JOB_NAME_PREFIX}*` });
    const common = {
      TranscriptionJobName: sfn.JsonPath.stringAt('$.transcribeJobName'),
      Media: { MediaFileUri: sfn.JsonPath.format('s3://{}/{}', bucket.bucketName, sfn.JsonPath.stringAt('$.audioS3Key')) },
      MediaFormat: sfn.JsonPath.stringAt('$.mediaFormat'),
      OutputBucketName: bucket.bucketName,
      OutputKey: sfn.JsonPath.stringAt('$.rawOutputKey'),
      Settings: { ShowSpeakerLabels: true, MaxSpeakerLabels: 10 },
    };
    const startCall = (label: string, extra: Record<string, unknown>) => {
      const t = new tasks.CallAwsService(this, label, {
        service: 'transcribe',
        action: 'startTranscriptionJob',
        parameters: { ...common, ...extra },
        iamResources: [jobArn],
        iamAction: 'transcribe:StartTranscriptionJob',
        resultPath: sfn.JsonPath.DISCARD,
      });
      t.addCatch(failJob, { resultPath: '$.failure' });
      return t;
    };
    const startKnown = startCall('Start Transcribe', { LanguageCode: sfn.JsonPath.stringAt('$.languageCode') });
    const startAuto = startCall('Start Transcribe (detect language)', { IdentifyLanguage: true });

    const waitTranscribe = new sfn.Wait(this, 'Wait for Transcribe', { time: sfn.WaitTime.duration(Duration.seconds(60)) });
    const getJob = new tasks.CallAwsService(this, 'Get Transcribe job', {
      service: 'transcribe',
      action: 'getTranscriptionJob',
      parameters: { TranscriptionJobName: sfn.JsonPath.stringAt('$.transcribeJobName') },
      iamResources: [jobArn],
      iamAction: 'transcribe:GetTranscriptionJob',
      resultPath: '$.transcribe',
    });
    getJob.addCatch(failJob, { resultPath: '$.failure' });
    const transcribeFailed = new sfn.Pass(this, 'Transcribe failed', {
      parameters: { Error: 'TranscribeFailed', 'Cause.$': '$.transcribe.TranscriptionJob.FailureReason' },
      resultPath: '$.failure',
    });
    transcribeFailed.next(failJob);

    const waitOther = new sfn.Wait(this, 'Wait for other run', { time: sfn.WaitTime.duration(Duration.seconds(30)) });

    const whichStart = new sfn.Choice(this, 'Language given?')
      .when(sfn.Condition.isPresent('$.languageCode'), startKnown)
      .otherwise(startAuto);
    startKnown.next(waitTranscribe);
    startAuto.next(waitTranscribe);
    waitTranscribe.next(getJob);
    getJob.next(
      new sfn.Choice(this, 'Transcribe done?')
        .when(sfn.Condition.stringEquals('$.transcribe.TranscriptionJob.TranscriptionJobStatus', 'COMPLETED'), ingest)
        .when(sfn.Condition.stringEquals('$.transcribe.TranscriptionJob.TranscriptionJobStatus', 'FAILED'), transcribeFailed)
        .otherwise(waitTranscribe)
    );
    ingest.next(finish);

    waitOther.next(checkOther);
    checkOther.next(
      new sfn.Choice(this, 'Other run done?')
        .when(sfn.Condition.stringEquals('$.outcome', 'done'), finish)
        .when(sfn.Condition.stringEquals('$.outcome', 'running'), waitOther)
        .otherwise(claim) // retry: the other run is gone
    );

    claim.next(
      new sfn.Choice(this, 'Who does the work?')
        .when(sfn.Condition.stringEquals('$.outcome', 'claimed'), whichStart)
        .when(sfn.Condition.stringEquals('$.outcome', 'running'), waitOther)
        .otherwise(finish) // done
    );
    resolve.next(fetchAudio);
    fetchAudio.next(claim);
    finish.next(new sfn.Succeed(this, 'Ready'));

    const logGroup = new logs.LogGroup(this, 'WorkflowLogs', { retention: logs.RetentionDays.ONE_MONTH });
    this.stateMachine = new sfn.StateMachine(this, 'Workflow', {
      definitionBody: sfn.DefinitionBody.fromChainable(resolve),
      // A run past this is a stuck run: the longest episode we accept transcribes in well under an hour.
      timeout: Duration.hours(3),
      logs: { destination: logGroup, level: sfn.LogLevel.ERROR },
    });

    // The workflow starts and reads Transcribe jobs, and only under our own job names. Nothing else.
    this.stateMachine.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [bucket.arnForObjects(`${PREFIX.audio}*`)] }));
    this.stateMachine.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [bucket.arnForObjects(`${PREFIX.tmp}transcribe/*`)] }));
  }
}
