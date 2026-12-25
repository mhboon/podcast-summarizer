import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { PREFIX, RETENTION_DAYS } from '../lambda/shared/retention';

/** The TTL attribute on both tables (epoch seconds). */
export const TTL_ATTRIBUTE = 'expiresAt';

/**
 * Where the shared work lives. One private bucket, prefix per kind with its own expiry, and two tables.
 *
 * - `Jobs`: one item per request, per person (`userId`). Status, progress, shared speaker names and the cost
 *   metadata of the run. Looked up by job id, or by person and time for "my jobs".
 * - `Artifacts`: one item per piece of shared work, keyed by content (see the cache layers in ARCHITECTURE.md):
 *   points at the S3 object, and carries the single-flight lease while the work runs. Also holds the short-lived
 *   source resolutions. Items expire with the object they describe.
 *
 * Nothing here is public. Files leave only through short-lived presigned https URLs issued after a membership check.
 */
export class PodcastSummarizerStorageStack extends Stack {
  public readonly bucket: s3.Bucket;
  public readonly jobsTable: dynamodb.Table;
  public readonly artifactsTable: dynamodb.Table;
  public readonly spotifyTokensTable: dynamodb.Table;
  public readonly spotifyBuildsTable: dynamodb.Table;
  public readonly spotifyCacheTable: dynamodb.Table;
  public readonly spotifyKey: kms.Key;
  public readonly garminKeysTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.bucket = new s3.Bucket(this, 'DataBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      // Denies every request that is not over TLS, so a presigned URL only ever works over https.
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      // A transcript costs money to make again: do not lose the bucket with the stack. Objects expire on their own.
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        { id: 'audio', prefix: PREFIX.audio, expiration: Duration.days(RETENTION_DAYS.audio), abortIncompleteMultipartUploadAfter: Duration.days(1) },
        { id: 'transcripts', prefix: PREFIX.transcript, expiration: Duration.days(RETENTION_DAYS.transcript) },
        { id: 'generated', prefix: PREFIX.generated, expiration: Duration.days(RETENTION_DAYS.generated), abortIncompleteMultipartUploadAfter: Duration.days(1) },
        { id: 'tmp', prefix: PREFIX.tmp, expiration: Duration.days(1), abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
    });

    const table = (logicalId: string, tableName: string, pk: string) =>
      new dynamodb.Table(this, logicalId, {
        tableName,
        partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        timeToLiveAttribute: TTL_ATTRIBUTE,
        removalPolicy: RemovalPolicy.RETAIN,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        // RETAIN guards against deleting the stack; this guards against deleting the table itself.
        deletionProtection: true,
      });

    this.jobsTable = table('JobsTable', 'PodcastSummarizerJobs', 'jobId');
    // "My jobs", newest first.
    this.jobsTable.addGlobalSecondaryIndex({
      indexName: 'byUser',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
    });

    this.artifactsTable = table('ArtifactsTable', 'PodcastSummarizerArtifacts', 'artifactKey');
    // "What transcripts exist", newest first.
    this.artifactsTable.addGlobalSecondaryIndex({
      indexName: 'byKind',
      partitionKey: { name: 'kind', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
    });

    // Spotify: one refresh token per person (encrypted with its own key, on top of the table's encryption),
    // playlist builds, and remembered lookups. The last two expire on their own.
    this.spotifyKey = new kms.Key(this, 'SpotifyTokenKey', { description: 'Encrypts Spotify refresh tokens', enableKeyRotation: true });
    this.spotifyTokensTable = table('SpotifyTokensTable', 'PodcastSummarizerSpotifyTokens', 'userId');
    this.spotifyBuildsTable = table('SpotifyBuildsTable', 'PodcastSummarizerSpotifyBuilds', 'buildId');
    this.spotifyCacheTable = table('SpotifyCacheTable', 'PodcastSummarizerSpotifyCache', 'cacheKey');
    // Garmin: one Personal API key per person, encrypted with the key above (under its own context).
    this.garminKeysTable = table('GarminKeysTable', 'PodcastSummarizerGarminKeys', 'userId');

    new CfnOutput(this, 'DataBucketName', { value: this.bucket.bucketName });
  }
}
