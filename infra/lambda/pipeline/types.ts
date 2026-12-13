import type { LeaseStore } from '../shared/single-flight';
import type { CostRecord } from '../shared/model';
import type { ResolvedSource } from '../../../src/resolve';

/** What the workflow carries from step to step. Each step returns the input plus what it added. Small JSON only: S3 keys, not payloads. */
export interface Flow {
  jobId: string;
  userId: string;
  sourceUrl: string;
  episode?: string;
  /** As asked: "nl", "nl-NL", "auto"... */
  language?: string;
  refresh?: boolean;

  // resolve
  audioUrl?: string;
  episodeTitle?: string;
  // fetch
  audioSha256?: string;
  audioS3Key?: string;
  mediaFormat?: string;
  audioBytes?: number;
  // claim
  transcriptKey?: string;
  transcriptS3Key?: string;
  /** Canonical, e.g. "nl-NL" or "auto". */
  canonicalLanguage?: string;
  /** Set unless the language is "auto". */
  languageCode?: string;
  transcribeJobName?: string;
  rawOutputKey?: string;
  /** claimed: this job does the work. running: another job does it. done: it exists. retry: the other run is gone, claim again. */
  outcome?: 'claimed' | 'running' | 'done' | 'retry';
  // ingest
  ingested?: boolean;
  cost?: CostRecord;
  durationSec?: number;
  // metering of our own Lambda time
  meter?: { gbSeconds: number; requests: number };
  /** Added by the workflow's Catch. */
  failure?: { Error?: string; Cause?: string };
}

/** Everything the steps touch outside themselves. The real one is aws-io.ts; the tests use a fake. */
export interface PipelineIO {
  nowMs(): number;
  /** An item in the Artifacts table, or null when missing or expired. */
  getItem(key: string): Promise<Record<string, unknown> | null>;
  putItem(item: Record<string, unknown>): Promise<void>;
  updateJob(jobId: string, patch: Record<string, unknown>): Promise<void>;
  leases: LeaseStore;
  resolveSource(url: string, episode?: string): Promise<ResolvedSource>;
  headAudio(url: string): Promise<{ etag?: string; length?: number }>;
  s3Exists(key: string): Promise<boolean>;
  downloadToS3(url: string, key: string, maxBytes: number): Promise<{ sha256: string; bytes: number; contentType?: string }>;
  s3Copy(from: string, to: string): Promise<void>;
  s3Delete(key: string): Promise<void>;
  s3GetText(key: string): Promise<string>;
  s3PutJson(key: string, value: unknown): Promise<void>;
  /** Marks the shared work done, only if `owner` still owns it. False if not. */
  completeWork(key: string, owner: string, attrs: Record<string, unknown>): Promise<boolean>;
  /** Marks the shared work failed, only if `owner` still owns it. */
  failWork(key: string, owner: string): Promise<void>;
}
