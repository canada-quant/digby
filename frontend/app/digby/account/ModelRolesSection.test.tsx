/**
 * ModelRolesSection — ASR seat, custom fallbacks, media seats, governance badges,
 * seat apply, grounding, declutter, and Sovereign Strict pins.
 *
 * The role rows flow from the backend MODEL_ROLES list through the API
 * (the UI hardcodes no role rows), so these pins use the repo's SOURCE-LEVEL
 * idiom for effectful components (c1-convergence-smoke.test.tsx: the section
 * fetches in effects — a full SSR render only shows the loading spinner):
 * readFileSync of the component source + toContain on stable identifiers.
 */

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

// The seat-apply summary helper is imported from the component module (2026-09-28);
// the api client is stubbed the way ModelEndpointsSection.test.tsx does it.
vi.mock('@/lib/api-client', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() },
}));
import { seatApplySummaryLines } from './ModelRolesSection';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const SECTION = readSrc('./ModelRolesSection.tsx');
const API = readSrc('../../../lib/api/model-endpoints.ts');

describe('ModelRolesSection — ASR seat (2026-09-13)', () => {
  it('the NON_CHAT_ROLES mirror includes asr alongside embeddings + rerank', () => {
    // asr must be non-chat so its picker takes ANY registered endpoint model
    // (no [coding] flag gate) and never offers built-in chat ids.
    expect(SECTION).toContain("const NON_CHAT_ROLES = new Set(['embeddings', 'rerank', 'asr', 'tts']);");
  });

  it('the section renders rows generically from the API role list (no per-role hardcoding to drift)', () => {
    // The rows come from roles.map — the asr row flows through this exact
    // path once the backend lists it, with its persona/description text.
    expect(SECTION).toContain('roles.map(role => {');
    expect(SECTION).toContain('const nonChat = NON_CHAT_ROLES.has(role.key);');
    // Non-chat rows take ALL registry options (no coding filter) and NO
    // built-in models group.
    expect(SECTION).toContain('const options = nonChat ? registryOptions : registryOptions.filter(o => o.chatCapable);');
    expect(SECTION).toContain('const builtIns = builtInsFor(role);');
  });

  it('the section copy names the speech-to-text seat (header + empty-registry hint + footer)', () => {
    expect(SECTION).toContain('and speech-to-text plus text-to-speech.');
    expect(SECTION).toContain('The speech-to-text (ASR) seat expects an OpenAI-compatible /audio/transcriptions route');
  });

  it('the api type documents the built-in chain for the empty default (utility/embeddings/rerank/asr)', () => {
    expect(API).toContain('(utility/embeddings/rerank/asr/tts)');
  });
});

describe('ModelRolesSection — seat names + custom fallbacks (owner 2026-09-15)', () => {
  it("the NON_STREAMING_ROLES mirror is utility + coding_helper (the utility_fallback SEAT is gone — it is the Utility seat's fallback slot now)", () => {
    // 2026-09-22: per-seat built-in lists come from the backend (builtInOptions) — no client-side seat tables.
    expect(SECTION).not.toContain('BUILT_IN_AGENT_MODELS');
    expect(SECTION).toContain("const builtInsFor = (role: ModelRole): string[] => role.builtInOptions ?? [];");
    expect(SECTION).not.toContain("role.key === 'utility_fallback'");
  });

  it("the Utility seat's custom fallback offers NO built-ins — custom endpoint specs only (review F1)", () => {
    // Built-in ids are already legs of the built-in chain (DeepSeek primary /
    // DashScope safety net) and the backend 400s them at save time.
    expect(SECTION).toContain("const fallbackBuiltIns = role.key === 'utility' ? [] : builtIns;");
  });

  it('fallbackable seats get an "Add custom fallback" control that reveals a second picker + its own Test', () => {
    expect(SECTION).toContain('Add custom fallback');
    expect(SECTION).toContain('data-testid={`add-fallback-${role.key}`}');
    expect(SECTION).toContain('data-testid={`fallback-${role.key}`}');
    // Ticket 61d33af9: the call is built once ({ role, model, opts }) and
    // dispatched to testStream for image seats, test for every other seat.
    expect(SECTION).toContain("const call = slot === 'fallback'");
    expect(SECTION).toContain("? { role: role.key, model: fallbackDraft[role.key] ?? '', opts: { fallback: true } as const }");
    expect(SECTION).toContain(": { role: role.key, model: draft[role.key] ?? '', opts: undefined as undefined | { fallback: true } };");
    expect(SECTION).toContain('<option value="">None — Digby&apos;s built-in fallback</option>');
    // What happens without one is spelled out from the backend's plain-words field.
    expect(SECTION).toContain('Without one: {role.builtInFallback}');
  });

  it('saving sends role overrides AND fallbacks through one PUT (both dirty sets counted)', () => {
    expect(SECTION).toContain('const { roles: rs, warnings } = await modelRolesApi.updateWithWarnings(patch, fallbacks);');
    expect(SECTION).toContain('const dirtyCount = dirtyKeys.length + dirtyFallbackKeys.length;');
    expect(API).toContain('update: async (roles: Record<string, string>, fallbacks: Record<string, string> = {}): Promise<ModelRole[]>');
    expect(API).toContain('fallbackable: boolean;');
    expect(API).toContain('fallback: string | null;');
  });

  it('the copy uses the seat vocabulary and none of the retired names, and isolates deprecated seats into a collapsible disclosure', () => {
    expect(SECTION).toContain('Digby (the lead), Checker models (configured below)');
    expect(SECTION).toContain('data-testid="legacy-deprecated-seats"');
    expect(SECTION).toContain('Legacy seats (deprecated)');
    expect(SECTION).toContain('superseded by the unified Digby lead &amp; Checker models above');
    const visibleCopy = SECTION.slice(SECTION.indexOf('return ('));
    expect(visibleCopy).not.toMatch(/fact-checker|Logician|Professor|Cross-checker/i);
  });

  it('the non-streaming gate feeds the picker the FAST built-ins list', () => {
    expect(SECTION).toContain('data-testid="model-map"');
    expect(API).toContain('builtInOptions?: string[];');
  });

  it('the footer hint names the Helper and Utility seats (and their fallbacks) as non-streaming', () => {
    expect(SECTION).toContain('The Helper and Utility seats (and their custom fallbacks) are called non-streaming');
  });

  it('the api module exposes the per-model parse-verification battery', () => {
    // POST /digby/admin/model-endpoints/:id/verify { modelId } → the
    // 4-shape PARSE results (chat_stream / utility / embeddings / rerank).
    expect(API).toContain("shape: 'chat_stream' | 'utility' | 'embeddings' | 'rerank';");
    expect(API).toContain('/verify`, { modelId }');
  });
});

describe('ModelRolesSection — Image generator seat (owner ask 2026-09-24)', () => {
  const ENDPOINTS = readSrc('./ModelEndpointsSection.tsx');

  it('the IMAGE_ROLES mirror is exactly image_generate (backend IMAGE_ROLES)', () => {
    expect(SECTION).toContain("const IMAGE_ROLES = new Set(['image_generate']);");
    // The existing role tables are untouched by the new seat.
    expect(SECTION).toContain("const NON_CHAT_ROLES = new Set(['embeddings', 'rerank', 'asr', 'tts']);");
    // AGT-6 (2026-11-19): the Grounding seat joined the vision mirror.
    expect(SECTION).toContain("const VISION_ROLES = new Set(['vision_describe', 'pdf_ocr', 'computer_vision', 'grounding']);");
  });

  it('the image seat picker = role.builtInOptions + registry models flagged [image] (never the [coding] filter)', () => {
    // The pinned coding filter stays for agent seats; the image seat swaps in
    // the [image]-flagged registry models for BOTH the seat and fallback pickers.
    expect(SECTION).toContain('const options = nonChat ? registryOptions : registryOptions.filter(o => o.chatCapable);');
    expect(SECTION).toContain('const imageSeat = IMAGE_ROLES.has(role.key);');
    // Public c8f80ec / #57: the video seat joined the same picker rule (a nested ternary).
    expect(SECTION).toContain('const seatOptions = imageSeat');
    expect(SECTION).toContain('? registryOptions.filter(o => o.image)');
    expect(SECTION).toContain(': videoSeat');
    expect(SECTION).toContain('? registryOptions.filter(o => o.video)');
    expect(SECTION).toContain('image: m.image === true');
    expect(SECTION.match(/seatOptions\.map\(o => <option key=\{o\.spec\}/g) || []).toHaveLength(2);
    expect(SECTION).not.toMatch(/\boptions\.map\(o => <option/);
    // Built-ins still flow from the backend — no client-side image-id table.
    expect(SECTION).toContain('const builtIns = builtInsFor(role);');
    expect(SECTION).not.toMatch(/qwen-image-3\.0|z-image-turbo|cogview-4/);
  });

  it('a test result carrying image renders an expandable probe thumbnail under the Test line (seat + fallback slots)', () => {
    expect(SECTION).toContain("import { ExpandableDataImage } from '@/components/ui/custom/prompt/expandable-data-image';");
    expect(SECTION).toContain('data-testid="probe-image"');
    expect(SECTION).toContain('{test?.ok && test.image && <ProbeImage image={test.image}');
    expect(SECTION).toContain('{fallbackTest?.ok && fallbackTest.image && <ProbeImage image={fallbackTest.image}');
    expect(SECTION).toContain('src={`data:${image.mediaType};base64,${image.data}`}');
    expect(API).toContain('image?: { mediaType: string; data: string };');
  });

  it('the copy names the Image generator seat (header + row hint + footer) and keeps the pinned sentences', () => {
    expect(SECTION).toContain('and speech-to-text plus text-to-speech.');
    expect(SECTION).toContain('The Image generator seat draws the pictures generate_image makes');
    expect(SECTION).toContain('a custom endpoint model must be flagged [image] on its endpoint entry');
    expect(SECTION).toContain('The Image generator seat takes the built-in image models');
    expect(SECTION).toContain('The Helper and Utility seats (and their custom fallbacks) are called non-streaming');
  });

  it('the Endpoints dialog exposes the [image] flag chip on registry models and the api type carries it', () => {
    expect(API).toContain('image?: boolean;');
    // 2026-09-27: `coding` is no longer a toggle — "coding is a seat choice, not a model capability".
    // Public c8f80ec / #57: 'video' joined the toggle union (the Video generator seat).
    expect(ENDPOINTS).toContain("const toggleFlag = (idx: number, flag: 'vision' | 'image' | 'video' | 'matryoshka') =>");
    expect(ENDPOINTS).not.toContain("toggleFlag(i, 'coding')");
    expect(ENDPOINTS).toContain("{ key: 'image', label: 'image', on: !!m.image, flip: () => toggleFlag(i, 'image')");
    expect(ENDPOINTS).toContain("{m.image && ' · image'}");
    expect(ENDPOINTS).toContain('image = generates pictures via an OpenAI-shaped /images/generations route');
  });
});

describe('ModelRolesSection — Video generator seat (public c8f80ec / #57)', () => {
  it('mirrors VIDEO_ROLES, filters the picker to [video] models, streams the Test and plays the probe clip', () => {
    expect(SECTION).toContain("const VIDEO_ROLES = new Set(['video_generate']);");
    expect(SECTION).toContain('video: m.video === true');
    expect(SECTION).toContain('const result = IMAGE_ROLES.has(role.key) || VIDEO_ROLES.has(role.key)');
    expect(SECTION).toContain('data-testid="probe-video"');
    expect(SECTION).toContain('{test?.ok && test.video && <ProbeVideo video={test.video}');
    expect(SECTION).toContain('{fallbackTest?.ok && fallbackTest.video && <ProbeVideo video={fallbackTest.video}');
    expect(SECTION).toContain('a custom endpoint model must be flagged [video] on its endpoint entry');
    expect(SECTION).toContain('The Video generator seat takes the built-in video models');
    // Built-ins still flow from the backend — no client-side video-id table.
    expect(SECTION).not.toMatch(/'wan2\.7-t2v'|'cogvideox-3'/);
    expect(API).toContain('video?: { mediaType: string; data: string; durationSec?: number };');
  });
});

// ── Seat governance — frontier-class badges (audit E3, 2026-09-27; review fixer same day) ──
// The backend derives providerClass from the endpoint host / model id and
// records a frontier-class registry model on the chat / supervisor seats
// (observe-only by default; the opt-in FRONTIER_SEATS_REFUSE=1 makes the SAVE
// refuse); the UI badges the seat, its fallback, the endpoint and each frontier
// model id, and the badge title branches on whether refusal is on.
describe('seat governance badges (audit E3, 2026-09-27)', () => {
  const ENDPOINTS = readSrc('./ModelEndpointsSection.tsx');
  it('the API types carry the server-derived class fields (present only when frontier; absent on old backends)', () => {
    expect(API).toContain("providerClass?: 'frontier' | 'open';");
    expect(API).toContain('frontierModelIds?: string[];');
    expect(API).toContain("providerClass?: 'frontier';");
    expect(API).toContain("fallbackProviderClass?: 'frontier';");
    expect(API).toContain('frontierSeatsAllowed?: boolean;');
  });

  it('a seat whose effective model is frontier-class gets a destructive "frontier" badge whose title branches on the refusal switch (an old backend without the flag reads as allowed); the fallback gets its own badge', () => {
    expect(SECTION).toContain("{role.providerClass === 'frontier' && (");
    expect(SECTION).toContain('title={role.frontierSeatsAllowed !== false');
    expect(SECTION).toContain('FRONTIER_SEATS_REFUSE=1');
    expect(SECTION).not.toContain('FRONTIER_SEATS_ALLOWED');
    expect(ENDPOINTS).toContain('FRONTIER_SEATS_REFUSE=1');
    expect(ENDPOINTS).not.toContain('FRONTIER_SEATS_ALLOWED');
    expect(SECTION).toContain("{role.fallbackProviderClass === 'frontier' && (");
    expect(SECTION).toContain('frontier fallback');
  });

  it('the endpoint card badges a frontier HOST or listed frontier MODEL IDS, and each frontier model id is suffixed in its chip', () => {
    expect(ENDPOINTS).toContain("{(ep.providerClass === 'frontier' || (ep.frontierModelIds?.length ?? 0) > 0) && (");
    expect(ENDPOINTS).toContain("{ep.providerClass === 'frontier' ? 'frontier host' : 'frontier models'}");
    expect(ENDPOINTS).toContain("{(ep.frontierModelIds ?? []).includes(m.id) && ' · frontier'}");
  });
});

// Seats govern sessions (2026-09-28): the "Apply seats to existing sessions" panel
// (dry-run preview first, then apply), the api function it calls, and the header copy
// that says seats govern EXISTING sessions. The pure summary lines are rendered with
// the source-level idiom + a direct call on the exported helper.
describe('ModelRolesSection — Apply seats to existing sessions (2026-09-28)', () => {
  it('the panel is rendered under the header, previews before applying, and calls modelRolesApi.applySeats(dryRun)', () => {
    expect(SECTION).toContain('<SeatApplyPanel onApplied={() => { void load(); }} />');
    expect(SECTION).toContain('data-testid="seat-apply-preview"');
    expect(SECTION).toContain('data-testid="seat-apply-run"');
    expect(SECTION).toContain('disabled={busy !== null || !preview}'); // apply needs a preview first
    expect(SECTION).toContain('await modelRolesApi.applySeats(true)');
    expect(SECTION).toContain('await modelRolesApi.applySeats(false)');
    expect(SECTION).toContain('Seats govern EXISTING coding sessions too');
    expect(API).toContain("apiClient.post('/digby/admin/model-roles/apply-seats', { dryRun })");
    expect(API).toContain('export interface SeatApplyReport {');
  });

  it('seatApplySummaryLines names the seat, the cleared / kept overrides, the re-stamped / explicit sessions and the preference split', () => {
    const lines = seatApplySummaryLines({
      dryRun: true, seat: 'my-proxy:api-optimize-glm-5.3', at: '2026-09-28T12:00:00.000Z',
      projects: { cleared: 5, kept: 1, rows: [] },
      sessions: { restamped: 55, explicit: 2, alreadyOnSeat: 3, rows: [] },
      prefs: { explicit: 1, ignored: 4, rows: [] },
      errors: [],
    });
    expect(lines[0]).toBe('Seat: my-proxy:api-optimize-glm-5.3');
    expect(lines[1]).toContain('5 overrides to clear');
    expect(lines[1]).toContain('1 human / registry pick left alone');
    expect(lines[2]).toContain('55 live sessions to re-stamp');
    expect(lines[2]).toContain('2 explicit picks left alone');
    expect(lines[3]).toContain('4 stored values with no explicit marker');
    expect(lines).toHaveLength(4);
    const applied = seatApplySummaryLines({ dryRun: false, seat: 's', at: 'x', projects: { cleared: 1, kept: 0, rows: [] }, sessions: { restamped: 1, explicit: 0, alreadyOnSeat: 0, rows: [] }, prefs: { explicit: 0, ignored: 0, rows: [] }, errors: ['session abc: boom'] });
    expect(applied[1]).toContain('1 override cleared');
    expect(applied[2]).toContain('1 live session re-stamped');
    expect(applied[4]).toContain('Errors: 1 — session abc: boom');
  });
});

describe('ModelRolesSection — Grounding seat (AGT-6, 2026-11-19)', () => {
  it('the Grounding seat is a vision seat in the UI mirror (its custom endpoint models must be flagged [vision])', () => {
    expect(SECTION).toContain("const VISION_ROLES = new Set(['vision_describe', 'pdf_ocr', 'computer_vision', 'grounding']);");
    expect(SECTION).toContain('const needsVision = VISION_ROLES.has(role.key);');
  });

  it('the row renders from the API role list (no per-seat hardcoding): persona, picker, built-ins and Test come from the backend', () => {
    // The backend lists `grounding` (persona "Grounding", builtInOptions, inheritsFrom
    // computer_vision); the generic row path renders it with a live Test button.
    expect(SECTION).toContain('roles.map(role => {');
    expect(SECTION).toContain('const builtIns = builtInsFor(role);');
    expect(SECTION).toContain('onClick={() => runTest(role)}');
  });

  it('an inheriting seat names the seat it follows in its Default option ("follows Computer-use vision")', () => {
    expect(SECTION).toContain('const followsPersona = role.inheritsFrom ? roles.find(r => r.key === role.inheritsFrom)?.persona : undefined;');
    expect(SECTION).toContain("{followsPersona ? ` (follows ${followsPersona})` : ''}");
  });

  it('the api type carries inheritsFrom so the row can name the parent seat', () => {
    expect(API).toContain('inheritsFrom?: string;');
  });

  // 2026-11-24 (backend chat-agent/quick-lane-fast-model.ts): a Quick answers seat whose model thinks before every
  // answer has its quick turns answered on a thinking-off model — and the seat SAYS so (never a silent swap).
  it('the Quick answers seat names the model quick turns answer on, and why, when its own model always thinks first', () => {
    expect(API).toContain('quickAnswersOn?: { model: string; reason: string };');
    expect(SECTION).toContain('{role.quickAnswersOn && !dirty && (');
    expect(SECTION).toContain('data-testid="seat-quick-answers-on"');
    expect(SECTION).toContain('quick turns answer on {role.quickAnswersOn.model} — {role.quickAnswersOn.reason}');
    expect(SECTION).toContain('QUICK_LANE_NO_THINK_DISABLED=1');
  });
});

describe('ModelRolesSection — grouped seats & progressive disclosure', () => {
  it('groups active seats via groupModelRoles and collapses maintenance drawers by default', () => {
    expect(SECTION).toContain('groupModelRoles(roles)');
    expect(SECTION).toContain('data-testid={`role-group-${group.id}`}');
    // Maintenance drawers start collapsed by default
    expect(SECTION).toContain('const [providerKeysOpen, setProviderKeysOpen] = useState(false);');
    expect(SECTION).toContain('const [seatApplyOpen, setSeatApplyOpen] = useState(false);');
    expect(SECTION).toContain('const [notesOpen, setNotesOpen] = useState(false);');
    expect(SECTION).toContain('data-testid="provider-keys-drawer"');
    expect(SECTION).toContain('data-testid="seat-apply-drawer"');
    expect(SECTION).toContain('data-testid="model-roles-notes"');
    expect(SECTION).not.toContain('decisionBackends');
  });
});

describe('ModelRolesSection — Wave B94 Sovereign Strict badge', () => {
  it('reads governance.sovereignStrictMode and renders the Sovereign Strict badge only when active', () => {
    expect(API).toContain('sovereignStrictMode?: boolean');
    expect(API).toContain('response.data.data.governance?.sovereignStrictMode === true');
    expect(SECTION).toContain('const [sovereignStrict, setSovereignStrict] = useState(false);');
    expect(SECTION).toContain('data-testid="sovereign-strict-badge"');
    expect(SECTION).toContain('Sovereign Strict');
  });
});
