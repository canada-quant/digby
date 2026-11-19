/**
 * CHAT-6 — the web-search provider selector (Account → Admin → Settings → Web
 * search). Node-environment vitest: the SSR markup of the presentational
 * pieces + the pure helpers, and source pins for the WebSearchSection wiring
 * (the repo's idiom for effectful account components).
 *
 * Pins:
 *  1. All four providers render as a radiogroup; the ACTIVE one carries the
 *     "active" badge, the shown one is aria-checked, hosted vs self-hosted is
 *     labelled; a status from a pre-CHAT-6 backend reads Bright Data active.
 *  2. Keys are write-only: the panel shows "set ••••1234" / "not set" / the
 *     unreadable state — never a stored value; the input is a password field.
 *  3. Switching is explicit: "Use <provider> for web search" is offered only
 *     when the provider is configured and not already active; the active one
 *     cannot be cleared from its panel.
 *  4. The privacy line says where queries go — and that MODEL_PROFILE=sovereign
 *     does not cover search providers.
 *  5. The save bodies the panel sends (SearXNG baseUrl / Brave / Kagi key,
 *     activeProvider) and the section wiring.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import type { WebSearchConfigStatus, WebSearchTestResult } from '@/lib/api/crossmodel';
import {
  AltProviderPanel,
  SEARCH_PROVIDER_OPTIONS,
  WebSearchProviderPicker,
  activeProviderOf,
  buildProviderSaveInput,
  describeProviderPrivacy,
  describeTestResult,
  providerConfigured,
} from './WebSearchProviderPanel';

const readSrc = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const SECTION = readSrc('./WebSearchSection.tsx');
const API = readSrc('../../../lib/api/crossmodel.ts');

// Mirrors the backend's empty row: `readable` is false ONLY for a stored key that no longer decrypts.
const alt = (over: Record<string, unknown> = {}) => ({
  configured: false, baseUrl: null, keyPreview: null, readable: true, active: false, updatedAt: null, updatedBy: null, ...over,
});

function status(over: Partial<WebSearchConfigStatus> = {}): WebSearchConfigStatus {
  return {
    provider: 'brightdata', storeConfigured: false, storeEnabled: false, storeReadable: false, storePreview: null,
    zone: null, enabled: false, source: null, envPrecedence: false, updatedAt: null, updatedBy: null,
    resolvedZone: null, resolvedSerpZone: null, serpZoneType: null, serpZoneVerified: null, activeSerpZones: [],
    serpZone: null, zoneVerified: null, zoneProbeError: null, activeZones: [], zoneError: null,
    browserZone: null, resolvedBrowserZone: null, browserZoneType: null, activeBrowserZones: [],
    activeProvider: 'brightdata', activeProviderProblem: null,
    providers: { searxng: alt(), brave: alt(), kagi: alt() } as any,
    providerError: null, activeProviderHosted: true, sovereignProfile: false,
    ...over,
  };
}

const picker = (props: Parameters<typeof WebSearchProviderPicker>[0]) => renderToStaticMarkup(createElement(WebSearchProviderPicker, props));
const panel = (props: Partial<Parameters<typeof AltProviderPanel>[0]> & { id: Parameters<typeof AltProviderPanel>[0]['id'] }) =>
  renderToStaticMarkup(createElement(AltProviderPanel, {
    status: status(), draft: '', saving: false, testing: false, testResult: null,
    onDraft: () => {}, onSave: () => {}, onClear: () => {}, onActivate: () => {}, onTest: () => {},
    ...props,
  }));

describe('1. the provider selector', () => {
  it('renders all four providers as radios, the active one badged, the shown one aria-checked', () => {
    const html = picker({
      status: status({ activeProvider: 'searxng', providers: { searxng: alt({ configured: true, baseUrl: 'http://searxng:8080', active: true }), brave: alt(), kagi: alt() } as any }),
      selected: 'brave',
      onSelect: () => {},
    });
    expect(html).toContain('role="radiogroup"');
    for (const p of SEARCH_PROVIDER_OPTIONS) expect(html).toContain(`data-provider="${p.id}"`);
    expect((html.match(/role="radio"/g) || []).length).toBe(4);
    expect(html).toContain('data-testid="provider-active-searxng"');
    expect(html).not.toContain('data-testid="provider-active-brightdata"');
    expect(html).toMatch(/aria-checked="true"[^>]*data-provider="brave"/);
    expect(html).toContain('self-hosted');
    expect(html).toContain('hosted');
  });

  it('a status from a pre-CHAT-6 backend (no activeProvider) reads Bright Data active', () => {
    const legacy = status();
    delete (legacy as any).activeProvider;
    delete (legacy as any).providers;
    expect(activeProviderOf(legacy)).toBe('brightdata');
    expect(picker({ status: legacy, selected: 'brightdata', onSelect: () => {} })).toContain('data-testid="provider-active-brightdata"');
    expect(providerConfigured(legacy, 'brave')).toBe(false);
  });

  it('configured state: Bright Data from its resolved source; SearXNG/Brave/Kagi from their rows', () => {
    expect(providerConfigured(status({ source: 'env' }), 'brightdata')).toBe(true);
    expect(providerConfigured(status({ source: null }), 'brightdata')).toBe(false);
    expect(providerConfigured(status({ providers: { searxng: alt(), brave: alt({ configured: true }), kagi: alt() } as any }), 'brave')).toBe(true);
  });
});

describe('2. keys are write-only', () => {
  it('a stored Brave key shows only "set ••••1234" and the input is a password field', () => {
    const html = panel({ id: 'brave', status: status({ providers: { searxng: alt(), brave: alt({ configured: true, readable: true, keyPreview: '••••1234' }), kagi: alt() } as any }) });
    expect(html).toContain('set ••••1234');
    expect(html).toContain('type="password"');
    expect(html).toMatch(/autocomplete="off"/i);
    // the preview is the ONLY trace of the key in the markup
    expect(html).not.toMatch(/value="[^"]+"/);
  });

  it('no key → "not set"; an undecryptable key → "unreadable — re-enter it"', () => {
    expect(panel({ id: 'kagi' })).toContain('not set');
    const html = panel({ id: 'kagi', status: status({ providers: { searxng: alt(), brave: alt(), kagi: alt({ configured: false, readable: false }) } as any }) });
    expect(html).toContain('unreadable — re-enter it');
  });

  it('SearXNG shows its base URL (not a secret) and names the JSON-format requirement', () => {
    const html = panel({ id: 'searxng', status: status({ providers: { searxng: alt({ configured: true, baseUrl: 'http://searxng:8080' }), brave: alt(), kagi: alt() } as any }) });
    expect(html).toContain('http://searxng:8080');
    expect(html).toContain('formats: [html, json]');
    expect(html).toContain('settings.yml');
    expect(html).toContain('type="url"');
  });
});

describe('3. switching is explicit', () => {
  it('"Use … for web search" is offered (enabled) only for a configured, inactive provider', () => {
    const configured = status({ providers: { searxng: alt(), brave: alt({ configured: true, keyPreview: '••••9999', readable: true }), kagi: alt() } as any });
    const html = panel({ id: 'brave', status: configured });
    expect(html).toContain('data-testid="web-search-activate-brave"');
    expect(html).toContain('Use Brave Search for web search');
    expect(html).not.toMatch(/disabled=""[^>]*data-testid="web-search-activate-brave"/);
    // unconfigured → the button is disabled
    expect(panel({ id: 'kagi' })).toMatch(/disabled=""[^>]*data-testid="web-search-activate-kagi"/);
  });

  it('the ACTIVE provider shows "active", no activate button, and no Clear (select another first)', () => {
    const html = panel({ id: 'searxng', status: status({ activeProvider: 'searxng', providers: { searxng: alt({ configured: true, baseUrl: 'http://s', active: true }), brave: alt(), kagi: alt() } as any }) });
    expect(html).not.toContain('data-testid="web-search-activate-searxng"');
    expect(html).toContain('select another provider first');
    expect(html).not.toContain('>Clear<');
  });

  it('a test result for THIS provider renders; a stale one for another provider does not', () => {
    const r: WebSearchTestResult = { provider: 'kagi', ok: true, count: 2, sample: [{ title: 'T', url: 'https://t.example/' }], error: null, code: null, ms: 321 };
    expect(panel({ id: 'kagi', testResult: r })).toContain('data-testid="web-search-test-result"');
    expect(panel({ id: 'brave', testResult: r })).not.toContain('data-testid="web-search-test-result"');
    expect(describeTestResult(r)).toBe('Kagi answered in 321 ms with 2 results.');
    expect(describeTestResult({ ...r, ok: false, count: 0, sample: [], code: 'auth', error: 'Kagi rejected the API token (HTTP 401).' }))
      .toBe('Kagi test failed (auth): Kagi rejected the API token (HTTP 401).');
  });
});

describe('4. where the queries go', () => {
  it('SearXNG: no third party', () => {
    expect(describeProviderPrivacy('searxng', true)).toMatch(/only to the SearXNG instance you run/);
  });

  it('a hosted provider is named; under sovereign the admin is told the profile does NOT cover search', () => {
    expect(describeProviderPrivacy('brave', false)).toBe('Search queries are sent to Brave Search, a third-party hosted service.');
    const s = describeProviderPrivacy('kagi', true);
    expect(s).toContain('MODEL_PROFILE=sovereign');
    expect(s).toContain('only blocks hosted MODEL APIs');
    expect(s).toContain('Choose SearXNG');
  });
});

describe('5. save bodies + section wiring', () => {
  it('buildProviderSaveInput maps each draft to its provider block, null when empty', () => {
    expect(buildProviderSaveInput('searxng', ' http://searxng:8080 ')).toEqual({ searxng: { baseUrl: 'http://searxng:8080' } });
    expect(buildProviderSaveInput('brave', 'BSA123')).toEqual({ brave: { apiKey: 'BSA123' } });
    expect(buildProviderSaveInput('kagi', 'kg')).toEqual({ kagi: { apiKey: 'kg' } });
    expect(buildProviderSaveInput('kagi', '   ')).toBeNull();
  });

  it('WebSearchSection renders the picker, the privacy line, the provider problem/error banners and the alt panel', () => {
    expect(SECTION).toContain('<WebSearchProviderPicker');
    expect(SECTION).toContain('data-testid="web-search-privacy-note"');
    expect(SECTION).toContain('data-testid="web-search-provider-problem"');
    expect(SECTION).toContain('data-testid="web-search-provider-error"');
    expect(SECTION).toContain('<AltProviderPanel');
    expect(SECTION).toContain("onActivate={() => void save({ activeProvider: viewProvider })}");
    // the panel opens on the ACTIVE provider
    expect(SECTION).toContain('setViewProvider(activeProviderOf(s));');
    // Bright Data can be re-selected and tested from its own panel
    expect(SECTION).toContain("save({ activeProvider: 'brightdata' })");
    expect(SECTION).toContain("runTest('brightdata')");
  });

  it('the API client carries the provider fields and the test route', () => {
    expect(API).toContain("export type WebSearchProviderId = 'brightdata' | 'searxng' | 'brave' | 'kagi';");
    expect(API).toContain('activeProvider?: WebSearchProviderId;');
    expect(API).toContain("'/crossmodel/admin/web-search-config/test'");
    expect(API).toContain('keyPreview: string | null;');
  });
});
