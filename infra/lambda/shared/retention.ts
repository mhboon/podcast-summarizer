/**
 * How long each kind of shared work is kept. One place, used by the S3 lifecycle rules (in the storage stack) and by the
 * code that writes DynamoDB items with a TTL, so the two can never disagree.
 * Retention counts from creation, not from last use (see ARCHITECTURE.md, "Shared cache and retention").
 */
export const RETENTION_DAYS = {
  /** Downloaded source audio. Not needed once a transcript exists. */
  audio: 30,
  transcript: 90,
  /** Audio made by create_audio. */
  generated: 90,
  /** Job records (status, speaker names, cost metadata). Same as the transcript they point at. */
  job: 90,
} as const;

/** Source resolution (feed -> episode -> audio URL) is cached briefly: feeds change. */
export const RESOLUTION_TTL_SECONDS = 3600;

/** S3 key prefixes, one per kind. Lifecycle rules are set per prefix. */
export const PREFIX = {
  audio: 'audio/',
  transcript: 'transcripts/',
  generated: 'generated/',
  /** Scratch space for pipeline steps; always expires fast. */
  tmp: 'tmp/',
} as const;

export type RetentionKind = keyof typeof RETENTION_DAYS;

/** DynamoDB TTL value (epoch seconds) for something created at `nowMs`. */
export function expiresAt(kind: RetentionKind, nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000) + RETENTION_DAYS[kind] * 86400;
}

/** DynamoDB TTL value for a cached source resolution. */
export function resolutionExpiresAt(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000) + RESOLUTION_TTL_SECONDS;
}
