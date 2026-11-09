// @vitest-environment jsdom
/**
 * LicenceSection — the LICENSED branch, RENDERED (ticket 63514e72).
 *
 * ── WHY THIS FILE EXISTS ───────────────────────────────────────────────────
 * `LicenceSection.test.tsx` pins the *unlicensed* contract, and it does so by
 * regex over the SOURCE (`SECTION` = the file's text). That is a legitimate
 * idiom for a node-env suite, but it has a blind spot this file closes: a
 * source-string assertion cannot tell you that the licensed branch RENDERS.
 * For months the only evidence for the licensed branch was "the code exists" —
 * the branch had never been executed, because a self-hosted instance with no
 * licence never enters it. An admin panel whose paid state was never once
 * rendered is the kind of gap that surfaces as "the licence page is blank" in a
 * customer's first week.
 *
 * So this suite renders the REAL component into a REAL DOM (jsdom, real React
 * reconciliation — no string matching, no source regex) with a licensed
 * summary, and asserts what an operator actually sees. If someone replaces the
 * licensed branch with the unlicensed copy, or drops a field from it, or
 * regresses `state:'licensed'` to render "nothing is gated", this file fails.
 *
 * ── THE FIXTURE IS NOT INVENTED ────────────────────────────────────────────
 * `LICENSED_PAYLOAD` below is shaped exactly like a token actually minted by
 * the repo's own issuer (`npm run licence:issue`) and verified by
 * `verifyLicenceToken` against a scratch Ed25519 anchor during the acceptance
 * run for this todo. The field-for-field mapping to the `GET /licence`
 * summary is `licence.service.ts summarise()`, which the backend suite already
 * exercises at the HTTP level (`licence.test.ts` asserts
 * `body.data.state === 'licensed'`). This file covers the layer that was
 * missing: the customer-facing render.
 *
 * ── WHY A MOCKED API CLIENT IS CORRECT HERE ────────────────────────────────
 * This is a RENDER test, not an integration test. The wire contract is pinned
 * in `LicenceSection.test.tsx` (paths + verbs) and the server side in
 * `licence.test.ts`. Faking the client at exactly the boundary the component
 * consumes keeps this suite fast and deterministic while still exercising every
 * branch of the component's own logic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

vi.mock('@/lib/api-client', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('@/lib/use-current-org', () => ({
  useCurrentOrg: () => ({
    orgId: '11111111-2222-3333-4444-555555555555',
    orgName: 'Scratch Acceptance Org',
    error: null,
  }),
}));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import apiClient from '@/lib/api-client';
import { LicenceSection } from './LicenceSection';

const mockGet = apiClient.get as unknown as ReturnType<typeof vi.fn>;

/** Real payload shape from a minted-and-verified acceptance token. */
const LICENSED_PAYLOAD = {
  v: 1 as const,
  id: 'DL-SCRATCH-LICENSED-BRANCH',
  orgSlug: 'digby-acceptance-scratch',
  edition: 'ENTERPRISE' as const,
  seats: 10,
  entitlements: ['sso.saml', 'sso.oidc', 'scim.provisioning', 'audit.siem', 'audit.export', 'branding.whitelabel'],
  support: {
    tier: 'priority' as const,
    contractRef: 'SCRATCH-FAKE-PO',
    until: '2026-11-09T00:00:00.000Z',
    slaHours: 4,
  },
  issuedAt: '2026-11-08T19:44:54.473Z',
  notBefore: null,
  expiresAt: '2026-11-09T19:44:54.473Z',
  issuer: 'Scratch Acceptance Issuer',
  notes: 'DISPOSABLE acceptance fixture - not a real contract',
};

const KNOWN = [
  'sso.saml', 'sso.oidc', 'scim.provisioning', 'audit.siem',
  'audit.export', 'rbac.advanced', 'branding.whitelabel', 'deployment.airgap',
];

/** `GET /licence` for a licensed tenant — i.e. summarise() over the payload. */
const LICENSED_SUMMARY = {
  state: 'licensed' as const,
  code: 'valid' as const,
  licenceId: LICENSED_PAYLOAD.id,
  edition: LICENSED_PAYLOAD.edition,
  orgSlug: LICENSED_PAYLOAD.orgSlug,
  seats: { limit: LICENSED_PAYLOAD.seats, used: 3, overage: 0, canAddSeat: true },
  entitlements: LICENSED_PAYLOAD.entitlements,
  knownEntitlements: KNOWN,
  support: { ...LICENSED_PAYLOAD.support, active: true },
  issuedAt: LICENSED_PAYLOAD.issuedAt,
  expiresAt: LICENSED_PAYLOAD.expiresAt,
  daysUntilExpiry: 45,
  issuer: LICENSED_PAYLOAD.issuer,
  notes: LICENSED_PAYLOAD.notes,
  degraded: false,
  degradedReason: null,
  graceDays: 30,
};

const LICENSED_ENTITLEMENTS = {
  state: 'licensed' as const,
  source: 'licence' as const,
  held: LICENSED_PAYLOAD.entitlements,
  known: KNOWN,
  missing: ['rbac.advanced', 'deployment.airgap'],
  degradedReason: null,
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mockGet.mockReset();
  // React 18+ requires this flag for `act` outside a test-framework integration.
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

/** Serve the licensed summary + entitlements, then render and settle. */
async function renderLicensed(): Promise<string> {
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data: { data: url.endsWith('/entitlements') ? LICENSED_ENTITLEMENTS : LICENSED_SUMMARY },
    }),
  );
  await act(async () => { root.render(createElement(LicenceSection)); });
  // Flush the load() promise chain (useEffect -> two GETs -> setState).
  await act(async () => { await Promise.resolve(); });
  return host.textContent ?? '';
}

describe('LicenceSection — the LICENSED branch renders', () => {
  it('renders the SUCCESS badge for a comfortable expiry, not the warning one', async () => {
    const text = await renderLicensed();
    // `toMatch(/Licensed/)` is NOT enough — it passes on BOTH badge variants
    // ("Licensed" and "Licensed — expires in N day(s)"), which is exactly how
    // the success badge at LicenceSection.tsx:111 stayed untested. Pin the
    // variant by the class Badge emits for it, and pin the exact wording.
    const badge = host.querySelector('[data-slot="badge"]');
    expect(badge).toBeTruthy();
    expect(badge!.textContent).toBe('Licensed');
    expect(badge!.className).toContain('text-ok');
    expect(badge!.className).not.toContain('text-warn-ink');
    expect(text).not.toContain('expires in');
    // The unlicensed panel copy must NOT appear for a licensed tenant.
    expect(text).not.toContain('Nothing is gated on this instance.');
    expect(text).not.toContain('No licence — everything available');
  });

  it('renders the WARNING badge variant when expiry is 30 days or fewer', async () => {
    // The other half of the same branch — a licence close to lapsing must warn,
    // and the two variants must be distinguishable.
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({
        data: {
          data: url.endsWith('/entitlements')
            ? LICENSED_ENTITLEMENTS
            : { ...LICENSED_SUMMARY, daysUntilExpiry: 12 },
        },
      }),
    );
    await act(async () => { root.render(createElement(LicenceSection)); });
    await act(async () => { await Promise.resolve(); });

    const badge = host.querySelector('[data-slot="badge"]');
    expect(badge!.textContent).toBe('Licensed — expires in 12 day(s)');
    expect(badge!.className).toContain('text-warn-ink');
    expect(badge!.className).not.toContain('text-ok');
  });

  it('renders the terms an operator paid for: id, edition, seats, support, expiry', async () => {
    const text = await renderLicensed();
    expect(text).toContain('Licence ID');
    expect(text).toContain(LICENSED_PAYLOAD.id);
    expect(text).toContain('ENTERPRISE');
    // Used-of-limit, and NOT "of unlimited" (that wording belongs to no-licence).
    expect(text).toMatch(/3\s*of\s*10/);
    expect(text).not.toContain('of unlimited');
    expect(text).toContain('Priority');
    expect(text).toMatch(/4h SLA/);
    expect(text).toContain('Support until');
  });

  it('separates held entitlements from ones never bought', async () => {
    const text = await renderLicensed();
    expect(text).toContain('SAML single sign-on');
    expect(text).toContain('SCIM user provisioning');
    // The two the token does not grant must read as NOT included — this is the
    // answer an admin needs when an SSO/airgap feature is refused.
    expect(text).toMatch(/Advanced org roles\s*—\s*not included/);
    expect(text).toMatch(/Air-gapped deployment\s*—\s*not included/);
  });

  it('offers Replace/Uninstall, never "Install a licence", once licensed', async () => {
    const text = await renderLicensed();
    expect(text).toContain('Replace the licence');
    expect(text).toContain('Uninstall');
    expect(text).not.toContain('Install a licence');
  });

  it('still states the complete-product rule alongside the licensed terms', async () => {
    // The panel must never imply the licence SWITCHED features on; it adds a
    // seat cap and support terms. This sentence is the guard against that.
    const text = await renderLicensed();
    expect(text).toContain('A workspace with no licence is a complete product');
    expect(text).toContain('it does not switch features on');
  });
});

describe('LicenceSection — the degraded branch renders its reason verbatim', () => {
  it('shows the server reason and the grace window, and keeps the seat cap', async () => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({
        data: {
          data: url.endsWith('/entitlements')
            ? LICENSED_ENTITLEMENTS
            : {
                ...LICENSED_SUMMARY,
                state: 'degraded',
                degraded: true,
                degradedReason: 'Licence expired on 2026-11-01 (verdict: expired).',
              },
        },
      }),
    );
    await act(async () => { root.render(createElement(LicenceSection)); });
    await act(async () => { await Promise.resolve(); });

    const text = host.textContent ?? '';
    expect(text).toContain('Licence in a degraded state');
    // Support asks for the verdict code, so the reason is echoed verbatim.
    expect(text).toContain('Licence expired on 2026-11-01 (verdict: expired).');
    expect(text).toMatch(/30 days after expiry/);
    expect(text).toContain('seat cap keeps enforcing');
  });
});