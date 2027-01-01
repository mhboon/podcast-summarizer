import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stateless signed tokens: `<base64url json>.<base64url hmac>`. The purpose is mixed into the
 * signature, so a token made for one use (a client id, a consent request, a sign-in state) is
 * worthless for another.
 */
export type Purpose = 'client' | 'request' | 'state' | 'spotify-login' | 'spotify-state' | 'garmin-login' | 'garmin-form' | 'nest-login' | 'nest-state';

const b64 = (b: Buffer) => b.toString('base64url');
const mac = (purpose: Purpose, key: Buffer, body: string) => createHmac('sha256', key).update(`${purpose}.${body}`).digest();

export function sign(purpose: Purpose, key: Buffer, payload: Record<string, unknown>): string {
  const body = b64(Buffer.from(JSON.stringify(payload)));
  return `${body}.${b64(mac(purpose, key, body))}`;
}

/** The payload, or null for anything that was not signed by us for this purpose. */
export function verify(purpose: Purpose, key: Buffer, token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string' || token.length > 8000) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[\w-]+$/.test(parts[0]) || !/^[\w-]+$/.test(parts[1])) return null;
  const given = Buffer.from(parts[1], 'base64url');
  const want = mac(purpose, key, parts[0]);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** True while `exp` (epoch seconds) is in the future. */
export const notExpired = (payload: Record<string, unknown>, now = Date.now()): boolean =>
  typeof payload.exp === 'number' && payload.exp * 1000 > now;
