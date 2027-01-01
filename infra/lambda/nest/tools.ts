import { UserError } from '../../../src/errors';
import type { Ctx } from '../mcp/auth';
import type { ImageContent, TextContent, ToolDef, ToolResult } from '../mcp/protocol';
import { slug } from './capture';
import { CAMERAS, HOURS, MIDDAY_HOUR, PHOTO_DAYS, PHOTO_PREFIX, TIME_ZONE } from './config';
import type { GardenDeps } from './deps';

type PhotoResult = ToolResult<TextContent | ImageContent>;

export const MAX_PHOTOS = 10;
export const MAX_FULL = 3;
/** Base64 characters per answer. Lambda stops at 6 MB. */
export const MAX_IMAGE_CHARS = 4_500_000;
export const MAX_NOTE = 8_000;
/** Photos asked for by hand, per person per day. */
export const MAX_ROUNDS_PER_DAY = 20;
const MAX_LISTED = 300;
const DEFAULT_DAYS = 14;
/** For a review: the last week, then further back. */
const REVIEW_DAYS_AGO = [0, 1, 2, 3, 4, 5, 6, 14, 28, 56];
/** A day without a usable photo is replaced by one this close, for the dates further back. */
const NEARBY_DAYS = 3;

const SLUGS = CAMERAS.map(slug);
const PHOTO_ID = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})T([0-2]\\d[0-5]\\d)_(${SLUGS.join('|')})$`);
const WEEKLY_ID = new RegExp(`^weekly/(\\d{4}-\\d{2}-\\d{2})_(${SLUGS.join('|')})$`);

const connectUrl = () => `${process.env.MCP_BASE}/nest/connect`;
const notConnected = () => new UserError(`No cameras are connected. Ask the user to open ${connectUrl()} in a browser and turn on the cameras.`);

const str = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const camera = { type: 'string', enum: SLUGS };
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

/** Sent to the client when it connects. */
export const GARDEN_INSTRUCTIONS =
  "Garden: photos from the user's own outdoor cameras, for gardening advice. For a review: garden_list_notes first, to build on earlier advice, then garden_get_photos " +
  'with review once per camera, then save the new advice with garden_save_note. For how things look right now: garden_take_photos, wait about a minute, garden_status, then garden_get_photos. ' +
  'The cameras see the garden from above and far away: for pests or diseases, ask the user for a close-up from their phone.';

export const GARDEN_TOOLS: ToolDef[] = [
  {
    name: 'garden_status',
    description: 'Whether the cameras are connected (and the link to connect them), when photos are taken, and how the last round went per camera: kept (with the photo id), too_dark or failed.',
    inputSchema: obj({}),
    annotations: READ,
  },
  {
    name: 'garden_take_photos',
    description:
      'Takes a photo with every garden camera now. It starts in the background and takes about a minute: then call garden_status until last_round.at is the time returned here, and get the photos by id. ' +
      `In the dark no photo is kept. At most ${MAX_ROUNDS_PER_DAY} times a day; photos are also taken on a schedule, so only use this when the user wants to see the garden now.`,
    inputSchema: obj({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'garden_list_photos',
    description: `The photos there are, newest first, with their ids. Photos are kept for ${PHOTO_DAYS} days; one a week per camera is kept for good and listed under weekly (dated by the Monday of that week).`,
    inputSchema: obj({ from: str(`YYYY-MM-DD; default ${DEFAULT_DAYS} days before to`), to: str('YYYY-MM-DD; default today'), camera }),
    annotations: READ,
  },
  {
    name: 'garden_get_photos',
    description:
      `The photos themselves, as images. Either ids (at most ${MAX_PHOTOS}), or review with a camera: a midday photo of each of the last 7 days and of 2, 4 and 8 weeks ago. ` +
      `size full (1920 px instead of 1024) is for a closer look, at most ${MAX_FULL} ids.`,
    inputSchema: obj({
      ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_PHOTOS },
      review: { ...camera, description: 'The camera to review, instead of ids' },
      size: { type: 'string', enum: ['small', 'full'], description: 'Default small' },
    }),
    annotations: READ,
  },
  {
    name: 'garden_save_note',
    description: `Saves advice or an observation about the garden, for the next review to build on (at most ${MAX_NOTE} characters). Write what was seen, what was advised and what to check next time.`,
    inputSchema: obj({ text: str('The note') }, ['text']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'garden_list_notes',
    description: 'Earlier garden notes, newest first.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 10' } }),
    annotations: READ,
  },
];

export const isGardenTool = (name: string): boolean => GARDEN_TOOLS.some((t) => t.name === name);

const localDay = (ms: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: TIME_ZONE, dateStyle: 'short' }).format(ms);
const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

function date(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) !== v) throw new UserError(`${name} must be a date, YYYY-MM-DD.`);
  return v;
}

function cameraOf(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !SLUGS.includes(v)) throw new UserError(`camera must be one of: ${SLUGS.join(', ')}.`);
  return v;
}

interface Photo {
  id: string;
  camera: string;
  /** Local time: YYYY-MM-DD HH:MM */
  taken: string;
}

/** Newest first. Keys always start with this person's own prefix. */
async function photos(deps: GardenDeps, userId: string, from: string, to: string, only?: string): Promise<Photo[]> {
  const names = await deps.listPhotos(`${PHOTO_PREFIX.recent}${userId}/`, from);
  return names
    .flatMap((name) => {
      const m = PHOTO_ID.exec(name);
      return m && m[1] >= from && m[1] <= to && (!only || m[3] === only) ? [{ id: name, camera: m[3], taken: `${m[1]} ${m[2].slice(0, 2)}:${m[2].slice(2)}` }] : [];
    })
    .reverse();
}

/** The photo nearest to midday for each day wanted; further back a day close by will do. */
export function reviewIds(all: Photo[], today: string): string[] {
  const minutes = (p: Photo) => Math.abs(Number(p.taken.slice(11, 13)) * 60 + Number(p.taken.slice(14)) - MIDDAY_HOUR * 60);
  const midday = new Map<string, Photo>();
  for (const p of all) {
    const day = p.taken.slice(0, 10);
    const other = midday.get(day);
    if (!other || minutes(p) < minutes(other)) midday.set(day, p);
  }
  const ids = REVIEW_DAYS_AGO.flatMap((ago) => {
    const near = ago < 7 ? [0] : Array.from({ length: NEARBY_DAYS * 2 + 1 }, (_, i) => (i % 2 ? (i + 1) / 2 : -i / 2));
    const hit = near.map((n) => midday.get(addDays(today, n - ago))).find((p) => p);
    return hit ? [hit.id] : [];
  });
  return [...new Set(ids)];
}

function keyOf(userId: string, id: unknown): string {
  if (typeof id === 'string') {
    if (PHOTO_ID.test(id)) return `${PHOTO_PREFIX.recent}${userId}/${id}`;
    if (WEEKLY_ID.test(id)) return `${PHOTO_PREFIX.weekly}${userId}/${id.slice('weekly/'.length)}`;
  }
  throw new UserError('ids must be photo ids from garden_list_photos or garden_status.');
}

async function getPhotos(ctx: Ctx, args: Record<string, unknown>, deps: GardenDeps, now: number): Promise<PhotoResult> {
  const full = args.size === 'full';
  const review = cameraOf(args.review);
  if ((review === undefined) === (args.ids === undefined)) throw new UserError('Give either ids or review (a camera).');
  let ids: string[];
  if (review) {
    const today = localDay(now);
    ids = reviewIds(await photos(deps, ctx.userId, addDays(today, -PHOTO_DAYS), today, review), today);
    if (full) ids = ids.slice(0, MAX_FULL);
  } else {
    if (!Array.isArray(args.ids) || !args.ids.length) throw new UserError('ids must list at least one photo id.');
    ids = [...new Set(args.ids as string[])];
    const max = full ? MAX_FULL : MAX_PHOTOS;
    if (ids.length > max) throw new UserError(`At most ${max} photos per call${full ? ' in full size' : ''}.`);
  }
  const keys = ids.map((id) => keyOf(ctx.userId, id));
  const found = await Promise.all(keys.map((key) => deps.getPhoto(`${key}${full ? '' : '.small'}.jpg`)));
  const content: PhotoResult['content'] = [];
  const missing: string[] = [];
  const left: string[] = [];
  let size = 0;
  ids.forEach((id, i) => {
    const data = found[i]?.toString('base64');
    if (!data) return missing.push(id);
    if (size + data.length > MAX_IMAGE_CHARS) return left.push(id);
    size += data.length;
    return content.push({ type: 'text', text: id }, { type: 'image', data, mimeType: 'image/jpeg' });
  });
  if (!ids.length) content.push({ type: 'text', text: 'There are no photos of this camera yet.' });
  if (missing.length) content.push({ type: 'text', text: `Not found (or expired): ${missing.join(', ')}` });
  if (left.length) content.push({ type: 'text', text: `Did not fit, ask for these in another call: ${left.join(', ')}` });
  return { content, ...(size === 0 && missing.length ? { isError: true } : {}) };
}

async function call(ctx: Ctx, name: string, args: Record<string, unknown>, deps: GardenDeps, now: number): Promise<unknown> {
  switch (name) {
    case 'garden_status': {
      const connection = await deps.getConnection(ctx.userId);
      return {
        connected: !!connection,
        connect: connectUrl(),
        cameras: SLUGS,
        schedule: `${HOURS.map((h) => `${String(h).padStart(2, '0')}:00`).join(', ')} (${TIME_ZONE}); photos in the dark are not kept`,
        ...(connection ? { connected_at: connection.connectedAt, last_round: connection.lastRound ?? null } : {}),
      };
    }
    case 'garden_take_photos': {
      if (!(await deps.getConnection(ctx.userId))) throw notConnected();
      if (!(await deps.takeDailySlot(ctx.userId, new Date(now).toISOString().slice(0, 10), MAX_ROUNDS_PER_DAY))) throw new UserError(`At most ${MAX_ROUNDS_PER_DAY} times a day. Use the photos of today (garden_list_photos).`);
      const at = new Date(now).toISOString();
      await deps.startRound(ctx.userId, at);
      return { started: true, at, next: 'Wait about a minute, then call garden_status until last_round.at is this time.' };
    }
    case 'garden_list_photos': {
      const only = cameraOf(args.camera);
      const to = date(args, 'to') ?? localDay(now);
      const from = date(args, 'from') ?? addDays(to, -DEFAULT_DAYS);
      if (from > to) throw new UserError('from is after to.');
      const [recent, kept] = await Promise.all([photos(deps, ctx.userId, from, to, only), deps.listPhotos(`${PHOTO_PREFIX.weekly}${ctx.userId}/`, from)]);
      const weekly = kept.map((n) => `weekly/${n}`).filter((id) => {
        const m = WEEKLY_ID.exec(id);
        return m && m[1] >= from && m[1] <= to && (!only || m[2] === only);
      });
      return { from, to, photos: recent.slice(0, MAX_LISTED), weekly: weekly.reverse().slice(0, MAX_LISTED), ...(recent.length > MAX_LISTED || weekly.length > MAX_LISTED ? { note: 'There are more: ask for a shorter period.' } : {}) };
    }
    case 'garden_save_note': {
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!text) throw new UserError('text is required.');
      if (text.length > MAX_NOTE) throw new UserError(`A note can have at most ${MAX_NOTE} characters.`);
      const createdAt = new Date(now).toISOString();
      await deps.putNote({ userId: ctx.userId, createdAt, text });
      return { saved: true, created_at: createdAt };
    }
    case 'garden_list_notes': {
      const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit as number, 1), 50) : 10;
      return { notes: (await deps.listNotes(ctx.userId, limit)).map((n) => ({ created_at: n.createdAt, text: n.text })) };
    }
    default:
      throw new UserError('Unknown tool');
  }
}

export async function runGardenTool(ctx: Ctx, name: string, args: Record<string, unknown>, deps: GardenDeps, now = Date.now()): Promise<PhotoResult> {
  const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });
  try {
    if (name === 'garden_get_photos') return await getPhotos(ctx, args, deps, now);
    return text(JSON.stringify(await call(ctx, name, args, deps, now)));
  } catch (e) {
    if (e instanceof UserError) return text(e.message, true);
    console.error('garden tool failed', name, e instanceof Error ? e.name : 'unknown error');
    return text('Something went wrong with the garden photos. Try again.', true);
  }
}
