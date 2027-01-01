/** Google's Smart Device Management API (Nest cameras). Tokens are never logged. */
import { UserError } from '../../../src/errors';
import type { NestApp, NestDeps } from './deps';

const API = 'https://smartdevicemanagement.googleapis.com/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const STREAM = 'sdm.devices.commands.CameraLiveStream';
const TIMEOUT_MS = 15_000;

export const NEST_SCOPE = 'https://www.googleapis.com/auth/sdm.service';
export const authorizeUrl = (app: NestApp): string => `https://nestservices.google.com/partnerconnections/${encodeURIComponent(app.projectId)}/auth`;

/** Google no longer accepts the stored refresh token (access removed, or expired). */
export class AccessRevoked extends Error {}

export interface Tokens {
  access_token: string;
  refresh_token?: string;
}

export async function tokenCall(deps: NestDeps, app: NestApp, params: Record<string, string>): Promise<Tokens> {
  const res = await deps.fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const answer = (await res.json().catch(() => ({}))) as Partial<Tokens> & { error?: string };
  if (answer.error === 'invalid_grant') throw new AccessRevoked('Google refused the sign-in (invalid_grant)');
  if (!res.ok || !answer.access_token) throw new Error(`Google gave no access token (http ${res.status}, ${String(answer.error).slice(0, 60)})`);
  return { access_token: answer.access_token, refresh_token: answer.refresh_token };
}

async function call<T>(deps: NestDeps, token: string, path: string, body?: unknown): Promise<T> {
  const res = await deps.fetch(`${API}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const { error } = (await res.json().catch(() => ({}))) as { error?: { status?: string; message?: string } };
    throw new Error(`Nest answered ${res.status} ${error?.status ?? ''}: ${String(error?.message ?? '').slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

export interface Camera {
  /** enterprises/<project>/devices/<id> */
  id: string;
  /** The room it is in, which is what people set themselves. */
  name: string;
}

interface Device {
  name: string;
  traits?: Record<string, { supportedProtocols?: string[] } | undefined>;
  parentRelations?: { displayName?: string }[];
}

/** The cameras in these rooms that can stream over WebRTC. Also completes a new authorization, which Google requires. */
export async function findCameras(deps: NestDeps, app: NestApp, token: string, names: readonly string[]): Promise<Camera[]> {
  const { devices = [] } = await call<{ devices?: Device[] }>(deps, token, `enterprises/${encodeURIComponent(app.projectId)}/devices`);
  return devices
    .filter((d) => d.traits?.['sdm.devices.traits.CameraLiveStream']?.supportedProtocols?.includes('WEB_RTC'))
    .map((d) => ({ id: d.name, name: d.parentRelations?.[0]?.displayName ?? '' }))
    .filter((c) => names.includes(c.name));
}

export async function startStream(deps: NestDeps, token: string, camera: Camera, offerSdp: string): Promise<{ answerSdp: string; mediaSessionId: string }> {
  const r = await call<{ results?: { answerSdp?: string; mediaSessionId?: string } }>(deps, token, `${camera.id}:executeCommand`, { command: `${STREAM}.GenerateWebRtcStream`, params: { offerSdp } });
  if (!r.results?.answerSdp || !r.results.mediaSessionId) throw new Error('Nest gave no stream');
  return { answerSdp: r.results.answerSdp, mediaSessionId: r.results.mediaSessionId };
}

export const stopStream = (deps: NestDeps, token: string, camera: Camera, mediaSessionId: string): Promise<unknown> =>
  call(deps, token, `${camera.id}:executeCommand`, { command: `${STREAM}.StopWebRtcStream`, params: { mediaSessionId } });

export const notSetUp = (parameter: string): UserError => new UserError(`The server is not set up for this yet: the admin must create the SSM parameter ${parameter}.`);
