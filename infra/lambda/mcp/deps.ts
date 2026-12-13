import type { Transcript } from '../../../src/types';
import type { JobItem, TranscriptArtifact } from '../shared/model';

/** What the tools need from storage. A real implementation (aws-deps.ts) and a fake one in the tests. */
export interface Deps {
  getJob(jobId: string): Promise<JobItem | null>;
  getTranscriptArtifact(id: string): Promise<TranscriptArtifact | null>;
  /** Newest first. */
  listTranscripts(limit: number): Promise<TranscriptArtifact[]>;
  loadTranscript(s3Key: string): Promise<Transcript>;
  /** Replaces the whole map. */
  saveSpeakerNames(id: string, names: Record<string, string>): Promise<void>;
}
