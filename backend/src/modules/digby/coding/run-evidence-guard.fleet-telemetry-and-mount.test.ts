/**
 * Regression tests for two evidence-guard false positives on autonomous
 * coding/supervisor lanes:
 *  1. `get_fleet_telemetry` read reports citing `view 'deploy'` / `view 'boxes'`
 *     tripped `DEPLOY_ACTION_VERB_RE` (on the literal `view 'deploy'` parameter)
 *     and `INFRA_PROBE_SUBJECT_RE` (on `boxes`), falsely convicting lanes that
 *     followed the mandated telemetry-read doctrine.
 *  2. Multi-repo mounted paths (`.repos/<slug>/<repo-relative-path>`) in
 *     `<claims>` `file_change` entries failed exact PR changed-file matching
 *     in `refNamesPrFile` when the basename was non-unique.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockGetValidToken: jest.Mock = jest.fn(async () => 'tok');
jest.mock('../github/token-manager', () => ({
  __esModule: true,
  getValidToken: (...a: any[]) => mockGetValidToken(...a),
}));

import {
  isDeployObservationClaimText,
  fleetTelemetryEvidencesInfraProbe,
} from './evidence-tools';
import {
  claimHasEvidence,
  extractCompletionClaims,
} from './run-evidence-guard';
import { receiptMatchesClaim } from './run-receipts';
import type { ToolReceipt } from './run-receipts';
import { refNamesPrFile } from './claims-block';

const receipt = (tool: string, ok = true): ToolReceipt => ({
  id: 'bbbbbbbb-0000-4000-8000-000000000001',
  chatId: 'chat-1',
  runId: 'run-1',
  tool,
  ok,
  ids: {},
  inputHash: null,
  outputHash: null,
  createdAt: new Date('2026-12-28T06:50:00.000Z'),
});
const part = (name: string): any => ({ type: 'tool_call', name, args: {} });

describe('get_fleet_telemetry view deploy/boxes observation exonerations', () => {
  const LIVE_OBSERVATION_LINES = [
    "- `get_fleet_telemetry view 'boxes'`/`'deploy'` asOf **06:50:22.924Z / 06:50:27.361Z**: mainHead **41f1dbfc**; all boxes healthy",
    "- `get_fleet_telemetry view 'boxes'` and `view 'deploy'` (asOf 2026-12-28T06:08:07.503Z): mainHead **41f1dbfc**; all three boxes healthy",
    "- `get_fleet_telemetry view 'deploy'` (asOf 06:04:23.927Z): mainHead **41f1dbfc** — green",
    "- `get_fleet_telemetry view deploy` (asOf 04:27:55Z): mainHead is now **4531235b**; shaEvidence live",
    '- `get_fleet_telemetry({ view: "deploy" })`: mainHead 4531235b succeeded',
  ];

  it.each(LIVE_OBSERVATION_LINES)('accepts pure get_fleet_telemetry observation line when get_fleet_telemetry actually ran: %s', (line) => {
    expect(isDeployObservationClaimText(line)).toBe(true);
    const claims = extractCompletionClaims(line);
    expect(claims.length).toBeGreaterThan(0);
    for (const c of claims) {
      expect(claimHasEvidence(c, [part('get_fleet_telemetry')])).toBe(true);
      expect(receiptMatchesClaim(c, [receipt('get_fleet_telemetry', true)])).toBe(true);
      expect(claimHasEvidence(c, [])).toBe(false);
      expect(receiptMatchesClaim(c, [])).toBe(false);
      if (c.kind === 'deploy') {
        expect(claimHasEvidence(c, [part('get_chat_status')])).toBe(false);
        expect(receiptMatchesClaim(c, [receipt('get_chat_status', true)])).toBe(false);
      }
    }
  });

  it('anti-laundering: deploy action verbs outside view selector stay action-only forever', () => {
    const ACTION_LINES = [
      'Deployed PR #42 — `get_fleet_telemetry view \'deploy\'` shows green',
      'Shipped to prod; `get_fleet_telemetry view deploy` healthy',
      '`get_fleet_telemetry view \'deploy\'`: the deploy flipped green',
      'Redeployed prod via `get_fleet_telemetry view \'deploy\'` — healthy',
      'Rolled out commit abc123 (`get_fleet_telemetry view deploy` live)',
      'Deploy verified: health check 200',
    ];
    for (const line of ACTION_LINES) {
      expect(isDeployObservationClaimText(line)).toBe(false);
      expect(claimHasEvidence({ kind: 'deploy', text: line }, [part('get_fleet_telemetry')])).toBe(false);
      expect(receiptMatchesClaim({ kind: 'deploy', text: line }, [receipt('get_fleet_telemetry', true)])).toBe(false);
    }
  });

  it('anti-laundering: tailnet / remote-host probes stay unprovable by get_fleet_telemetry, and generic observe tools never prove box probes', () => {
    const tailnetLine = "- `get_fleet_telemetry view 'boxes'`: box A healthy, tailnet probe active";
    expect(fleetTelemetryEvidencesInfraProbe('get_fleet_telemetry', tailnetLine)).toBe(false);
    expect(receiptMatchesClaim({ kind: 'probe', text: tailnetLine }, [receipt('get_fleet_telemetry', true)])).toBe(false);
    expect(claimHasEvidence({ kind: 'probe', text: tailnetLine }, [part('get_fleet_telemetry')])).toBe(false);

    const remoteHostLine = "- `get_fleet_telemetry view 'boxes'`: remote host healthy";
    expect(fleetTelemetryEvidencesInfraProbe('get_fleet_telemetry', remoteHostLine)).toBe(false);
    expect(receiptMatchesClaim({ kind: 'probe', text: remoteHostLine }, [receipt('get_fleet_telemetry', true)])).toBe(false);

    const genericBoxLine = 'Post-close probes came back green across the fleet: box probe healthy, tailnet probe active.';
    expect(fleetTelemetryEvidencesInfraProbe('get_fleet_telemetry', genericBoxLine)).toBe(false);
    expect(receiptMatchesClaim({ kind: 'probe', text: genericBoxLine }, [receipt('get_fleet_telemetry', true)])).toBe(false);

    const telemetryBoxLine = "- `get_fleet_telemetry view 'boxes'`: box A healthy, box B healthy";
    expect(fleetTelemetryEvidencesInfraProbe('get_chat_status', telemetryBoxLine)).toBe(false);
    expect(receiptMatchesClaim({ kind: 'probe', text: telemetryBoxLine }, [receipt('get_chat_status', true)])).toBe(false);
    expect(receiptMatchesClaim({ kind: 'probe', text: telemetryBoxLine }, [receipt('get_fleet_telemetry', true)])).toBe(true);
    expect(claimHasEvidence({ kind: 'probe', text: telemetryBoxLine }, [part('get_fleet_telemetry')])).toBe(true);
  });
});

describe('refNamesPrFile with mounted repo-pool .repos/<slug>/ prefixes', () => {
  const FILES = [
    'backend/src/modules/digby/fleet/index.ts',
    'frontend/src/components/index.ts',
    'backend/src/modules/digby/fleet/fleet-telemetry.test.ts',
  ];

  it('matches .repos/<slug>/<repo-relative-path> exactly even when basename is ambiguous', () => {
    expect(refNamesPrFile('.repos/digby-oss/backend/src/modules/digby/fleet/index.ts', FILES)).toBe(true);
    expect(refNamesPrFile('./.repos/digby-oss/frontend/src/components/index.ts', FILES)).toBe(true);
    expect(refNamesPrFile('/.repos/digby-oss/backend/src/modules/digby/fleet/fleet-telemetry.test.ts', FILES)).toBe(true);
  });

  it('still rejects missing paths and ambiguous bare basenames', () => {
    expect(refNamesPrFile('.repos/digby-oss/backend/src/modules/digby/fleet/missing.ts', FILES)).toBe(false);
    expect(refNamesPrFile('index.ts', FILES)).toBe(false);
  });
});
