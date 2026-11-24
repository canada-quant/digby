/**
 * x-mcp gateway URL isolation.
 *
 * The shipped default was `process.env.BRIGHTDATA_MCP_URL || 'https://mcp.
 * digby.ai/mcp'` — UNCONDITIONAL. The standing isolation rule is that a
 * self-hosted / edge instance never resolves a production Digby target by
 * fallback (backend `platform/instance-targets.ts` hard-fails on it; the
 * backend's own gateway tier gates `MCP_DIGBY_URL` the same way). x-mcp was
 * the one remaining surface that did not.
 *
 * These tests exercise the REAL exported resolver, not a replica of it.
 *
 * Run: npm test (tsx --test src/*.test.ts)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isProdInstance,
  resolveBrightdataMcpUrl,
  scrapeFailureReason,
} from './brightdata-client.js';

const CLOUD = 'https://mcp.digby.ai/mcp';

test('prod (unset / empty / "prod") keeps the historical cloud default', () => {
  // Backward compatibility: every historical deployment has DIGBY_INSTANCE
  // unset, so the production endpoint MUST remain the default there.
  assert.equal(resolveBrightdataMcpUrl({}), CLOUD);
  assert.equal(resolveBrightdataMcpUrl({ DIGBY_INSTANCE: '' }), CLOUD);
  assert.equal(resolveBrightdataMcpUrl({ DIGBY_INSTANCE: '   ' }), CLOUD);
  assert.equal(resolveBrightdataMcpUrl({ DIGBY_INSTANCE: 'prod' }), CLOUD);
  // Normalisation: case and surrounding space must not flip the boundary.
  assert.equal(resolveBrightdataMcpUrl({ DIGBY_INSTANCE: ' PROD ' }), CLOUD);
});

test('a NON-prod instance NEVER resolves the production gateway (the fix)', () => {
  for (const kind of ['selfhost', 'edge', 'staging', 'dev', 'SELFHOST']) {
    assert.equal(
      resolveBrightdataMcpUrl({ DIGBY_INSTANCE: kind }),
      '',
      `instance kind ${kind} must not resolve a production target`,
    );
  }
});

test('an explicit BRIGHTDATA_MCP_URL always wins, on any instance', () => {
  const local = 'http://brightdata-mcp:8000/mcp';
  assert.equal(resolveBrightdataMcpUrl({ BRIGHTDATA_MCP_URL: local }), local);
  assert.equal(resolveBrightdataMcpUrl({ DIGBY_INSTANCE: 'selfhost', BRIGHTDATA_MCP_URL: local }), local);
  assert.equal(resolveBrightdataMcpUrl({ DIGBY_INSTANCE: 'prod', BRIGHTDATA_MCP_URL: local }), local);
  // An empty/whitespace override is NOT an override — it must not become a
  // way to smuggle the cloud default onto a self-host.
  assert.equal(resolveBrightdataMcpUrl({ DIGBY_INSTANCE: 'selfhost', BRIGHTDATA_MCP_URL: '  ' }), '');
});

test('isProdInstance matches the backend rule exactly', () => {
  assert.equal(isProdInstance({}), true);
  assert.equal(isProdInstance({ DIGBY_INSTANCE: 'prod' }), true);
  assert.equal(isProdInstance({ DIGBY_INSTANCE: 'selfhost' }), false);
  assert.equal(isProdInstance({ DIGBY_INSTANCE: 'edge' }), false);
});

test('the unset-URL state is classified as a configuration failure, not content', () => {
  // The observable failure shape: a downstream caller must be able to tell
  // "this instance has no gateway" from "the gateway returned nothing", so the
  // read degrades honestly instead of looking like empty X content.
  const env = { DIGBY_INSTANCE: 'selfhost' } as NodeJS.ProcessEnv;
  assert.equal(resolveBrightdataMcpUrl(env), '');

  const reason = scrapeFailureReason(
    'Bright Data MCP gateway not configured for this instance (BRIGHTDATA_MCP_URL) — cannot fetch X content. ',
  );
  assert.equal(reason, 'gateway URL not configured for this instance');
});