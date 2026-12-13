/**
 * Two people asking for the same new work share one run. The first claims it with a lease; the second sees the claim
 * and attaches. A run that crashes stops renewing, its lease expires, and the next request takes over.
 */
export interface WorkItem {
  artifactKey: string;
  status: 'running' | 'done' | 'failed';
  owner?: string;
  /** Epoch seconds. */
  leaseUntil?: number;
  /** Epoch seconds; DynamoDB deletes lazily, so an expired item may still be read. */
  expiresAt?: number;
}

export interface LeaseStore {
  /** Claims the work if allowed by the rules below. True when this caller now owns it. Must be atomic. */
  tryClaim(key: string, owner: string, nowSec: number, leaseUntil: number, refresh: boolean): Promise<boolean>;
  get(key: string): Promise<WorkItem | null>;
}

export type Claim =
  | { outcome: 'claimed' }
  /** Someone else is doing it; follow that run. */
  | { outcome: 'running'; owner: string; leaseUntil: number }
  /** Already done; use it. */
  | { outcome: 'done'; item: WorkItem };

export interface ClaimOptions {
  nowSec: number;
  leaseSeconds: number;
  /** Do the work again even if it is done. Never takes over a run that is still alive. */
  refresh?: boolean;
}

/**
 * Who may claim: nobody has; or the earlier run failed; or its lease ran out; or it is done but expired (DynamoDB
 * has not deleted it yet); or it is done and `refresh` is set. A live run is never taken over.
 */
export async function claimWork(store: LeaseStore, key: string, owner: string, opts: ClaimOptions): Promise<Claim> {
  const leaseUntil = opts.nowSec + opts.leaseSeconds;
  // Twice: an item can vanish between a refused claim and the read (TTL, or a failed run cleaned up).
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await store.tryClaim(key, owner, opts.nowSec, leaseUntil, opts.refresh ?? false)) return { outcome: 'claimed' };
    const item = await store.get(key);
    if (!item) continue;
    if (item.status === 'running' && (item.leaseUntil ?? 0) >= opts.nowSec) return { outcome: 'running', owner: item.owner ?? '', leaseUntil: item.leaseUntil ?? 0 };
    if (item.status === 'done' && !(item.expiresAt !== undefined && item.expiresAt < opts.nowSec)) return { outcome: 'done', item };
  }
  throw new Error('Could not claim or read the work item; try again');
}

/** True while an item may be used: not past its expiry (DynamoDB can keep expired items for a while). */
export const isLive = (item: { expiresAt?: number } | null | undefined, nowSec: number): boolean => !!item && (item.expiresAt === undefined || item.expiresAt >= nowSec);
