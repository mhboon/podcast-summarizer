import type { CostLine, CostRecord } from './model';

/**
 * Unit prices for the per-run cost record. A versioned table in code, never fetched at runtime: the record stores
 * which table it used, so old runs stay explainable when prices change. Update it from the AWS Price List API
 * (eu-west-1) and bump `effective`.
 */
export const PRICES = {
  /** The date these numbers were read from AWS. */
  effective: '2026-12-12',
  /** Amazon Transcribe batch, per audio second ($0.36 per hour). Verified in the Price List API. */
  transcribePerSecond: 0.0001,
  /** Amazon Polly neural, per character ($16 per million). Verified in the Price List API. */
  pollyNeuralPerChar: 0.000016,
  /** Lambda x86, per GB-second and per request. Public list price, not re-read for this table. */
  lambdaPerGbSecond: 0.0000166667,
  lambdaPerRequest: 0.0000002,
  /** Step Functions standard, per state transition ($25 per million). Public list price, not re-read. */
  stepFunctionsPerTransition: 0.000025,
} as const;

export interface Usage {
  /** Seconds of audio sent to Transcribe. */
  transcribeSeconds?: number;
  /** Characters sent to Polly. */
  pollyChars?: number;
  /** Memory (GB) times seconds, summed over invocations. */
  lambdaGbSeconds?: number;
  lambdaRequests?: number;
  stateTransitions?: number;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function line(service: string, unit: string, quantity: number | undefined, unitUsd: number): CostLine | null {
  if (!quantity || quantity <= 0 || !Number.isFinite(quantity)) return null;
  return { service, unit, quantity, unitUsd, usd: round6(quantity * unitUsd) };
}

/** GB-seconds of one Lambda invocation. */
export const lambdaGbSeconds = (memoryMb: number, durationMs: number): number => (memoryMb / 1024) * (durationMs / 1000);

/**
 * The cost record of a run that did the work. It counts only what is measured per run (audio seconds, Polly
 * characters, Lambda time, state transitions). S3, DynamoDB and API requests are not metered per run and are left
 * out; the record says it is an estimate.
 */
export function buildCost(usage: Usage): CostRecord {
  const lines = [
    line('transcribe', 'audio second', usage.transcribeSeconds, PRICES.transcribePerSecond),
    line('polly-neural', 'character', usage.pollyChars, PRICES.pollyNeuralPerChar),
    line('lambda', 'GB-second', usage.lambdaGbSeconds, PRICES.lambdaPerGbSecond),
    line('lambda-requests', 'request', usage.lambdaRequests, PRICES.lambdaPerRequest),
    line('step-functions', 'state transition', usage.stateTransitions, PRICES.stepFunctionsPerTransition),
  ].filter((l): l is CostLine => l !== null);
  return { estimate: true, currency: 'USD', priceTable: PRICES.effective, cacheHit: false, lines, totalUsd: round6(lines.reduce((a, l) => a + l.usd, 0)), savedUsd: 0 };
}

/** What a request that was answered from the cache costs: nothing, and it records what it saved. */
export function cacheHitCost(original: CostRecord): CostRecord {
  return { estimate: true, currency: 'USD', priceTable: original.priceTable, cacheHit: true, lines: [], totalUsd: 0, savedUsd: original.totalUsd };
}

/** A cache hit when only the total of the original run is known (the shared transcript keeps just that). */
export function cacheHitFromTotal(originalTotalUsd: number): CostRecord {
  return { estimate: true, currency: 'USD', priceTable: PRICES.effective, cacheHit: true, lines: [], totalUsd: 0, savedUsd: round6(originalTotalUsd) };
}

/** Adds the lines of several records of one run (for example the transcription and a later step). */
export function addCosts(a: CostRecord, b: CostRecord): CostRecord {
  if (a.priceTable !== b.priceTable) throw new Error('Cost records use different price tables');
  const merged = new Map<string, CostLine>();
  for (const l of [...a.lines, ...b.lines]) {
    const k = `${l.service}|${l.unit}|${l.unitUsd}`;
    const m = merged.get(k);
    merged.set(k, m ? { ...m, quantity: m.quantity + l.quantity, usd: round6(m.usd + l.usd) } : { ...l });
  }
  const lines = [...merged.values()];
  return { ...a, cacheHit: a.cacheHit && b.cacheHit, lines, totalUsd: round6(lines.reduce((s, l) => s + l.usd, 0)), savedUsd: round6(a.savedUsd + b.savedUsd) };
}
