import * as path from 'node:path';
import { Duration, RemovalPolicy, Stack, TimeZone, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import { LambdaInvoke } from 'aws-cdk-lib/aws-scheduler-targets';
import type { Construct } from 'constructs';
import { HOURS, NEST_PARAMETERS, PHOTO_DAYS, PHOTO_PREFIX, TIME_ZONE } from '../lambda/nest/config';
import { ffmpegLayer } from './ffmpeg-layer';
import type { PodcastSummarizerStorageStack } from './storage-stack';

export interface GardenStackProps extends StackProps {
  /** For the key that encrypts people's tokens. */
  storage: PodcastSummarizerStorageStack;
}

/** The three settings of the Google app, for whoever may read them. */
export const nestParameterArns = (stack: Stack): string[] =>
  Object.values(NEST_PARAMETERS).map((name) => stack.formatArn({ service: 'ssm', resource: 'parameter', resourceName: name.slice(1) }));

/**
 * Photos of the garden: a schedule starts a Lambda that takes one still per Nest camera over WebRTC and keeps it in a
 * private bucket, under the person who connected the cameras. People connect on the MCP server's own pages
 * (lambda/nest/connect.ts). The Lambda is not in a VPC: there it would need a NAT gateway to reach the camera.
 */
export class PodcastSummarizerGardenStack extends Stack {
  public readonly connectionsTable: dynamodb.Table;
  public readonly bucket: s3.Bucket;
  public readonly notesTable: dynamodb.Table;
  public readonly captureFn: NodejsFunction;

  constructor(scope: Construct, id: string, props: GardenStackProps) {
    super(scope, id, props);
    const { storage } = props;

    this.bucket = new s3.Bucket(this, 'PhotoBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      // A photo of last year cannot be taken again.
      removalPolicy: RemovalPolicy.RETAIN,
      // Only the recent ones: the weekly photos stay.
      lifecycleRules: [{ id: 'recent', prefix: PHOTO_PREFIX.recent, expiration: Duration.days(PHOTO_DAYS) }],
    });

    this.connectionsTable = new dynamodb.Table(this, 'NestConnectionsTable', {
      tableName: 'PodcastSummarizerNestConnections',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
    });

    // Advice and observations, one item per note, kept until someone removes them.
    this.notesTable = new dynamodb.Table(this, 'NotesTable', {
      tableName: 'PodcastSummarizerGardenNotes',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
    });

    const captureFn = new NodejsFunction(this, 'CaptureFn', {
      entry: path.join(__dirname, '../lambda/nest/handler.ts'),
      runtime: lambda.Runtime.NODEJS_26_X,
      // About 20 seconds per camera, and at most about 80.
      timeout: Duration.minutes(4),
      memorySize: 1024,
      retryAttempts: 1,
      layers: [ffmpegLayer(this, 'picture')],
      logGroup: new logs.LogGroup(this, 'CaptureLogs', { retention: logs.RetentionDays.ONE_MONTH }),
      environment: {
        NEST_CONNECTIONS_TABLE: this.connectionsTable.tableName,
        GARDEN_BUCKET: this.bucket.bucketName,
        TOKEN_KEY_ID: storage.spotifyKey.keyArn,
      },
    });
    this.captureFn = captureFn;
    // Read the connections, note how a round went, and remove one that Google has ended; add photos, never read or delete them.
    this.connectionsTable.grant(captureFn, 'dynamodb:Scan', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem');
    for (const prefix of Object.values(PHOTO_PREFIX)) captureFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [this.bucket.arnForObjects(`${prefix}*`)] }));
    storage.spotifyKey.grant(captureFn, 'kms:Decrypt');
    captureFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: nestParameterArns(this) }));

    new scheduler.Schedule(this, 'CaptureSchedule', {
      description: 'Photos of the garden',
      schedule: scheduler.ScheduleExpression.cron({ minute: '0', hour: HOURS.join(','), timeZone: TimeZone.of(TIME_ZONE) }),
      target: new LambdaInvoke(captureFn, { input: scheduler.ScheduleTargetInput.fromObject({ scheduledTime: scheduler.ContextAttribute.scheduledTime }) }),
    });
  }
}
