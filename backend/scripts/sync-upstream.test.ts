/**
 * Runs scripts/selfhost/sync-upstream.test.sh as part of the required
 * `backend · jest` CI check so the self-host fork sync / upstream PR helper is
 * exercised automatically on every PR without requiring workflow-file edits.
 */
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

describe('scripts/selfhost/sync-upstream.sh', () => {
  it('passes its full hermetic shell test suite', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const testScript = path.join(repoRoot, 'scripts', 'selfhost', 'sync-upstream.test.sh');
    const res = spawnSync('bash', [testScript], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (res.status !== 0) {
      throw new Error(`sync-upstream.test.sh failed (rc=${res.status}):\n${res.stdout}\n${res.stderr}`);
    }
    expect(res.stdout).toMatch(/\b0 failed\b/);
  }, 120_000);
});
