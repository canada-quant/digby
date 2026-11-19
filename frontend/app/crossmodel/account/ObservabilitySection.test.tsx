/**
 * Admin → Jobs → Observability (roadmap SEC-6) — the read-only telemetry
 * export status card. The pure view renders every state in node
 * (react-dom/server, the help-markdown.test.tsx idiom): loading, error, the
 * empty "export is off" state, running, failing and sovereign-refused. Plus
 * the repo's source-level pins: the client only GETs the admin endpoint, and
 * the card is mounted under Admin → Jobs.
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
import { observabilityApi, exporterState, signalsLine, type ObservabilityStatus } from '@/lib/api/observability';
import { ObservabilityStatusView, OBSERVABILITY_HELP } from './ObservabilitySection';

const readSrc = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const SECTION = readSrc('./ObservabilitySection.tsx');
const ADMIN_TAB = readSrc('./AdminTab.tsx');
const CLIENT = readSrc('../../../lib/api/observability.ts');
const mockGet = apiClient.get as unknown as ReturnType<typeof vi.fn>;

const signal = { queued: 0, dropped: 0, exported: 0, lastOkAt: null, lastErrorAt: null, lastError: null };
function status(over: { otlp?: Partial<ObservabilityStatus['otlp']>; langfuse?: Partial<ObservabilityStatus['langfuse']> } = {}): ObservabilityStatus {
  return {
    serviceName: 'digby-backend',
    modelProfile: 'sovereign',
    otlp: {
      configured: false, enabled: false, endpointHost: null, refusedReason: null,
      signals: { traces: true, metrics: true, logs: true }, sampleRatio: 1, exportUserIds: false,
      lastExportOkAt: null, lastExportErrorAt: null, lastError: null, queueDepth: 0, dropped: 0,
      perSignal: { traces: signal, metrics: signal, logs: signal },
      ...over.otlp,
    },
    langfuse: {
      configured: false, enabled: false, host: null, refusedReason: null, captureContent: false,
      lastExportOkAt: null, lastExportErrorAt: null, lastError: null, queueDepth: 0, dropped: 0,
      ...over.langfuse,
    },
  };
}
const render = (props: Parameters<typeof ObservabilityStatusView>[0]) => renderToStaticMarkup(createElement(ObservabilityStatusView, props));

beforeEach(() => { mockGet.mockReset(); });

describe('ObservabilitySection — states', () => {
  it('loading: a spinner, nothing else yet', () => {
    const html = render({ status: null, loading: true, error: false });
    expect(html).toContain('data-testid="observability-loading"');
    expect(html).not.toContain('observability-otlp');
  });

  it('error: an explicit message', () => {
    const html = render({ status: null, loading: false, error: true });
    expect(html).toContain('data-testid="observability-error"');
    expect(html).toContain('Could not load the telemetry export status.');
  });

  it('empty: nothing configured says export is off and links the guide', () => {
    const html = render({ status: status(), loading: false, error: false });
    expect(html).toContain('data-testid="observability-empty"');
    expect(html).toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(html).toContain(`href="${OBSERVABILITY_HELP}"`);
    expect(html.match(/>Off</g)?.length).toBe(2);
    expect(html).not.toContain('observability-otlp-host');
  });

  it('running: endpoint host, signals, last export, queue, dropped; Langfuse content capture shown', () => {
    const html = render({
      status: status({
        otlp: { configured: true, enabled: true, endpointHost: 'otel-collector:4318', signals: { traces: true, metrics: true, logs: false }, sampleRatio: 0.1, lastExportOkAt: new Date(Date.now() - 5_000).toISOString(), queueDepth: 7, dropped: 3 },
        langfuse: { configured: true, enabled: true, host: 'langfuse-web:3000', captureContent: true },
      }),
      loading: false, error: false,
    });
    expect(html).toContain('>Exporting<');
    expect(html).toContain('otel-collector:4318');
    expect(html).toContain('traces · metrics');
    expect(html).toContain('0.1');
    expect(html).toContain('just now');
    expect(html).toMatch(/Queue depth<\/span><span[^>]*>7</);
    expect(html).toMatch(/Dropped<\/span><span[^>]*>3</);
    expect(html).toContain('on — never for ghost chats or kid accounts');
    expect(html).not.toContain('observability-empty');
  });

  it('failing: the most recent attempt failed → Failing badge + the short reason', () => {
    const ok = new Date(Date.now() - 10 * 60_000).toISOString();
    const bad = new Date(Date.now() - 60_000).toISOString();
    const html = render({ status: status({ otlp: { configured: true, enabled: true, endpointHost: 'c:4318', lastExportOkAt: ok, lastExportErrorAt: bad, lastError: 'HTTP 503' } }), loading: false, error: false });
    expect(html).toContain('>Failing<');
    expect(html).toContain('HTTP 503');
  });

  it('refused under the sovereign profile: the reason is shown, the badge says Refused', () => {
    const html = render({ status: status({ otlp: { configured: true, enabled: false, endpointHost: 'otlp.saas.example.com', refusedReason: 'otlp.saas.example.com is not on this operator\'s network' } }), loading: false, error: false });
    expect(html).toContain('>Refused<');
    expect(html).toContain('data-testid="observability-otlp-refused"');
  });
});

describe('pure helpers', () => {
  it('exporterState', () => {
    const base = { configured: true, enabled: true, refusedReason: null, lastExportOkAt: null, lastExportErrorAt: null };
    expect(exporterState({ ...base, configured: false })).toBe('off');
    expect(exporterState({ ...base, enabled: false, refusedReason: 'x' })).toBe('refused');
    expect(exporterState(base)).toBe('running');
    expect(exporterState({ ...base, lastExportOkAt: '2026-11-19T10:00:00Z', lastExportErrorAt: '2026-11-19T09:00:00Z' })).toBe('running');
    expect(exporterState({ ...base, lastExportOkAt: '2026-11-19T09:00:00Z', lastExportErrorAt: '2026-11-19T10:00:00Z' })).toBe('failing');
  });

  it('signalsLine', () => {
    expect(signalsLine({ traces: true, metrics: true, logs: true })).toBe('traces · metrics · logs');
    expect(signalsLine({ traces: false, metrics: false, logs: false })).toBe('no signals');
  });
});

describe('API client + placement (source pins)', () => {
  it('reads the admin endpoint and never writes', async () => {
    mockGet.mockResolvedValueOnce({ data: status() });
    const s = await observabilityApi.status();
    expect(mockGet).toHaveBeenCalledWith('/crossmodel/admin/observability/status');
    expect(s.serviceName).toBe('digby-backend');
    expect(CLIENT).not.toMatch(/apiClient\.(post|put|patch|delete)/);
  });

  it('is mounted under the Admin "Jobs" section, labelled read-only', () => {
    expect(ADMIN_TAB).toContain("import { ObservabilitySection } from './ObservabilitySection';");
    expect(ADMIN_TAB).toContain("{section === 'jobs' && <div className=\"mt-4\"><ObservabilitySection /></div>}");
    expect(SECTION).toContain('<Badge variant="outline">read-only</Badge>');
  });
});
