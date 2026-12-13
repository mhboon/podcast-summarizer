import type { Transcript } from '../../../src/types';
import type { AudioArtifact, JobItem, TranscriptArtifact } from '../shared/model';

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
  getAudioArtifact(key: string): Promise<AudioArtifact | null>;
  /** Whether the stored source audio of an episode is still there (it is kept 30 days). */
  sourceAudioExists(s3Key: string): Promise<boolean>;
  /** Takes the work for this audio atomically. Returns the item that now exists: ours when claimed, the other run's when not. */
  claimAudio(item: AudioArtifact, staleBefore: number): Promise<{ claimed: boolean; item: AudioArtifact }>;
  /** Starts the audio Lambda without waiting for it. */
  startAudio(key: string): Promise<void>;
  markAudioFailed(key: string, message: string): Promise<void>;
  /** A short-lived https link to download a generated file. */
  audioLink(s3Key: string, filename: string, seconds: number): Promise<string>;
}
