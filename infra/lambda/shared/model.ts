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
  /** The downloaded source audio (kept 30 days, shorter than the transcript): what clips are cut from. */
  audioS3Key?: string;
  /** Diarization label to real name, shared by the group. */
  speakerNames?: Record<string, string>;
  /** What making this transcript cost the first time. */
  totalCostUsd?: number;
  expiresAt: number;
}

/** One step of generated audio, as stored: times are already snapped to word boundaries. */
export type AudioStep = { type: 'clip'; start: number; end: number } | { type: 'narration'; text: string };

/** Audio made by create_audio. Shared and cached by content, like transcripts. */
export interface AudioArtifact {
  /** `gen#<hash>` of the transcript, the steps and the voice. */
  artifactKey: string;
  kind: 'audio';
  status: 'processing' | 'ready' | 'failed';
  createdAt: string;
  /** Epoch seconds when this run started; a run that is still "processing" long after is treated as dead. */
  startedAt: number;
  transcriptId: string;
  voice: string;
  steps: AudioStep[];
  /** What the person wanted this for, in their words. Only a note; it does not change the audio. */
  brief?: string;
  /** Who asked first; for the log, never shown. */
  createdBy: string;
  s3Key?: string;
  durationSec?: number;
  bytes?: number;
  error?: string;
  cost?: CostRecord;
  expiresAt: number;
}
