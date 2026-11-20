/**
 * ENG-17 — Admin → Settings → Training data, and Account → Profile → Training
 * data. The pure views render every state in node (react-dom/server, the
 * ObservabilitySection.test.tsx idiom); the API client hits the admin / me
 * routes; the pure helpers (form → request, exclusions, coverage, the default
 * and status lines); and the source pins (mounted under Admin → Settings and
 * Profile, never for a child account).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

vi.mock('@/lib/api-client', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import apiClient from '@/lib/api-client';
import {
  coverageRows, defaultLine, exclusionRows, formatBytes, myStatusLine, trainingDataApi, TRAINING_DATA_HELP,
  type ExportStats, type TrainingDataOverview,
} from '@/lib/api/training-data';
import { TrainingDataView, defaultForm, exportRequestOf } from './TrainingDataSection';
import { TrainingDataPrivacyView } from './TrainingDataPrivacySection';

const readSrc = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const mockGet = apiClient.get as unknown as ReturnType<typeof vi.fn>;
const mockPut = apiClient.put as unknown as ReturnType<typeof vi.fn>;
const mockPost = apiClient.post as unknown as ReturnType<typeof vi.fn>;

const stats = (over: Partial<ExportStats> = {}): ExportStats => ({
  candidates: 8, exported: 3, byKind: { coding: 1, chat: 2, browser: 1 },
  excluded: { kid: 1, ghost: 2, opted_out: 1, not_opted_in: 0 },
  labelCoverage: { outcome: 3, check: 1, guard: 2, feedback: 2, approval: 1, budget: 0, eval: 3 },
  labelCounts: { outcome: 3, check: 8, guard: 5, feedback: 2, approval: 2, budget: 0, eval: 7 },
  rewardMean: 0.4021, rewardBuckets: { neg: 0, lowNeg: 1, lowPos: 0, pos: 2, none: 0 }, steps: 40, bytes: 20_480,
  redaction: { secrets: 3, pii: 4, truncated: 1 }, ...over,
});
function overview(over: { config?: Partial<TrainingDataOverview['config']>; consent?: Partial<TrainingDataOverview['consent']>; exports?: TrainingDataOverview['exports'] } = {}): TrainingDataOverview {
  return {
    config: { enabled: false, userDefault: 'auto', piiRedaction: true, includeSystemPrompt: false, toolResultMaxChars: 8000, textMaxChars: 32000, argsMaxChars: 8000, historyTurns: 6, capture: { enabled: false, retentionDays: 30, maxMb: 2048 }, ...over.config },
    consent: { adultUsers: 3, multiUser: true, defaultIncluded: false, optedIn: 1, optedOut: 1, ...over.consent },
    capture: { cursors: {}, lastRunAt: null, lastLines: 0, totalLines: 0, files: 0, bytes: 0, host: null, lastError: null },
    storage: { host: 'digby-backend', dir: '/app/training-data' },
    exports: over.exports ?? [],
  };
}
const render = (props: Partial<Parameters<typeof TrainingDataView>[0]>) => renderToStaticMarkup(createElement(TrainingDataView, { overview: null, loading: false, error: false, form: defaultForm(), ...props }));

beforeEach(() => { mockGet.mockReset(); mockPut.mockReset(); mockPost.mockReset(); });

describe('Admin → Training data — states', () => {
  it('loading and error', () => {
    expect(render({ loading: true })).toContain('data-testid="training-data-loading"');
    expect(render({ error: true })).toContain('Could not load the training data settings.');
  });

  it('off (the default): the switch, the default line for a multi-user instance, PII on, no export form, the guide link', () => {
    const html = render({ overview: overview() });
    expect(html).toContain('data-testid="training-data-state"');
    expect(html).toContain('>Off<');
    expect(html).toContain('data-testid="training-data-enabled"');
    expect(html).toContain('only those who opt in are included');
    expect(html).toContain('3 account(s) · 1 opted in · 1 opted out');
    expect(html).toContain('Digby Kids accounts and ghost chats are never exported.');
    expect(html).toContain('Redact e-mails and phone numbers');
    expect(html).not.toContain('data-testid="training-data-export-form"');
    expect(html).toContain(`href="${TRAINING_DATA_HELP}"`);
    expect(html).toContain('/app/training-data');
  });

  it('on: the export form, the latest export\'s stats (exclusions, coverage), the export list with download / delete', () => {
    const html = render({
      overview: overview({
        config: { enabled: true, capture: { enabled: true, retentionDays: 30, maxMb: 2048 } },
        exports: [
          { id: 'tx_0123456789abcdef', status: 'done', filters: { since: '2026-11-01T00:00:00.000Z', until: '2026-11-20T00:00:00.000Z', kinds: ['coding'], minReward: null, hasChecks: false, model: null, role: null, limit: null }, stats: stats(), fileBytes: 4096, host: 'digby-backend', createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), error: null },
          { id: 'tx_fedcba9876543210', status: 'running', filters: { since: '2026-11-01T00:00:00.000Z', until: '2026-11-20T00:00:00.000Z', kinds: ['chat'], minReward: null, hasChecks: false, model: null, role: null, limit: null }, stats: null, fileBytes: null, host: 'digby-backend', createdAt: new Date().toISOString(), finishedAt: null, error: null },
        ],
      }),
    });
    expect(html).toContain('>On<');
    expect(html).toContain('data-testid="training-data-export-form"');
    expect(html).toContain('data-testid="training-data-preview"');
    expect(html).toContain('Latest export');
    expect(html).toContain('2 ghost chat · 1 Digby Kids · 1 opted out');
    expect(html).not.toContain('not opted in');
    expect(html).toContain('data-testid="training-data-coverage"');
    expect(html).toContain('33%');
    expect(html).toContain('mean reward 0.40');
    expect(html.match(/aria-label="Download export"/g)).toHaveLength(1);
    expect(html.match(/aria-label="Delete export"/g)).toHaveLength(1);
  });

  it('a preview wins over the latest export', () => {
    const html = render({ overview: overview({ config: { enabled: true } }), preview: stats({ exported: 7, candidates: 9 }) });
    expect(html).toContain('>Preview<');
    expect(html).toContain('>7</span> of 9 run(s)');
  });
});

describe('pure helpers', () => {
  it('the form becomes the API body: empty fields dropped, min reward clamped', () => {
    const f = { ...defaultForm(), since: '2026-11-01', until: '2026-11-20', kinds: ['coding' as const], minReward: '3', hasChecks: true, model: ' glm ', role: '' };
    expect(exportRequestOf(f)).toEqual({ since: '2026-11-01', until: '2026-11-20', kinds: ['coding'], minReward: 1, hasChecks: true, model: 'glm' });
    expect(exportRequestOf({ ...f, minReward: '', hasChecks: false, model: '' })).toEqual({ since: '2026-11-01', until: '2026-11-20', kinds: ['coding'] });
  });

  it('exclusions largest first, coverage in percent, bytes, the default and status lines', () => {
    expect(exclusionRows(stats()).map((r) => r.label)).toEqual(['ghost chat', 'Digby Kids', 'opted out']);
    expect(coverageRows(stats()).find((r) => r.source === 'outcome')).toEqual({ source: 'outcome', runs: 3, percent: 100 });
    expect(coverageRows(null)).toEqual([]);
    expect([formatBytes(512), formatBytes(2048), formatBytes(null)]).toEqual(['512 B', '2.0 KB', '—']);
    expect(defaultLine({ userDefault: 'auto' }, { multiUser: false, defaultIncluded: true })).toContain('one person');
    expect(defaultLine({ userDefault: 'include' }, { multiUser: true, defaultIncluded: true })).toBe('Everyone is included unless they opt out.');
    expect(myStatusLine({ choice: null, included: false, reason: 'not_opted_in', instanceEnabled: true, defaultIncluded: false, piiRedaction: true })).toBe('Your runs are left out until you opt in.');
    expect(myStatusLine({ choice: 'in', included: true, instanceEnabled: true, defaultIncluded: false, piiRedaction: true })).toBe('Your runs are included (you opted in).');
    expect(myStatusLine({ choice: 'in', included: false, reason: 'instance_off', instanceEnabled: false, defaultIncluded: false, piiRedaction: true })).toContain('export is off');
  });
});

describe('API client', () => {
  it('hits the admin and per-person routes', async () => {
    mockGet.mockResolvedValue({ data: { data: overview() } });
    await trainingDataApi.overview();
    expect(mockGet).toHaveBeenCalledWith('/crossmodel/admin/training-data');
    mockPut.mockResolvedValue({ data: { data: overview().config } });
    await trainingDataApi.saveConfig({ enabled: true });
    expect(mockPut).toHaveBeenCalledWith('/crossmodel/admin/training-data/config', { enabled: true });
    mockPost.mockResolvedValue({ data: { data: { stats: stats(), limit: 2000 } } });
    await trainingDataApi.preview({ since: '2026-11-01' });
    expect(mockPost).toHaveBeenCalledWith('/crossmodel/admin/training-data/stats', { since: '2026-11-01' });
    mockPut.mockResolvedValue({ data: { data: { choice: 'out' } } });
    await trainingDataApi.setMine('out');
    expect(mockPut).toHaveBeenLastCalledWith('/crossmodel/training-data/me', { choice: 'out' });
  });

  it('download surfaces the server\'s own error', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'This export was written on box-c' }), { status: 409 }));
    await expect(trainingDataApi.download('tx_0123456789abcdef', fetchImpl as unknown as typeof fetch)).rejects.toThrow('This export was written on box-c');
    expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toContain('/crossmodel/admin/training-data/exports/tx_0123456789abcdef/download');
  });
});

describe('Account → Profile → Training data', () => {
  const view = (props: Partial<Parameters<typeof TrainingDataPrivacyView>[0]>) => renderToStaticMarkup(createElement(TrainingDataPrivacyView, { me: null, error: false, ...props }));
  it('the three choices with the active one checked, and the status line', () => {
    const html = view({ me: { choice: 'out', included: false, reason: 'opted_out', instanceEnabled: true, defaultIncluded: false, piiRedaction: true } });
    expect(html).toContain('Include my runs');
    expect(html).toContain('Use the instance default');
    expect(html).toMatch(/aria-checked="true"[^>]*>Leave my runs out/);
    expect(html).toContain('Your runs are left out (you opted out).');
    expect(html).toContain('e-mail addresses and phone numbers are masked');
    expect(view({ error: true })).toContain('Could not load your training data choice.');
  });
});

describe('source pins', () => {
  it('the admin card sits under Admin → Settings; the personal choice under Profile, never for a child account', () => {
    const admin = readSrc('./AdminTab.tsx');
    expect(admin).toContain("import { TrainingDataSection } from './TrainingDataSection';");
    expect(admin).toContain('<TrainingDataSection />');
    const profile = readSrc('./ProfileTab.tsx');
    expect(profile).toContain('{!isChild && <TrainingDataPrivacySection />}');
  });
});
