/**
 * ServingPlansPanel — source pins (ticket 255b8910: production LLM router —
 * lab-separated serving with a plan→direct quota ladder + endpoints UI).
 *
 * The panel fetches in effects (self-loading, self-hiding on an older backend
 * — the AutoPoolsPanel pattern), so these pins use the repo's SOURCE-LEVEL
 * idiom for effectful components (ModelRolesSection.test.tsx): readFileSync of
 * the component + api sources and toContain on stable identifiers.
 *
 * Pins: the panel mounts inside the Endpoints admin section; the api client
 * carries the write-only key contract (GET view + PATCH-style PUT + leg test);
 * the panel hides on a 404/legacy body; key inputs are type="password" with
 * leave-blank-to-keep semantics and explicit clear checkboxes; the live leg,
 * today's counters, decrypt-failure and failover-log surfaces exist.
 */

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

vi.mock('@/lib/api-client', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() },
}));

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const PANEL = readSrc('./ServingPlansPanel.tsx');
const API = readSrc('../../../lib/api/model-endpoints.ts');
const ADMIN_TAB = readSrc('./AdminTab.tsx');

describe('ServingPlansPanel — mounts + hides (ticket 255b8910)', () => {
  it('the Endpoints admin section renders the panel', () => {
    expect(ADMIN_TAB).toContain("import { ServingPlansPanel } from './ServingPlansPanel';");
    expect(ADMIN_TAB).toContain('<ServingPlansPanel />');
  });

  it('self-hides when the backend predates the route (404 / non-view body ⇒ null render)', () => {
    // The AutoPoolsPanel contract: a missing route or unexpected body renders
    // nothing instead of erroring the whole Endpoints section.
    expect(PANEL).toContain('if (!view || !drafts) return null;');
    expect(PANEL).toContain('isServingPlansView(v)');
    expect(API).toContain('export function isServingPlansView(v: unknown)');
  });

  it('keys are write-only: password inputs, leave-blank-to-keep, explicit clear', () => {
    expect(PANEL).toContain('type="password"');
    expect(PANEL).toContain("leave blank to keep");
    expect(PANEL).toContain('Clear the stored plan key');
    expect(PANEL).toContain('Clear the stored direct key');
    expect(PANEL).toContain('autoComplete="new-password"');
  });

  it('the api client carries the three-route contract', () => {
    expect(API).toContain("apiClient.get('/crossmodel/admin/serving-plans')");
    expect(API).toContain("apiClient.put('/crossmodel/admin/serving-plans', patch)");
    expect(API).toContain("apiClient.post(`/crossmodel/admin/serving-plans/${encodeURIComponent(envKey)}/test`");
  });

  it('the live leg + counters + failover log + decrypt-failure surfaces exist', () => {
    expect(PANEL).toContain('serving: plan key');
    expect(PANEL).toContain('serving: direct key');
    expect(PANEL).toContain('today:');
    expect(PANEL).toContain('Recent leg changes');
    expect(PANEL).toContain('stored key unreadable');
  });

  it('both legs are individually testable from the panel', () => {
    expect(PANEL).toContain("testLeg(p.envKey, 'plan')");
    expect(PANEL).toContain("testLeg(p.envKey, 'direct')");
  });

  it('ticket 626cb6fc: a green plan test says what it does NOT do (register models platform-wide)', () => {
    // The honest-scope line — the ticket's acceptance alternative: the copy
    // states plainly what the green test unlocks and what it does not.
    expect(PANEL).toContain('A green key test proves the KEY only');
    expect(PANEL).toContain('add the plan&apos;s models to Account → Admin → Endpoints → Model roles by itself');
    expect(PANEL).toContain('this proves the KEY works');
    expect(PANEL).toContain('data-testid={`plan-scope-note-${p.envKey}`}');
  });

  it('ticket 626cb6fc: the one-click bridge to the Endpoints registry exists (register route + button + api client)', () => {
    expect(PANEL).toContain('registerPlan(p.envKey)');
    expect(PANEL).toContain('Register plan models for seats');
    expect(API).toContain("apiClient.post(`/crossmodel/admin/serving-plans/${encodeURIComponent(envKey)}/register`");
    // The bridge passes the green-test listing the panel already holds.
    expect(PANEL).toContain('servingPlansApi.register(envKey, planModelIds[envKey])');
  });

  it('ticket ec60ea61: the plan catalog snapshot + registry drift is surfaced with its age (staleness made visible)', () => {
    // The panel reads the SERVER-persisted catalog (any admin view, not just
    // the tab that pressed Test — the ticket's "seems stale" cause C).
    expect(PANEL).toContain('servingPlansApi.catalogs()');
    expect(PANEL).toContain('isServingPlansCatalogsView');
    expect(PANEL).toContain('data-testid={`plan-catalog-note-${p.envKey}`}');
    // The snapshot renders with its listing time + the ids.
    expect(PANEL).toContain('Plan catalog');
    expect(PANEL).toContain('listed ');
    // Drift is named exactly: missing ids → press Register; stale ids named.
    expect(PANEL).toContain('is out of sync with the plan');
    expect(PANEL).toContain('missing ');
    expect(PANEL).toContain('the plan no longer lists');
    expect(PANEL).toContain('Press “Register plan models for seats” to re-sync');
    // The in-sync state is affirmatively rendered too (not silence).
    expect(PANEL).toContain('is in sync with the plan');
    // Never-listed is honest, with the two fetch paths named.
    expect(PANEL).toContain('No plan catalog stored yet');
    // Register's toast reports the reconcile diff (added/retired/re-enabled).
    expect(PANEL).toContain('already in sync with the plan');
    expect(PANEL).toContain('r.sync.retired.length');
    expect(PANEL).toContain('r.sync.unretired.length');
    // Both fetch paths refresh the drift surface.
    expect(PANEL).toContain("if (leg === 'plan') void loadCatalogs();");
    expect(PANEL).toContain('void loadCatalogs();');
  });

  it('ticket ec60ea61: the api client carries the catalog route + typed drift view', () => {
    expect(API).toContain("apiClient.get('/crossmodel/admin/serving-plans/catalog')");
    expect(API).toContain('catalogs: async (): Promise<ServingPlansCatalogsView>');
    expect(API).toContain('export function isServingPlansCatalogsView');
    expect(API).toContain('missing: string[]');
    expect(API).toContain('stale: string[]');
  });

  it('2026-11-17: the panel says what the provider said about the plan quota, and which seats are stuck on it', () => {
    // The contradiction this closes: "serving: plan key" + a green key test
    // beside a seat failing "Weekly/Monthly Limit Exhausted".
    expect(PANEL).toContain('plan quota spent');
    expect(PANEL).toContain("p.leg === 'plan' && !p.planQuota"); // the green badge is withheld while spent
    expect(PANEL).toContain('Failing until the reset:');
    expect(PANEL).toContain('no pay-as-you-go failover');
    expect(PANEL).toContain('r.ok && r.quota'); // a valid-key-but-spent test is a WARNING toast, not green
    expect(API).toContain('planQuota?: (ServingPlanQuotaObservation & { holdUntil?: number }) | null');
    expect(PANEL).toContain('p.planQuota.holdUntil ?'); // 55677384: the window end is surfaced next to the sighting
    expect(PANEL).toContain('Held until');
    expect(API).toContain('pinnedSeats?:');
  });

  it('2026-11-25: a pinned seat on a plan row is told apart — served on pay-as-you-go while the plan is spent, or named with the reason it has no such leg', () => {
    // Before: every pinned seat read "no pay-as-you-go failover", which stopped
    // being true once the resolver gave plan rows a direct leg of their own.
    expect(PANEL).toContain("filter(x => x.directLeg === 'ok')");
    expect(PANEL).toContain("filter(x => x.directLeg !== 'ok')"); // an older backend (no verdict) keeps the old wording
    expect(PANEL).toContain('Serving on the pay-as-you-go key until the reset:');
    expect(PANEL).toContain('If the plan runs out these are served on the pay-as-you-go key (same model) until it resets.');
    expect(PANEL).toContain('the pay-as-you-go API does not list this model');
    expect(API).toContain("directLeg?: 'ok' | 'off' | 'not_plan_row' | 'ladder_off' | 'no_direct_key' | 'catalog_unknown' | 'not_listed' | 'plan_only' | 'direct_refused'");
  });

  it('2026-11-25 (night, dcb7f66e): a coding-plan-only model or a refused direct key is named as the reason there is no leg', () => {
    // A /models listing is not an entitlement: glm-5.4 is listed on Z.AI's
    // pay-as-you-go catalog but the direct key is not entitled to serve it —
    // the seat must not silently read as a broken registry row.
    expect(PANEL).toContain("case 'plan_only': return 'that model is coding-plan-only");
    expect(PANEL).toContain("case 'direct_refused': return 'the pay-as-you-go endpoint refused this model on the direct key'");
  });

  it("2026-11-25 (later): a vendor's OTHER plan URL is a one-click choice, and a refused key offers it from the toast", () => {
    // Alibaba sells a Coding Plan and a Token Plan on different hosts; a Token
    // Plan key saved against the Coding Plan default tested green (that host
    // lists its models without checking the key) and every real call 401'd.
    expect(API).toContain('planBaseUrlAlternatives?: Array<{ name: string; url: string }>');
    expect(API).toContain('suggestBaseUrl?: { name: string; url: string }');
    expect(PANEL).toContain('(p.planBaseUrlAlternatives ?? []).map(alt => (');
    expect(PANEL).toContain("onClick={() => setDraft(p.envKey, x => ({ ...x, planBaseUrl: alt.url }))}");
    expect(PANEL).toContain('This provider sells more than one plan, each on its own URL.');
    // The failed test / register toast carries the fix; it only fills the field (Save is still the admin's).
    expect(PANEL).toContain('suggestUrlToast(envKey, r.suggestBaseUrl)');
    expect(PANEL).toContain('label: `Use the ${s.name} URL`');
    expect(PANEL.match(/suggestUrlToast\(envKey, r\.suggestBaseUrl\)/g)).toHaveLength(2);
  });

  it('surfaces non-404 fetch errors with Retry, keeps 404 self-hide, removes unused nextTh, and uses semantic Frontier tokens', () => {
    expect(PANEL).toContain('if (err?.response?.status === 404)');
    expect(PANEL).toContain('<LoadErrorState');
    expect(PANEL).toContain('onRetry={() => void retryLoad()}');
    expect(PANEL).not.toContain('nextTh');
    expect(PANEL).not.toMatch(/\bamber-\d+/);
    expect(PANEL).toContain('text-warn-ink');
  });
});
