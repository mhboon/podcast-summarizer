import { captureAwsDeps } from './capture-deps';
import { capture } from './capture';

let deps: ReturnType<typeof captureAwsDeps> | undefined;

/**
 * Started by the schedule (everyone), or by garden_take_photos (one person). Both pass their time, so that a retry
 * writes the same photo and not a second one.
 */
export async function handler(event: { scheduledTime?: string; userId?: string; requestedAt?: string }): Promise<void> {
  const planned = new Date(event.requestedAt ?? event.scheduledTime ?? NaN);
  await capture((deps ??= captureAwsDeps()), Number.isNaN(planned.getTime()) ? new Date() : planned, event.userId);
}
