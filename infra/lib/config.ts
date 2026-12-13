/**
 * Environment-specific values come from the environment (GitHub Actions variables in CI) or CDK context,
 * never from source: no account IDs, ARNs or hosted-zone IDs are committed.
 */
export interface DomainConfig {
  hostedZoneId: string;
  zoneName: string;
  /** Where the MCP server answers, e.g. podcast.<zone> */
  mcpDomain: string;
}

export interface Source {
  env: Record<string, string | undefined>;
  context: (key: string) => unknown;
}

const str = (v: unknown): string | undefined => (v === undefined || v === null || v === '' ? undefined : String(v));

/**
 * Returns undefined when no domain is configured at all (so the app can still synthesize the parts that need
 * none). A partial or inconsistent configuration is an error: a wrong domain would replace a certificate and
 * DNS alias, so nothing is guessed.
 */
export function readDomainConfig(src: Source): DomainConfig | undefined {
  const hostedZoneId = str(src.env.HOSTED_ZONE_ID) ?? str(src.context('hostedZoneId'));
  const zoneName = str(src.env.HOSTED_ZONE_NAME) ?? str(src.context('hostedZoneName'));
  const mcpDomain = str(src.env.MCP_DOMAIN) ?? str(src.context('mcpDomain'));
  if (!hostedZoneId && !zoneName && !mcpDomain) return undefined;
  if (!hostedZoneId || !zoneName || !mcpDomain) {
    throw new Error('HOSTED_ZONE_ID, HOSTED_ZONE_NAME and MCP_DOMAIN must be set together.');
  }
  if (mcpDomain !== zoneName && !mcpDomain.endsWith(`.${zoneName}`)) {
    throw new Error(`MCP_DOMAIN (${mcpDomain}) must be inside HOSTED_ZONE_NAME (${zoneName}).`);
  }
  return { hostedZoneId, zoneName, mcpDomain };
}
