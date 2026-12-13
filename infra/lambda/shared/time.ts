import { parseStamp } from '../../../src/types';

/** "1:55:40", "55:40" or seconds as text, to seconds; null when it is none of these. */
export function parseSeconds(raw: string): number | null {
  const v = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : /^\d{1,2}(:\d{1,2}){1,2}$/.test(raw) ? parseStamp(raw) : NaN;
  return Number.isFinite(v) ? v : null;
}
