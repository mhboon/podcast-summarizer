/** What is stored in DynamoDB. Both tables expire items with `expiresAt` (epoch seconds, see retention.ts). */

export type JobStatus = 'queued' | 'downloading' | 'transcribing' | 'ready' | 'failed';

/** What a run cost (an estimate, see ARCHITECTURE.md "Cost per run"). */
export interface CostLine {
  service: string;
  unit: string;
  quantity: number;
  unitUsd: number;
  usd: number;
}
export interface CostRecord {
  estimate: true;
  currency: 'USD';
  /** Effective date of the price table the numbers come from. */
  priceTable: string;
  cacheHit: boolean;
  lines: CostLine[];
  totalUsd: number;
  /** What the person would have caused without the cache. */
  savedUsd: number;
}

/** One request by one person. Private to that person. */
export interface JobItem {
  jobId: string;
  userId: string;
  /** ISO 8601 */
  createdAt: string;
  status: JobStatus;
  sourceUrl: string;
  /** What was asked for, to recognise the same request again. */
  episode?: string;
  language?: string;
  episodeTitle?: string;
  /** 0..1 */
  progress?: number;
  /** Actionable, names the failing host. */
  error?: string;
  /** artifactKey of the transcript once ready. */
  transcriptId?: string;
  cost?: CostRecord;
  expiresAt: number;
}

/** Shared by everyone in the group. */
export interface TranscriptArtifact {
  artifactKey: string;
  kind: 'transcript';
  createdAt: string;
  /** Where the transcript JSON lives in the data bucket (under transcripts/). */
  s3Key: string;
  language: string;
  durationSec: number;
  engine: string;
  episodeTitle?: string;
  /** Diarization label to real name, shared by the group. */
  speakerNames?: Record<string, string>;
  /** What making this transcript cost the first time. */
  totalCostUsd?: number;
  expiresAt: number;
}
