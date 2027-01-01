import { AccessRevoked, findCameras, startStream, stopStream, tokenCall, type Camera } from './client';
import { CAMERAS, MIDDAY_HOUR, PHOTO_PREFIX, TIME_ZONE } from './config';
import type { CaptureDeps, NestApp, NestConnection, Picture, Round } from './deps';

/** Below these a photo is no use for looking at plants: too dark, or the grey picture of night vision. */
const MIN_BRIGHTNESS = 35;
const MIN_SATURATION = 3;
export const tooDark = (p: Pick<Picture, 'brightness' | 'saturation'>): boolean => p.brightness < MIN_BRIGHTNESS || p.saturation < MIN_SATURATION;

export const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Object keys without `.jpg`, in local time so they read like the schedule. */
export function photoKeys(userId: string, camera: string, at: Date, timeZone = TIME_ZONE): { recent: string; weekly?: string } {
  // sv-SE writes 2027-01-31 13:00
  const [day, time] = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(at).split(' ');
  const recent = `${PHOTO_PREFIX.recent}${userId}/${day}T${time.replace(':', '')}_${slug(camera)}`;
  if (Number(time.slice(0, 2)) !== MIDDAY_HOUR) return { recent };
  const monday = new Date(`${day}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return { recent, weekly: `${PHOTO_PREFIX.weekly}${userId}/${monday.toISOString().slice(0, 10)}_${slug(camera)}` };
}

/** The photo's name, or null when it was too dark to keep. */
async function photograph(deps: CaptureDeps, token: string, userId: string, camera: Camera, at: Date, scheduled: boolean): Promise<string | null> {
  let session: string | undefined;
  let picture: Picture;
  try {
    picture = await deps.takePicture(async (offerSdp) => {
      const stream = await startStream(deps, token, camera, offerSdp);
      session = stream.mediaSessionId;
      return stream.answerSdp;
    });
  } finally {
    // It would end by itself after five minutes.
    if (session) await stopStream(deps, token, camera, session).catch((e: unknown) => console.warn('stream not stopped', camera.name, e instanceof Error ? e.message : ''));
  }
  const info = { camera: camera.name, brightness: picture.brightness, saturation: picture.saturation, bytes: picture.full.length };
  if (tooDark(picture)) {
    console.log('too dark, not kept', JSON.stringify(info));
    return null;
  }
  const { recent, weekly } = photoKeys(userId, camera.name, at);
  await Promise.all([deps.putPhoto(`${recent}.jpg`, picture.full), deps.putPhoto(`${recent}.small.jpg`, picture.small)]);
  // The first good midday photo of the week stays. Only from the schedule, so that every week is the same time of day.
  if (weekly && scheduled) await Promise.all([deps.putPhoto(`${weekly}.jpg`, picture.full, true), deps.putPhoto(`${weekly}.small.jpg`, picture.small, true)]);
  console.log('photo kept', JSON.stringify(info));
  return recent.slice(recent.lastIndexOf('/') + 1);
}

async function forPerson(deps: CaptureDeps, app: NestApp, connection: NestConnection, at: Date, scheduled: boolean): Promise<number> {
  const refresh = await deps.open(connection.userId, connection.sealed);
  let token: string;
  try {
    token = (await tokenCall(deps, app, { grant_type: 'refresh_token', refresh_token: refresh })).access_token;
  } catch (e) {
    if (e instanceof AccessRevoked) await deps.deleteConnection(connection); // trying again will not help; they must connect again
    throw e;
  }
  const cameras = await findCameras(deps, app, token, CAMERAS);
  const missing = CAMERAS.filter((name) => !cameras.some((c) => c.name === name));
  if (missing.length) console.warn('cameras not shared or renamed:', missing.join(', '));
  const round: Round = { at: at.toISOString(), cameras: missing.map((name) => ({ camera: slug(name), result: 'not_shared' })) };
  // One at a time: two video streams at once compete for the same bandwidth.
  for (const camera of cameras) {
    try {
      const photo = await photograph(deps, token, connection.userId, camera, at, scheduled);
      round.cameras.push({ camera: slug(camera.name), ...(photo ? { result: 'kept', photo } : { result: 'too_dark' }) });
    } catch (e) {
      round.cameras.push({ camera: slug(camera.name), result: 'failed' });
      console.error('no photo', camera.name, e instanceof Error ? e.message : 'unknown error');
    }
  }
  await deps.putRound(connection, round);
  return round.cameras.filter((c) => c.result === 'failed').length;
}

/** One round: every camera of everyone who connected, or of one person who asked (`only`). Fails at the end if anything failed, so Lambda tries once more. */
export async function capture(deps: CaptureDeps, at: Date, only?: string): Promise<void> {
  const connections = (await deps.listConnections()).filter((c) => only === undefined || c.userId === only);
  if (!connections.length) return console.log('nobody has connected a camera');
  const app = await deps.app();
  let failed = 0;
  for (const connection of connections) {
    failed += await forPerson(deps, app, connection, at, only === undefined).catch(async (e: unknown) => {
      console.error('connection failed', e instanceof Error ? e.message : 'unknown error');
      // So that whoever asked does not keep waiting. A connection that was removed stays removed.
      if (!(e instanceof AccessRevoked)) {
        await deps.putRound(connection, { at: at.toISOString(), cameras: CAMERAS.map((name) => ({ camera: slug(name), result: 'failed' })) }).catch(() => console.error('round not recorded'));
      }
      return 1;
    });
  }
  if (failed) throw new Error(`${failed} photo(s) or connection(s) failed; see the lines above`);
}
