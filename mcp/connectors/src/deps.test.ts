/**
 * The image installs ONE node_modules from this package for every connector, so
 * this package must declare each connector's runtime dependencies with the
 * connector's own version range. A connector that adds or bumps a dependency
 * without updating mcp/connectors/package.json fails here, not at runtime.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { CONNECTORS } from './host.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = (p: string) => JSON.parse(readFileSync(path.join(ROOT, p, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
  overrides?: Record<string, string>;
  type?: string;
};

test('every connector runtime dependency is declared here with the same range', () => {
  const host = pkg('connectors');
  const problems: string[] = [];
  for (const n of CONNECTORS) {
    const c = pkg(path.join('servers', n));
    for (const [dep, range] of Object.entries(c.dependencies ?? {})) {
      if (host.dependencies?.[dep] !== range) problems.push(`mcp/servers/${n} needs ${dep}@${range}; mcp/connectors has ${host.dependencies?.[dep] ?? 'nothing'}`);
    }
    for (const [dep, range] of Object.entries(c.overrides ?? {})) {
      if (host.overrides?.[dep] !== range) problems.push(`mcp/servers/${n} overrides ${dep}@${range}; mcp/connectors has ${host.overrides?.[dep] ?? 'nothing'}`);
    }
    if (c.type !== 'module') problems.push(`mcp/servers/${n} is not an ES module package; the host imports its dist/app.js`);
  }
  assert.deepEqual(problems, []);
});

test('the Dockerfile builds and ships every connector', () => {
  const dockerfile = readFileSync(path.join(ROOT, 'connectors', 'Dockerfile'), 'utf8');
  for (const n of CONNECTORS) {
    assert.match(dockerfile, new RegExp(`servers/${n}\\b`), `mcp/servers/${n} missing from mcp/connectors/Dockerfile`);
  }
});
