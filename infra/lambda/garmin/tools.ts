import { UserError } from '../../../src/errors';
import type { Ctx } from '../mcp/auth';
import type { ToolDef, ToolResult } from '../mcp/protocol';
import { connectUrl, garminFor, KEY_PAGE, KeyRefused, NotConnected, RateLimited, type Get } from './client';
import type { GarminDeps } from './deps';

export const MAX_RANGE_DAYS = 92;
export const MAX_SINGLE_DAYS = 7;
/** Longer lists (second-by-second readings) are left out unless asked for. */
const MAX_LIST = 100;
export const MAX_RESULT_CHARS = 150_000;
/** No new Garmin call is started after this long: the request ends at 25 s and one call may take 10. */
export const TIME_BUDGET_MS = 12_000;

/** Metrics Garmin answers for a whole date range in one call. */
const RANGE: Record<string, (get: Get, from: string, to: string) => Promise<unknown>> = {
  summary: (get, startDate, endDate) => get('/usersummary-service/v2/dailysummaries', { startDate, endDate }),
  steps: (get, a, b) => get(`/usersummary-service/stats/steps/daily/${a}/${b}`),
  stress: (get, a, b) => get(`/usersummary-service/stats/stress/daily/${a}/${b}`),
  hydration: (get, a, b) => get(`/usersummary-service/stats/hydration/daily/${a}/${b}`),
  sleep_summary: (get, startDate, endDate) => get('/sleep-service/sleep/dailySleepSummariesByDate', { startDate, endDate }),
  hrv_summary: (get, a, b) => get(`/hrv-service/hrv/daily/${a}/${b}`),
  body_battery: (get, startDate, endDate) => get('/wellness-service/wellness/bodyBattery/reports/daily', { startDate, endDate }),
  vo2max: (get, a, b) => get(`/metrics-service/metrics/maxmet/daily/${a}/${b}`),
  weight: (get, a, b) => get(`/weight-service/weight/range/${a}/${b}`, { includeAll: 'true' }),
  wellness_activities: (get, a, b) => get(`/wellnessactivity-service/activity/summary/range/${a}/${b}`),
};

/** Metrics Garmin answers one day at a time. */
const SINGLE: Record<string, (get: Get, date: string) => Promise<unknown>> = {
  sleep: (get, date) => get('/sleep-service/sleep/dailySleep', { date }),
  hrv: (get, d) => get(`/hrv-service/hrv/${d}`),
  heart_rate: (get, date) => get('/wellness-service/wellness/dailyHeartRate', { date }),
  spo2: (get, d) => get(`/wellness-service/wellness/daily/spo2acclimation/${d}`),
  fitness_age: (get, d) => get(`/fitnessage-service/fitnessage/v2/${d}`),
  food_log: (get, d) => get(`/nutrition-service/food/logs/${d}`),
};

const PROFILE: Record<string, string> = {
  settings: '/userprofile-service/userprofile/settings',
  heart_rate_zones: '/biometric-service/heartRateZones/v2',
  activity_types: '/activity-service/activity/activityTypes/simple',
};

const str = (description: string) => ({ type: 'string', description });
const bool = (description: string) => ({ type: 'boolean', description });
const int = (minimum: number, maximum: number | undefined, description: string) => ({ type: 'integer', minimum, ...(maximum ? { maximum } : {}), description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const DETAIL = bool(`Also return lists longer than ${MAX_LIST} items (the individual readings). Default false`);

/** Sent to the client when it connects. */
export const GARMIN_INSTRUCTIONS =
  "Garmin: the user's own activity and health data, read only. Work in batches: put all the metrics you need in one garmin_daily call. " +
  'For trends use the range metrics, which cover weeks; ask single-day metrics only for the days that need a closer look. ' +
  'Never ask the user for their Garmin API key: it is entered on the connect page only.';

export const GARMIN_TOOLS: ToolDef[] = [
  {
    name: 'garmin_status',
    description: "Whether the user's Garmin account is connected, and the link where they enter their API key themselves.",
    inputSchema: obj({}),
    annotations: READ,
  },
  {
    name: 'garmin_disconnect',
    description: 'Deletes the stored Garmin API key. Confirm with the user first.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'garmin_activities',
    description: 'Searches recorded activities (summaries), newest first.',
    inputSchema: obj({
      start_date: str('YYYY-MM-DD'),
      end_date: str('YYYY-MM-DD'),
      type: str('Activity type key, e.g. running or cycling (see garmin_profile activity_types)'),
      start: int(0, undefined, 'How many to skip; default 0'),
      limit: int(1, 100, 'Default 20'),
    }),
    annotations: READ,
  },
  {
    name: 'garmin_activity',
    description: 'The details of one activity, optionally with its workout.',
    inputSchema: obj({ id: str('Activity id from garmin_activities'), workouts: bool('The workouts linked to it instead of its details'), detail: DETAIL }, ['id']),
    annotations: READ,
  },
  {
    name: 'garmin_daily',
    description:
      `Daily health and fitness data, several metrics in one call. Range metrics (up to ${MAX_RANGE_DAYS} days): ${Object.keys(RANGE).join(', ')}. ` +
      `Single-day metrics (asking for one limits the call to ${MAX_SINGLE_DAYS} days): ${Object.keys(SINGLE).join(', ')}. ` +
      'What did not fit is listed in not_fetched: ask for it in another call.',
    inputSchema: obj(
      { metrics: { type: 'array', items: { type: 'string', enum: [...Object.keys(RANGE), ...Object.keys(SINGLE)] }, minItems: 1 }, start_date: str('YYYY-MM-DD'), end_date: str('YYYY-MM-DD; default start_date'), detail: DETAIL },
      ['metrics', 'start_date']
    ),
    annotations: READ,
  },
  {
    name: 'garmin_profile',
    description: 'Profile settings, heart rate zones, or the list of activity types.',
    inputSchema: obj({ what: { type: 'string', enum: Object.keys(PROFILE) } }, ['what']),
    annotations: READ,
  },
];

export const isGarminTool = (name: string): boolean => GARMIN_TOOLS.some((t) => t.name === name);

function date(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) !== v) throw new UserError(`${name} must be a date, YYYY-MM-DD.`);
  return v;
}

function days(from: string, to: string, max: number): string[] {
  const start = Date.parse(from);
  const n = (Date.parse(to) - start) / 86_400_000 + 1;
  if (n < 1) throw new UserError('end_date is before start_date.');
  if (n > max) throw new UserError(`At most ${max} days per call for this metric; split the range.`);
  return Array.from({ length: n }, (_, i) => new Date(start + i * 86_400_000).toISOString().slice(0, 10));
}

const trim = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.length > MAX_LIST
      ? `${v.length} items left out; pass detail: true with a single day or activity to get them`
      : v.map(trim)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x)]))
      : v;

/** Several metrics, one after another, as far as time and size allow. */
async function daily(ctx: Ctx, args: Record<string, unknown>, deps: GarminDeps): Promise<unknown> {
  const now = deps.now ?? Date.now;
  const deadline = now() + TIME_BUDGET_MS;
  const metrics = Array.isArray(args.metrics) ? [...new Set(args.metrics.map(String))] : [];
  if (!metrics.length) throw new UserError('metrics must list at least one metric.');
  const unknown = metrics.find((m) => !Object.hasOwn(RANGE, m) && !Object.hasOwn(SINGLE, m));
  if (unknown !== undefined) throw new UserError(`Unknown metric: ${unknown.slice(0, 40)}.`);
  const from = date(args, 'start_date');
  if (!from) throw new UserError('start_date is required.');
  const to = date(args, 'end_date') ?? from;
  const wanted = days(from, to, metrics.some((m) => Object.hasOwn(SINGLE, m)) ? MAX_SINGLE_DAYS : MAX_RANGE_DAYS);
  const shape = (v: unknown) => (args.detail === true ? v : trim(v));

  const get = await garminFor(deps, ctx.userId);
  const calls: { metric: string; day?: string; run: () => Promise<unknown> }[] = metrics.flatMap((metric) =>
    Object.hasOwn(RANGE, metric)
      ? [{ metric, run: () => RANGE[metric](get, from, to) }]
      : wanted.map((day) => ({ metric, day, run: () => SINGLE[metric](get, day) }))
  );
  const out: Record<string, unknown> = {};
  let size = 0;
  let done = 0;
  for (const { metric, day, run } of calls) {
    if (done && now() >= deadline) break;
    let value: unknown;
    let limited = false;
    try {
      value = shape(await run());
    } catch (e) {
      // Without a working key nothing else will work either.
      if (e instanceof KeyRefused || e instanceof NotConnected) throw e;
      limited = e instanceof RateLimited;
      value = { error: e instanceof UserError ? e.message : 'Garmin did not answer.' };
    }
    const length = JSON.stringify(value ?? null).length;
    if (done && size + length > MAX_RESULT_CHARS - 10_000) break;
    size += length;
    done++;
    if (day === undefined) out[metric] = value;
    else ((out[metric] ??= {}) as Record<string, unknown>)[day] = value;
    if (limited) break;
  }
  const rest = calls.slice(done).map(({ metric, day }) => (day ? `${metric} ${day}` : metric));
  if (rest.length) out.not_fetched = rest;
  return out;
}

async function call(ctx: Ctx, name: string, args: Record<string, unknown>, deps: GarminDeps): Promise<unknown> {
  switch (name) {
    case 'garmin_status': {
      const record = await deps.getKey(ctx.userId);
      return { connected: !!record, ...(record ? { connectedAt: record.connectedAt } : {}), connect: connectUrl(), createKeyAt: KEY_PAGE };
    }
    case 'garmin_disconnect':
      await deps.deleteKey(ctx.userId);
      return { connected: false, note: `The stored key is deleted. To end it at Garmin too, delete it at ${KEY_PAGE}.` };
    case 'garmin_activities': {
      const type = args.type;
      if (type !== undefined && (typeof type !== 'string' || !/^\w{1,60}$/.test(type))) throw new UserError('type must be an activity type key.');
      const int = (v: unknown, fallback: number, max: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? Math.min(v, max) : fallback);
      const query = { startDate: date(args, 'start_date'), endDate: date(args, 'end_date'), activityType: type as string | undefined, start: int(args.start, 0, 100_000), limit: int(args.limit, 20, 100) || 20 };
      const get = await garminFor(deps, ctx.userId);
      return trim(await get('/activitylist-service/activities/search/activities', query));
    }
    case 'garmin_activity': {
      const id = String(args.id ?? '');
      if (!/^[1-9]\d{0,19}$/.test(id)) throw new UserError('id must be an activity id (digits).');
      const get = await garminFor(deps, ctx.userId);
      const found = await get(`/activity-service/activity/${id}${args.workouts === true ? '/workouts' : ''}`);
      return args.detail === true ? found : trim(found);
    }
    case 'garmin_daily':
      return daily(ctx, args, deps);
    case 'garmin_profile': {
      const what = String(args.what);
      if (!Object.hasOwn(PROFILE, what)) throw new UserError('Unknown value for what.');
      return (await garminFor(deps, ctx.userId))(PROFILE[what]);
    }
    default:
      throw new UserError('Unknown tool');
  }
}

export async function runGarminTool(ctx: Ctx, name: string, args: Record<string, unknown>, deps: GarminDeps): Promise<ToolResult> {
  const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });
  try {
    const out = JSON.stringify(await call(ctx, name, args, deps));
    if (out.length > MAX_RESULT_CHARS) return text('The answer is too large. Ask for fewer days or activities, or leave out detail.', true);
    return text(out);
  } catch (e) {
    if (e instanceof UserError) return text(e.message, true);
    // The name only: a message could repeat a header.
    console.error('garmin tool failed', name, e instanceof Error ? e.name : 'unknown error');
    return text('Something went wrong reading Garmin. Try again.', true);
  }
}
