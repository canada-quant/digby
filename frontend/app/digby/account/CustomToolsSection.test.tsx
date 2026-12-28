import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
vi.mock('@/lib/api-client', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }), useServerInsertedHTML: vi.fn() }));
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import { CustomToolCard } from './CustomToolsSection';
import type { CustomTool } from '@/lib/api/custom-tools';

const sampleTool: CustomTool = {
  id: 'ct-1',
  name: 'Sunday Quote',
  slug: 'sunday_quote',
  exposedName: 'ctool_sunday_quote',
  description: 'Fetch live market quote over HTTPS',
  kind: 'http',
  inputSchema: { type: 'object', properties: { symbol: { type: 'string' } } },
  readOnly: true,
  machineWrites: false,
  enabled: true,
  revision: 1,
  http: {
    method: 'GET',
    baseUrl: 'https://api.example.test',
    pathTemplate: '/v1/quote/{{symbol}}',
    query: {},
    headers: {},
    authHeader: 'X-API-KEY',
    hasAuth: true,
    authPreview: '••••7890',
    authCredentialRef: null,
    secretHeaders: [],
    bodyTemplate: null,
    responsePath: 'data.price',
    timeoutMs: 15_000,
  },
  lastTestOk: true,
  lastTestAt: '2026-12-27T12:00:00Z',
  lastTestError: null,
  callsOk: 3,
  callsFailed: 0,
  lastCallAt: '2026-12-27T12:05:00Z',
  createdAt: '2026-12-27T11:00:00Z',
  updatedAt: '2026-12-27T12:00:00Z',
};

describe('CustomToolCard', () => {
  it('renders HTTP custom tool metadata and masked token preview in en-CA and fr-CA', () => {
    const en = renderToStaticMarkup(
      <LocaleProvider locale="en-CA" messages={localeMessages('en-CA')}>
        <CustomToolCard tool={sampleTool} />
      </LocaleProvider>,
    );
    expect(en).toContain('Sunday Quote');
    expect(en).toContain('ctool_sunday_quote');
    expect(en).toContain('HTTP API');
    expect(en).toContain('••••7890');
    expect(en).toContain('Tested');

    const fr = renderToStaticMarkup(
      <LocaleProvider locale="fr-CA" messages={localeMessages('fr-CA')}>
        <CustomToolCard tool={sampleTool} />
      </LocaleProvider>,
    );
    expect(fr).toContain('API HTTP');
    expect(fr).toContain('Testé');
  });
});
