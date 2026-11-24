/**
 * Non-deploying delta telemetry accuracy tests:
 * test-only / docs-only / state-only commits do not rebuild web or worker
 * containers, so `get_fleet_telemetry view 'deploy'` recognizes boxes as
 * effectively current instead of claiming web boxes are mid-handover.
 */

jest.mock('../../../config/env', () => ({ __esModule: true, env: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, redis: {} }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { classifyWorkerLag, readDeployPicture, servingBuildLine } from './fleet-telemetry';
import { isNonDeployingChange } from './deploy-inputs';

describe('fleet-telemetry non-deploying delta classification', () => {
  it('marks backend test-only delta as expected + nonDeploying:true', () => {
    const v = classifyWorkerLag([
      { filename: 'backend/src/modules/crossmodel/platform/sample.test.ts' },
    ]);
    expect(v.kind).toBe('expected');
    expect(v.nonDeploying).toBe(true);
    expect(v.reason).toContain('ships in no container image');
  });

  it('does NOT mark a frontend-only change as nonDeploying (web containers rebuild)', () => {
    const v = classifyWorkerLag([{ filename: 'frontend/app/page.tsx' }]);
    expect(v.kind).toBe('expected');
    expect(v.nonDeploying).toBeUndefined();
  });

  it('servingBuildLine reports effectively current on non-deploying delta instead of false web mid-handover', () => {
    const line = servingBuildLine(
      { host: 'web-1', process: 'web', sha: '11112222', draining: false, upMin: 30 },
      { sha: '33334444' },
      { nonDeployingDelta: true },
    );
    expect(line).toContain('effectively current with main head 33334444');
    expect(line).not.toContain('mid-handover');
  });

  it('servingBuildLine keeps the real-lag web wording when nonDeployingDelta is false', () => {
    const line = servingBuildLine(
      { host: 'web-1', process: 'web', sha: '11112222', draining: false, upMin: 30 },
      { sha: '55556666' },
      { nonDeployingDelta: false },
    );
    expect(line).toContain('NOT main head 55556666');
    expect(line).toContain('mid-handover');
  });

  it('readDeployPicture reports "Effectively current with main head" when all off-head boxes have nonDeploying deltas', () => {
    const v = classifyWorkerLag([{ filename: 'backend/src/modules/crossmodel/platform/foo.test.ts' }]);
    const pic = readDeployPicture(
      { sha: '33334444' },
      [{ id: 1001, sha: '33334444', title: 'test-only commit', status: 'completed', conclusion: 'success', createdAt: '2026-11-23T22:51:47Z', updatedAt: '2026-11-23T23:07:48Z', url: 'https://example.com/runs/1001' }],
      [
        { host: 'web-1', process: 'web', sha: '11112222' },
        { host: 'web-2', process: 'web', sha: '11112222' },
      ],
      null,
      [
        { box: 'web-1/web', verdict: v },
        { box: 'web-2/web', verdict: v },
      ],
    );
    expect(pic).toContain('Effectively current with main head 33334444');
    expect(pic).not.toContain('NOT on main head:');
  });

  it('fails closed when GitHub compare is null/unavailable — never reports effectively current', () => {
    expect(isNonDeployingChange(null)).toBe(false);
    expect(isNonDeployingChange([])).toBe(false);
    const v = classifyWorkerLag(null);
    expect(v.kind).toBe('unknown');
    expect(v.nonDeploying).toBeUndefined();
    const pic = readDeployPicture(
      { sha: '33334444' },
      [],
      [{ host: 'web-1', process: 'web', sha: '11112222' }],
      null,
      [{ box: 'web-1/web', verdict: v }],
    );
    expect(pic).toContain('NOT on main head:');
    expect(pic).not.toContain('Effectively current');
  });
});
