import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDomainConfig, type Source } from '../lib/config';

const src = (env: Record<string, string>, ctx: Record<string, unknown> = {}): Source => ({ env, context: (k) => ctx[k] });

test('no domain settings means no domain config (not an error)', () => {
  assert.equal(readDomainConfig(src({})), undefined);
});

test('all three settings give a config', () => {
  const c = readDomainConfig(src({ HOSTED_ZONE_ID: 'Z1', HOSTED_ZONE_NAME: 'example.org', MCP_DOMAIN: 'podcast.example.org' }));
  assert.deepEqual(c, { hostedZoneId: 'Z1', zoneName: 'example.org', mcpDomain: 'podcast.example.org' });
});

test('values may come from CDK context', () => {
  const c = readDomainConfig(src({}, { hostedZoneId: 'Z1', hostedZoneName: 'example.org', mcpDomain: 'example.org' }));
  assert.equal(c?.mcpDomain, 'example.org');
});

test('a partial configuration is an error', () => {
  assert.throws(() => readDomainConfig(src({ HOSTED_ZONE_ID: 'Z1' })), /must be set together/);
  assert.throws(() => readDomainConfig(src({ MCP_DOMAIN: 'podcast.example.org' })), /must be set together/);
});

test('the MCP domain must be inside the zone', () => {
  assert.throws(
    () => readDomainConfig(src({ HOSTED_ZONE_ID: 'Z1', HOSTED_ZONE_NAME: 'example.org', MCP_DOMAIN: 'podcast.evil.com' })),
    /must be inside/
  );
  assert.throws(
    () => readDomainConfig(src({ HOSTED_ZONE_ID: 'Z1', HOSTED_ZONE_NAME: 'example.org', MCP_DOMAIN: 'notexample.org' })),
    /must be inside/
  );
});

test('empty strings count as unset', () => {
  assert.equal(readDomainConfig(src({ HOSTED_ZONE_ID: '', HOSTED_ZONE_NAME: '', MCP_DOMAIN: '' })), undefined);
});

test('the sign-in seed is passed on when set', () => {
  const c = readDomainConfig(src({ HOSTED_ZONE_ID: 'Z1', HOSTED_ZONE_NAME: 'example.org', MCP_DOMAIN: 'mcp.tools.example.org', AUTH_DOMAIN_SEED: 'podcast.example.org' }));
  assert.equal(c?.authDomainSeed, 'podcast.example.org');
});
