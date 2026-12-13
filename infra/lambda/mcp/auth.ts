import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { CognitoJwtVerifier } from 'aws-jwt-verify';

/** The one Cognito group whose members may use the service. Everyone else who can sign in is refused. */
export const MEMBERS_GROUP = 'Members';

export interface Ctx {
  userId: string;
  email: string;
}

/** True only when the groups claim is a list that contains the Members group (exact, case-sensitive). */
export function isMember(groups: unknown): boolean {
  return Array.isArray(groups) && groups.includes(MEMBERS_GROUP);
}

export function bearerToken(header: string | undefined): string | null {
  const m = header ? /^Bearer\s+([\w.~+/=-]+)$/i.exec(header.trim()) : null;
  return m ? m[1] : null;
}

const cognito = new CognitoIdentityProviderClient({});
let verifier: ReturnType<typeof CognitoJwtVerifier.create> | undefined;

const cache = new Map<string, { ctx: Ctx; until: number }>();

/**
 * Who this access token is for, or null. The token must be a valid access token that Cognito issued to the
 * MCP client (not another client of the pool), the person must be in the Members group, and the account
 * must still be enabled.
 */
export async function ctxFromToken(token: string): Promise<Ctx | null> {
  const userPoolId = process.env.USER_POOL_ID;
  const clientId = process.env.MCP_CLIENT_ID;
  if (!userPoolId || !clientId) throw new Error('Missing USER_POOL_ID or MCP_CLIENT_ID');
  verifier ??= CognitoJwtVerifier.create({ userPoolId, tokenUse: 'access', clientId });
  let claims;
  try {
    claims = await verifier.verify(token);
  } catch {
    return null;
  }
  if (!isMember(claims['cognito:groups'])) return null;
  const hit = cache.get(claims.sub);
  if (hit && hit.until > Date.now()) return hit.ctx;

  // The access token has no e-mail address: look the account up (this also catches disabled accounts).
  let email: string | undefined;
  try {
    const u = await cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: String(claims.username) }));
    if (u.Enabled === false) return null;
    email = u.UserAttributes?.find((a) => a.Name === 'email')?.Value;
  } catch {
    return null;
  }
  if (!email) return null;
  const ctx: Ctx = { userId: claims.sub, email: email.toLowerCase() };
  cache.set(claims.sub, { ctx, until: Date.now() + 5 * 60_000 });
  return ctx;
}
