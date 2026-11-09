/**
 * Account → Admin → Licence (Phase 3 Enterprise, todo 63514e72).
 *
 * The repo's idiom for effectful admin sections (DelegationTasksSection.test.tsx,
 * HeldTicketsSection.test.tsx): node-environment vitest has no jsdom, so this
 * pins the CONTRACT at source level plus the pure pieces that can be called.
 *
 * The thing worth testing hardest here is not the markup — it is the inversion
 * this surface must never commit: **an unlicensed instance is a COMPLETE
 * product.** Every entitlement is available, seats are unlimited, nothing is
 * gated. A UI that renders "unlicensed" as an error, or that tells an operator
 * features are locked until they buy, is wrong in the most expensive direction
 * available on this surface. Several assertions below exist only to stop that.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

vi.mock('@/lib/api-client', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import apiClient from '@/lib/api-client';
import {
  SUPPORT_TIER_LABELS,
  VERDICT_COPY,
  orgLicenceApi,
} from '@/lib/api/org-licence';

const readSrc = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const SECTION = readSrc('./LicenceSection.tsx');
const ADMIN_TAB = readSrc('./AdminTab.tsx');
const CLIENT = readSrc('../../../lib/api/org-licence.ts');

const mockGet = apiClient.get as unknown as ReturnType<typeof vi.fn>;
const mockPost = apiClient.post as unknown as ReturnType<typeof vi.fn>;
const mockPut = apiClient.put as unknown as ReturnType<typeof vi.fn>;
const mockDelete = apiClient.delete as unknown as ReturnType<typeof vi.fn>;

const ORG = '11111111-2222-3333-4444-555555555555';

const UNLICENSED_SUMMARY = {
  state: 'unlicensed' as const,
  code: 'valid' as const,
  licenceId: null,
  edition: null,
  orgSlug: 'acme',
  seats: { limit: null, used: 3, overage: 0, canAddSeat: true },
  entitlements: [],
  knownEntitlements: ['sso.saml'],
  support: { tier: 'none' as const, contractRef: null, until: null, slaHours: null, active: false },
  issuedAt: null,
  expiresAt: null,
  daysUntilExpiry: null,
  issuer: null,
  notes: null,
  degraded: false,
  degradedReason: null,
  graceDays: 30,
};

describe('orgLicenceApi — routes match licence.routes.ts exactly', () => {
  beforeEach(() => {
    mockGet.mockReset(); mockPost.mockReset(); mockPut.mockReset(); mockDelete.mockReset();
  });

  it('reads the summary and entitlements from the documented paths', async () => {
    mockGet.mockResolvedValueOnce({ data: { data: UNLICENSED_SUMMARY } });
    const s = await orgLicenceApi.get(ORG);
    expect(mockGet).toHaveBeenCalledWith(`/crossmodel/orgs/${ORG}/licence`);
    expect(s.state).toBe('unlicensed');

    mockGet.mockResolvedValueOnce({ data: { data: { source: 'unlicensed' } } });
    await orgLicenceApi.entitlements(ORG);
    expect(mockGet).toHaveBeenLastCalledWith(`/crossmodel/orgs/${ORG}/licence/entitlements`);
  });

  it('preview POSTs and install PUTs — they are NOT the same call', async () => {
    mockPost.mockResolvedValueOnce({ data: { data: { ok: true, code: 'valid', tenantMatches: true, licence: null } } });
    await orgLicenceApi.preview(ORG, 'tok');
    expect(mockPost).toHaveBeenCalledWith(`/crossmodel/orgs/${ORG}/licence/preview`, { token: 'tok' });

    mockPut.mockResolvedValueOnce({ data: { data: UNLICENSED_SUMMARY } });
    await orgLicenceApi.install(ORG, 'tok');
    expect(mockPut).toHaveBeenCalledWith(`/crossmodel/orgs/${ORG}/licence`, { token: 'tok' });

    // Collapsing verify+install into one helper is how a wrong-tenant token
    // gets installed; the client must not offer that.
    expect(CLIENT).not.toMatch(/async\s+(installVerified|verifyAndInstall|previewAndInstall)/);
  });

  it('uninstall DELETEs the licence', async () => {
    mockDelete.mockResolvedValueOnce({ data: { data: UNLICENSED_SUMMARY } });
    await orgLicenceApi.remove(ORG);
    expect(mockDelete).toHaveBeenCalledWith(`/crossmodel/orgs/${ORG}/licence`);
  });

  it('surfaces the server message and status instead of swallowing it', async () => {
    mockPut.mockRejectedValueOnce({ response: { status: 403, data: { error: { message: 'owner only' } } } });
    await expect(orgLicenceApi.install(ORG, 'tok')).rejects.toMatchObject({
      name: 'OrgLicenceRequestError',
      status: 403,
      message: 'owner only',
    });
  });
});

describe('licence copy stays complete — a new verdict code cannot ship unexplained', () => {
  it('every verdict code has an actionable sentence', () => {
    const codes = ['valid', 'malformed', 'unsupported_version', 'bad_signature', 'not_yet_valid', 'expired', 'tenant_mismatch'] as const;
    for (const c of codes) {
      expect(VERDICT_COPY[c], `missing copy for ${c}`).toBeTruthy();
      expect(VERDICT_COPY[c].length).toBeGreaterThan(20);
    }
  });

  it('the token-format verdict does NOT read as "your instance is unsupported"', () => {
    // p.v is the TOKEN PAYLOAD version. An operator reading this as a product
    // version would think their install is out of support — it is not.
    expect(VERDICT_COPY.unsupported_version).toMatch(/instance/i);
    expect(VERDICT_COPY.unsupported_version).toMatch(/upgrade the instance/i);
  });

  it('every support tier has a label', () => {
    for (const t of ['none', 'standard', 'priority', 'premium'] as const) {
      expect(SUPPORT_TIER_LABELS[t]).toBeTruthy();
    }
  });
});

describe('LicenceSection — the unlicensed-is-complete contract', () => {
  it('treats "no licence" as informational, never as an error', () => {
    // It says the true thing rather than "unlock features".
    expect(SECTION).toContain('Nothing is gated on this instance.');
    expect(SECTION).toContain('A workspace with no licence is a complete product');
    // Neutral badge for unlicensed — `warning`/`destructive` would assert a fault.
    // Pin the BRANCH itself (the whole if-body), not a fixed-width window: a
    // window long enough to reach `secondary` also reached the NEXT branch's
    // `warning` badge and failed on correct code.
    const branch = /if \(summary\.state === 'unlicensed'\) \{\s*return <Badge variant="([a-z]+)">/.exec(SECTION);
    expect(branch, 'the unlicensed branch must return a badge').toBeTruthy();
    expect(branch![1]).toBe('secondary');
  });

  it('never claims a licensed feature is switched on BY the licence', () => {
    expect(SECTION).toContain('it does not\n            switch features on');
  });

  it('gates Install on a matching, verified preview', () => {
    expect(SECTION).toContain("const installable = preview?.ok === true && preview.tenantMatches;");
    expect(SECTION).toContain('disabled={busy !== null || !installable}');
    expect(SECTION).toContain('Verify a matching token first');
  });

  it('shows the grace window and that the seat cap keeps enforcing', () => {
    expect(SECTION).toContain('summary.graceDays');
    expect(SECTION).toContain('seat cap keeps enforcing');
  });

  it('turns a 403 into an owner-only sentence rather than a raw server error', () => {
    expect(SECTION).toContain('Only the workspace OWNER can install a licence.');
    expect(SECTION).toContain('Only the workspace OWNER can uninstall a licence.');
  });

  it('resolves the org from the caller\'s own memberships (no tamperable org param)', () => {
    expect(SECTION).toContain("import { useCurrentOrg } from '@/lib/use-current-org';");
    expect(CLIENT).not.toMatch(/[?&]orgId=/);
  });

  it('confirms before uninstalling', () => {
    expect(SECTION).toContain('Uninstall this licence?');
    expect(SECTION).toContain('setConfirmRemove(true)');
  });
});

describe('AdminTab wiring', () => {
  it('mounts the licence panel under Account → Admin', () => {
    expect(ADMIN_TAB).toContain("import { LicenceSection } from './LicenceSection';");
    expect(ADMIN_TAB).toContain("{ id: 'licence', label: 'Licence'");
    expect(ADMIN_TAB).toContain("{section === 'licence' && <LicenceSection />}");
  });

  it('the section id is in the AdminSection union (a tab that cannot type-check cannot ship)', () => {
    // Pin the DECLARATION LINE, not `[\s\S]*?'licence'` — that non-greedy pattern
    // spans past the type declaration into the tab array below (which also
    // contains 'licence'), so it passed while the union was missing the member
    // and tsc failed the whole frontend build. A test that green-lights the
    // exact defect it exists to catch is worse than no test.
    const decl = /^type AdminSection = (.+);$/m.exec(ADMIN_TAB);
    expect(decl, 'AdminSection union must be declared on one line').toBeTruthy();
    expect(decl![1]).toMatch(/'licence'/);
  });
});