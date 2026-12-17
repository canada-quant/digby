/**
 * Skills (ENG-6) — API client for the caller's user-scope SKILL.md skills.
 *
 *   GET    /crossmodel/skills         → { skills (no bodies), limit }
 *   POST   /crossmodel/skills         → the saved skill (201)
 *   POST   /crossmodel/skills/import  → the saved skill + the front-matter keys Digby ignored (201)
 *   GET    /crossmodel/skills/:id     → one skill, with its body
 *   PATCH  /crossmodel/skills/:id     → the updated skill
 *   DELETE /crossmodel/skills/:id
 *
 * Every route is scoped to the signed-in user server-side; child accounts get
 * 403. Errors: 400 (bounds / an invalid SKILL.md / the 50-skill cap), 404 (not
 * yours or gone), 409 (you already have a skill with that name), 422 (ENG-20:
 * the scan found a blocking problem — the body carries the findings).
 *
 * ENG-20 adds the signed skill registry (browse / install / update), the
 * skills Digby proposed (review), and the registry admin (publish / import /
 * export / revoke). Private adds the BUILT-IN skill library (browse / read /
 * hide one) — skillLibraryApi.
 *
 * Ported from the public repo (canada-quant/digby b9dda22, PR #90 — ENG-6;
 * 3a57e9c, PR #132 — ENG-20).
 */

import apiClient from '../api-client';

export interface UserSkillSummary {
  id: string;
  /** The skill name (lowercase letters, digits, hyphens). */
  name: string;
  /** The one line the agent reads to decide when to use the skill. */
  description: string;
  createdAt: string;
  updatedAt: string;
  /** ENG-20: the last save's scan (verdict + counts); null before its first scan. */
  scan?: ScanBadgeInfo | null;
}

export interface UserSkill extends UserSkillSummary {
  /** The Markdown instructions the agent loads on demand. */
  body: string;
  /** ENG-20: the full scan of the last save (findings with line refs). */
  scan?: ScanSummary | null;
}

export interface UserSkillInput {
  name: string;
  description: string;
  body: string;
}

export interface UserSkillList {
  skills: UserSkillSummary[];
  /** The per-user cap (50). */
  limit: number;
}

export const skillsApi = {
  list: async (): Promise<UserSkillList> => {
    const response = await apiClient.get('/crossmodel/skills');
    return response.data.data;
  },

  get: async (id: string): Promise<UserSkill> => {
    const response = await apiClient.get(`/crossmodel/skills/${encodeURIComponent(id)}`);
    return response.data.data;
  },

  create: async (input: UserSkillInput): Promise<UserSkill> => {
    const response = await apiClient.post('/crossmodel/skills', input);
    return response.data.data;
  },

  importSkillMd: async (content: string): Promise<UserSkill & { ignoredKeys: string[] }> => {
    const response = await apiClient.post('/crossmodel/skills/import', { content });
    return response.data.data;
  },

  update: async (id: string, patch: Partial<UserSkillInput>): Promise<UserSkill> => {
    const response = await apiClient.patch(`/crossmodel/skills/${encodeURIComponent(id)}`, patch);
    return response.data.data;
  },

  remove: async (id: string): Promise<void> => {
    await apiClient.delete(`/crossmodel/skills/${encodeURIComponent(id)}`);
  },
};

/** The bounds the server enforces (user-skills.service.ts), mirrored for instant feedback. */
export const SKILL_LIMITS = Object.freeze({
  nameMax: 64,
  descriptionMax: 1024,
  /** UTF-8 bytes in the instructions (and in an imported SKILL.md). */
  bodyMaxBytes: 64 * 1024,
});

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** UTF-8 byte length (the unit the 64 KB limit is stated in). */
export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * The server's own sentence for a refused request (its `error`, or the first
 * zod issue on a 400 "Validation error"), else the fallback.
 */
export function skillApiErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  return fallback;
}

// ── ENG-20: scans, the signed registry, suggestions, the registry admin ─────

export type ScanVerdict = 'clean' | 'warn' | 'block';
export type ScanSeverity = 'block' | 'warn';
export type ScanCategory = 'secret' | 'exfiltration' | 'safety_bypass' | 'remote_code' | 'obfuscation' | 'prompt_injection' | 'hidden_unicode';

export interface ScanFinding {
  rule: string;
  category: ScanCategory;
  severity: ScanSeverity;
  field: 'name' | 'description' | 'body';
  line: number;
  column: number;
  /** English sentence from the server (the UI shows its own copy per category). */
  message: string;
  /** Masked: a secret is never sent back, only its first characters and length. */
  excerpt: string;
}

export interface ScanBadgeInfo {
  verdict: ScanVerdict;
  counts: { block: number; warn: number };
}

export interface ScanSummary extends ScanBadgeInfo {
  findings: ScanFinding[];
  truncated: boolean;
  scannerVersion: string;
  scannedAt: string | null;
  override: { byId: string | null; reason: string; at: string | null } | null;
}

/** A 422 from a save the scan refused: { error, code, needsOverride, scan }. Null for any other error. */
export function scanErrorOf(err: unknown): { message: string; needsOverride: boolean; scan: ScanSummary } | null {
  const res = (err as { response?: { status?: number; data?: { error?: string; needsOverride?: boolean; scan?: ScanSummary } } })?.response;
  if (res?.status !== 422 || !res.data?.scan) return null;
  return { message: res.data.error ?? '', needsOverride: res.data.needsOverride === true, scan: res.data.scan };
}

export type SignatureStatus = 'verified' | 'tampered' | 'untrusted_key' | 'malformed';
export type VersionState = 'ok' | 'tampered' | 'untrusted_key' | 'malformed' | 'revoked' | 'blocked';

export interface RegistryVersion {
  id: string;
  version: string;
  description: string;
  author: string;
  createdAt: string | null;
  keyId: string;
  source: 'published' | 'imported' | string;
  importedFrom: string | null;
  signature: SignatureStatus;
  state: VersionState;
  revoked: { at: string | null; reason: string | null } | null;
  scan: ScanSummary | null;
  installs?: number;
}

export interface RegistryInstall {
  versionId: string;
  version: string;
  state: VersionState;
  stateMessage: string;
  installedAt: string | null;
  updateAvailable: { versionId: string; version: string } | null;
}

export interface RegistrySkillItem {
  id: string;
  name: string;
  description: string;
  latest: {
    id: string; version: string; author: string; createdAt: string | null; source: string; importedFrom: string | null;
    signature: SignatureStatus; state: VersionState; keyId: string; scan: ScanBadgeInfo | null;
  } | null;
  installed: RegistryInstall | null;
}

export interface RegistrySkillDetail extends RegistrySkillItem {
  body: string;
  scan: ScanSummary | null;
  versions: RegistryVersion[];
}

export interface RegistryList {
  skills: RegistrySkillItem[];
  installed: number;
  limit: number;
}

export type SuggestionStatus = 'pending' | 'accepted' | 'rejected';

export interface SkillSuggestionSummary {
  id: string;
  name: string;
  description: string;
  rationale: string;
  trigger: 'user_request' | 'reusable';
  status: SuggestionStatus;
  sourceChatId: string | null;
  agent: { id: string | null; name: string } | null;
  acceptedSkillId: string | null;
  createdAt: string;
  decidedAt: string | null;
  scan: ScanBadgeInfo | null;
}

export interface SkillSuggestion extends Omit<SkillSuggestionSummary, 'scan'> {
  body: string;
  scan: ScanSummary | null;
}

export interface SuggestionList {
  pending: SkillSuggestionSummary[];
  recent: SkillSuggestionSummary[];
  limit: number;
}

export const skillRegistryApi = {
  list: async (): Promise<RegistryList> => (await apiClient.get('/crossmodel/skill-registry')).data.data,
  get: async (id: string): Promise<RegistrySkillDetail> => (await apiClient.get(`/crossmodel/skill-registry/${encodeURIComponent(id)}`)).data.data,
  install: async (id: string, versionId?: string): Promise<RegistrySkillItem> =>
    (await apiClient.post(`/crossmodel/skill-registry/${encodeURIComponent(id)}/install`, versionId ? { versionId } : {})).data.data,
  update: async (id: string, versionId?: string): Promise<RegistrySkillItem> =>
    (await apiClient.patch(`/crossmodel/skill-registry/${encodeURIComponent(id)}/install`, versionId ? { versionId } : {})).data.data,
  uninstall: async (id: string): Promise<void> => { await apiClient.delete(`/crossmodel/skill-registry/${encodeURIComponent(id)}/install`); },
};

export const skillSuggestionsApi = {
  list: async (): Promise<SuggestionList> => (await apiClient.get('/crossmodel/skill-suggestions')).data.data,
  get: async (id: string): Promise<SkillSuggestion> => (await apiClient.get(`/crossmodel/skill-suggestions/${encodeURIComponent(id)}`)).data.data,
  update: async (id: string, patch: Partial<UserSkillInput>): Promise<SkillSuggestion> =>
    (await apiClient.patch(`/crossmodel/skill-suggestions/${encodeURIComponent(id)}`, patch)).data.data,
  accept: async (id: string, patch: Partial<UserSkillInput> = {}): Promise<{ suggestion: SkillSuggestion; skill: UserSkill }> =>
    (await apiClient.post(`/crossmodel/skill-suggestions/${encodeURIComponent(id)}/accept`, patch)).data.data,
  reject: async (id: string): Promise<SkillSuggestion> => (await apiClient.post(`/crossmodel/skill-suggestions/${encodeURIComponent(id)}/reject`)).data.data,
  remove: async (id: string): Promise<void> => { await apiClient.delete(`/crossmodel/skill-suggestions/${encodeURIComponent(id)}`); },
};

export interface TrustedKey {
  keyId: string;
  label: string;
  source: 'signing' | 'env' | 'file';
  publicKey: string;
}

export interface RegistryAdminView {
  publishing: { enabled: boolean; reason: string | null };
  keys: { signingKeyId: string | null; trusted: TrustedKey[]; problems: string[]; importsEnabled: boolean };
  skills: Array<{ id: string; name: string; latestVersion: string | null; versions: RegistryVersion[] }>;
}

export interface ImportEntryResult {
  index: number;
  name: string | null;
  version: string | null;
  keyId: string | null;
  status: 'imported' | 'ready' | 'present' | 'refused';
  reason: string | null;
  signature: SignatureStatus | null;
  scan: ScanSummary | null;
  needsOverride: boolean;
}

export interface ImportResult {
  dryRun: boolean;
  issuer: string | null;
  results: ImportEntryResult[];
  counts: { imported: number; ready: number; present: number; refused: number };
}

export interface PublishInput extends Partial<UserSkillInput> {
  content?: string;
  version?: string;
  override?: { reason: string } | null;
}

export const skillRegistryAdminApi = {
  get: async (): Promise<RegistryAdminView> => (await apiClient.get('/crossmodel/admin/skill-registry')).data.data,
  scan: async (input: { name: string; description: string; body: string } | { content: string }): Promise<ScanSummary> =>
    (await apiClient.post('/crossmodel/admin/skill-registry/scan', input)).data.data,
  publish: async (input: PublishInput): Promise<RegistryVersion & { name: string }> =>
    (await apiClient.post('/crossmodel/admin/skill-registry/publish', input)).data.data,
  importBundle: async (bundle: string, opts: { dryRun?: boolean; override?: { reason: string } | null } = {}): Promise<ImportResult> =>
    (await apiClient.post('/crossmodel/admin/skill-registry/import', { bundle, ...(opts.dryRun ? { dryRun: true } : {}), ...(opts.override ? { override: opts.override } : {}) })).data.data,
  exportBundle: async (): Promise<unknown> => (await apiClient.get('/crossmodel/admin/skill-registry/export')).data,
  revoke: async (versionId: string, reason: string): Promise<RegistryVersion> =>
    (await apiClient.post(`/crossmodel/admin/skill-registry/versions/${encodeURIComponent(versionId)}/revoke`, { reason })).data.data,
};

/** Where to open the chat a suggestion came from. */
export function suggestionChatHref(chatId: string): string {
  return `/?chatId=${encodeURIComponent(chatId)}`;
}

// ── The BUILT-IN skill library (private addition) ───────────────────────────

export type LibrarySurface = 'any' | 'coding';

export interface LibrarySkillSummary {
  name: string;
  description: string;
  /** The kind of task it is grouped under (e.g. "Documents & data"). */
  category: string;
  /** 'coding' ⇒ offered only in coding sessions (it needs a workspace). */
  surface: LibrarySurface;
  /** The first 12 hex of the shipped file's sha256. */
  version: string;
  /** You hid it: Digby does not list it in your chats and sessions. */
  hidden: boolean;
  /** You have a skill of your own with this name, which replaces it. */
  customized: boolean;
}

export interface LibrarySkill extends LibrarySkillSummary {
  body: string;
}

export interface LibraryList {
  /** false when an operator switched the library off on this server. */
  enabled: boolean;
  categories: string[];
  skills: LibrarySkillSummary[];
}

export const skillLibraryApi = {
  list: async (): Promise<LibraryList> => (await apiClient.get('/crossmodel/skill-library')).data.data,
  get: async (name: string): Promise<LibrarySkill> => (await apiClient.get(`/crossmodel/skill-library/${encodeURIComponent(name)}`)).data.data,
  setHidden: async (name: string, hidden: boolean): Promise<LibrarySkillSummary> =>
    (await apiClient.put(`/crossmodel/skill-library/${encodeURIComponent(name)}/hidden`, { hidden })).data.data,
};

// ── Skill ROI, 90-Day Curator & `/learn` Quick-Capture (Wave 1B · B5c) ──────

export type SkillRoiTier = 'high' | 'neutral' | 'needs_review' | 'stale';
export type SkillCurationAction = 'keep' | 'propose_edit' | 'propose_retire';
export type SkillCuratorDecision = 'keep' | 'archive';

export interface SkillRoiStats {
  skillKey: string;
  verifiedCompletions: number;
  ownerEdits: number;
  rejections: number;
  errors: number;
  avgLatencyMs: number | null;
  firstUsedAt: string | null;
  lastUsedAt: string | null;
  lastNote: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SkillRoiScore {
  score: number;
  tier: SkillRoiTier;
  totalOutcomes: number;
  verifiedCompletionRate: number | null;
  negativeRate: number | null;
  daysSinceLastUse: number | null;
  reason: string;
}

export interface CuratedSkillItem {
  skillKey: string;
  title: string;
  source: 'user_skill' | 'procedural_learning' | 'tracked';
  skillId: string | null;
  learningId: string | null;
  stats: SkillRoiStats;
  roi: SkillRoiScore;
  action: SkillCurationAction;
  recommendation: string;
}

export interface SkillCurationReport {
  generatedAt: string;
  windowDays: number;
  nonDestructive: true;
  summary: {
    totalTracked: number;
    keepCount: number;
    proposeEditCount: number;
    proposeRetireCount: number;
    highRoiCount: number;
  };
  skills: CuratedSkillItem[];
  keep: CuratedSkillItem[];
  proposeEdit: CuratedSkillItem[];
  proposeRetire: CuratedSkillItem[];
}

export interface LearnSkillInput {
  title: string;
  instruction: string;
  triggerHint?: string;
  sourceChatId?: string | null;
}

export interface LearnSkillResult {
  id: string;
  key: string;
  title: string;
  instruction: string;
  triggerHint: string;
  status: 'proposed';
  secretsRedacted: boolean;
  deduplicated?: boolean;
  scan?: { verdict: ScanVerdict; warnings: number };
  roi: SkillRoiScore;
}

export interface SkillCuratorActionResult {
  skillKey: string;
  action: SkillCuratorDecision;
  archived: boolean;
  deletedSkillId: string | null;
  stats: SkillRoiStats;
  roi: SkillRoiScore;
}

export const skillRoiApi = {
  getRoi: async (): Promise<SkillCurationReport> =>
    (await apiClient.get('/crossmodel/skills/roi')).data.data,
  getCurator: async (): Promise<SkillCurationReport> =>
    (await apiClient.get('/crossmodel/skills/curator')).data.data,
  learn: async (input: LearnSkillInput): Promise<LearnSkillResult> =>
    (await apiClient.post('/crossmodel/skills/learn', input)).data.data,
  curatorAction: async (skillKey: string, action: SkillCuratorDecision): Promise<SkillCuratorActionResult> =>
    (await apiClient.post('/crossmodel/skills/curator/action', { skillKey, action })).data.data,
};
