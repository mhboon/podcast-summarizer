import type { Transcript } from '../../../src/types';
import type { JobItem, TranscriptArtifact } from '../shared/model';

/** What the workflow starts with (see pipeline/types.ts, Flow). */
export interface WorkflowInput {
  jobId: string;
  userId: string;
  sourceUrl: string;
  episode?: string;
  language?: string;
  refresh?: boolean;
}

/** What the tools need from storage. A real implementation (aws-deps.ts) and a fake one in the tests. */
export interface Deps {
  getJob(jobId: string): Promise<JobItem | null>;
  getTranscriptArtifact(id: string): Promise<TranscriptArtifact | null>;
  /** Newest first. */
  listTranscripts(limit: number): Promise<TranscriptArtifact[]>;
  loadTranscript(s3Key: string): Promise<Transcript>;
  /** Replaces the whole map. */
  saveSpeakerNames(id: string, names: Record<string, string>): Promise<void>;
  /** This person's jobs that are still queued or running, newest first. */
  listActiveJobs(userId: string): Promise<JobItem[]>;
  /** Takes one of today's transcription slots for this person, atomically. False when the day's slots are used up. */
  takeDailySlot(userId: string, day: string, max: number): Promise<boolean>;
  /** Creates the job; fails if the id exists. */
  createJob(job: JobItem): Promise<void>;
  /** Starts the workflow for a job (execution name = job id, so it can never run twice). */
  startWorkflow(input: WorkflowInput): Promise<void>;
  markJobFailed(jobId: string, message: string): Promise<void>;
}
