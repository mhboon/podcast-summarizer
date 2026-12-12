import type { Transcript } from '../types';

export interface TranscribeOptions {
  /** ISO 639-1, e.g. "nl". Omit to auto-detect. */
  language?: string;
  /** Text file with names/vocabulary, passed as initial prompt and hotwords. */
  initialPromptFile?: string;
  onProgress?: (fraction: number) => void;
}

/** A pluggable transcription engine (faster-whisper now, Amazon Transcribe later). */
export interface TranscriptionEngine {
  readonly name: string;
  /** Identifies the settings that change the output; part of the transcript cache key. */
  cacheTag(opts: TranscribeOptions): string;
  transcribe(audioPath: string, opts: TranscribeOptions): Promise<Transcript>;
}
