import { captureAwsDeps } from './capture-deps';
import { capture } from './capture';

let deps: ReturnType<typeof captureAwsDeps> | undefined;

/** Started by the schedule, which passes its planned time: a retry then writes the same photo, not a second one. */
export async function handler(event: { scheduledTime?: string }): Promise<void> {
  const planned = new Date(event?.scheduledTime ?? NaN);
  await capture((deps ??= captureAwsDeps()), Number.isNaN(planned.getTime()) ? new Date() : planned);
}
