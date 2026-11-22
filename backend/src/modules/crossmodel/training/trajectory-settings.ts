/**
 * ENG-17 — training-data SETTINGS and CONSENT.
 *
 * Stored in the namespaced context store (memory/context-store.ts — the
 * instance's existing preferences store; no migration):
 *   ['instance','training-data'] / 'config'   → TrainingDataConfig (admin)
 *   ['user', <id>, 'training-data'] / 'state' → { choice: 'in' | 'out' } (each person)
 *
 * DEFAULTS (and why):
 *   - The instance switch is OFF. Nothing is exported or captured until an
 *     admin turns it on — exporting conversations is a decision, never a
 *     side effect of an upgrade.
 *   - Per-person default `auto`: on a SINGLE-adult instance (a personal
 *     self-host) the admin's switch is that person's own choice, so their runs
 *     are included; on a MULTI-user instance nobody's runs are included until
 *     they opt in themselves (Account → Profile → Training data). The admin may
 *     set the default to `include` / `exclude` explicitly; a person's own
 *     choice always wins.
 *   - PII redaction (e-mails, phone numbers) is ON; the system prompt is
 *     exported as a HASH only.
 *   - HARD exclusions no setting can lift: Digby Kids accounts, deleted or
 *     deactivated accounts, ghost chats (SEC-6 — a ghost chat exports nothing),
 *     and any run another excluded person wrote into.
 */

import { contentExportAllowed } from '../../../utils/telemetry/privacy';

export const TRAINING_STORE_NS: readonly string[] = ['instance', 'training-data'];
export const TRAINING_CONFIG_KEY = 'config';
export const TRAINING_CAPTURE_KEY = 'capture';
export const TRAINING_EXPORTS_NS: readonly string[] = ['instance', 'training-data', 'exports'];
export const userTrainingNs = (userId: string): string[] => ['user', userId, 'training-data'];
export const USER_TRAINING_KEY = 'state';

export type UserDefault = 'auto' | 'include' | 'exclude';
export type UserChoice = 'in' | 'out';

export interface CaptureConfig {
  /** Append each finished run to the rolling local dataset (worker cron, hourly). */
  enabled: boolean;
  /** Rolling files older than this are deleted. */
  retentionDays: number;
  /** The rolling dataset never grows past this; the oldest files go first. */
  maxMb: number;
}

export interface TrainingDataConfig {
  /** The instance switch — nothing is exported or captured while off. */
  enabled: boolean;
  userDefault: UserDefault;
  piiRedaction: boolean;
  includeSystemPrompt: boolean;
  toolResultMaxChars: number;
  textMaxChars: number;
  argsMaxChars: number;
  /** Prior conversation turns included before a chat run (context). */
  historyTurns: number;
  capture: CaptureConfig;
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_TRAINING_CONFIG: TrainingDataConfig = Object.freeze({
  enabled: false,
  userDefault: 'auto',
  piiRedaction: true,
  includeSystemPrompt: false,
  toolResultMaxChars: 8_000,
  textMaxChars: 32_000,
  argsMaxChars: 8_000,
  historyTurns: 6,
  capture: Object.freeze({ enabled: false, retentionDays: 30, maxMb: 2_048 }),
}) as TrainingDataConfig;

export const CONFIG_BOUNDS = {
  toolResultMaxChars: [500, 200_000],
  textMaxChars: [1_000, 200_000],
  argsMaxChars: [200, 100_000],
  historyTurns: [0, 50],
  retentionDays: [1, 365],
  maxMb: [16, 102_400],
} as const;

const clampInt = (v: unknown, [lo, hi]: readonly [number, number], dflt: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt;
};

/** A stored (or patched) config made whole and in-bounds. Pure. */
export function normalizeTrainingConfig(raw: unknown, base: TrainingDataConfig = DEFAULT_TRAINING_CONFIG): TrainingDataConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const cap = (r.capture && typeof r.capture === 'object' ? r.capture : {}) as Record<string, any>;
  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  return {
    enabled: bool(r.enabled, base.enabled),
    userDefault: r.userDefault === 'include' || r.userDefault === 'exclude' || r.userDefault === 'auto' ? r.userDefault : base.userDefault,
    piiRedaction: bool(r.piiRedaction, base.piiRedaction),
    includeSystemPrompt: bool(r.includeSystemPrompt, base.includeSystemPrompt),
    toolResultMaxChars: clampInt(r.toolResultMaxChars, CONFIG_BOUNDS.toolResultMaxChars, base.toolResultMaxChars),
    textMaxChars: clampInt(r.textMaxChars, CONFIG_BOUNDS.textMaxChars, base.textMaxChars),
    argsMaxChars: clampInt(r.argsMaxChars, CONFIG_BOUNDS.argsMaxChars, base.argsMaxChars),
    historyTurns: clampInt(r.historyTurns, CONFIG_BOUNDS.historyTurns, base.historyTurns),
    capture: {
      enabled: bool(cap.enabled, base.capture.enabled),
      retentionDays: clampInt(cap.retentionDays, CONFIG_BOUNDS.retentionDays, base.capture.retentionDays),
      maxMb: clampInt(cap.maxMb, CONFIG_BOUNDS.maxMb, base.capture.maxMb),
    },
    ...(typeof r.updatedAt === 'string' ? { updatedAt: r.updatedAt } : base.updatedAt ? { updatedAt: base.updatedAt } : {}),
    ...(typeof r.updatedBy === 'string' ? { updatedBy: r.updatedBy } : base.updatedBy ? { updatedBy: base.updatedBy } : {}),
  };
}

// ── Consent (pure) ───────────────────────────────────────────────────────────

export type ExclusionReason =
  | 'instance_off' | 'kid' | 'deleted' | 'deactivated' | 'opted_out' | 'not_opted_in'
  | 'ghost' | 'author_excluded' | 'benchmark_canary' | 'no_steps' | 'filtered'
  // SUP-4: a meeting chat carries what other people in the meeting said (they never consented).
  | 'meeting'
  // SUP-6: a team agent's run carries other people's content — the owner's
  // responsibilities and team learnings other members proposed and managers
  // approved — so every run of a team agent's chats (from its first publish on)
  // is out, whoever's thread it is.
  | 'team_agent'
  // AGT-8: the run searched synced work files (other people's documents under their org's sharing rules).
  | 'work_files';

export interface UserConsentFacts {
  isChild: boolean;
  deleted: boolean;
  active: boolean;
  choice: UserChoice | null;
}

/** Does a person with no choice of their own count as included? `auto` = only on a single-adult instance. */
export function defaultIncluded(cfg: Pick<TrainingDataConfig, 'userDefault'>, adultUsers: number): boolean {
  if (cfg.userDefault === 'include') return true;
  if (cfg.userDefault === 'exclude') return false;
  return adultUsers <= 1;
}

export type ConsentVerdict = { included: true; via: 'opted_in' | 'default' } | { included: false; reason: ExclusionReason };

/** May this person's runs be exported? Hard exclusions first, then their own choice, then the default. */
export function resolveConsent(facts: UserConsentFacts | null, cfg: Pick<TrainingDataConfig, 'enabled' | 'userDefault'>, adultUsers: number): ConsentVerdict {
  if (!cfg.enabled) return { included: false, reason: 'instance_off' };
  if (!facts) return { included: false, reason: 'deleted' };
  if (facts.isChild) return { included: false, reason: 'kid' };
  if (facts.deleted) return { included: false, reason: 'deleted' };
  if (!facts.active) return { included: false, reason: 'deactivated' };
  if (facts.choice === 'out') return { included: false, reason: 'opted_out' };
  if (facts.choice === 'in') return { included: true, via: 'opted_in' };
  return defaultIncluded(cfg, adultUsers) ? { included: true, via: 'default' } : { included: false, reason: 'not_opted_in' };
}

/**
 * SEC-6's content gate, reused: a run whose content telemetry could not
 * export (a ghost chat, a kid account) is never a training line either.
 */
export function sec6ContentAllowed(facts: { ghost: boolean; kid: boolean }): boolean {
  return contentExportAllowed(true, { ghost: facts.ghost, kid: facts.kid, userId: null });
}

// ── Store access (lazy import: the pure half above stays DB-free) ────────────

async function store() {
  return import('../memory/context-store');
}

export async function getTrainingConfig(): Promise<TrainingDataConfig> {
  try {
    const { storeGet } = await store();
    return normalizeTrainingConfig(await storeGet<Record<string, unknown>>([...TRAINING_STORE_NS], TRAINING_CONFIG_KEY));
  } catch {
    return normalizeTrainingConfig(null);
  }
}

export async function saveTrainingConfig(patch: Record<string, unknown>, byUserId: string | null): Promise<TrainingDataConfig> {
  const { storeGet, storePut } = await store();
  const current = normalizeTrainingConfig(await storeGet<Record<string, unknown>>([...TRAINING_STORE_NS], TRAINING_CONFIG_KEY));
  const merged = normalizeTrainingConfig({ ...patch, capture: { ...current.capture, ...((patch.capture as object) ?? {}) } }, current);
  const next: TrainingDataConfig = { ...merged, updatedAt: new Date().toISOString(), ...(byUserId ? { updatedBy: byUserId } : {}) };
  await storePut([...TRAINING_STORE_NS], TRAINING_CONFIG_KEY, next as unknown as Record<string, unknown>);
  return next;
}

export async function getUserChoice(userId: string): Promise<UserChoice | null> {
  try {
    const { storeGet } = await store();
    const row = await storeGet<{ choice?: unknown }>(userTrainingNs(userId), USER_TRAINING_KEY);
    return row?.choice === 'in' || row?.choice === 'out' ? row.choice : null;
  } catch {
    return null;
  }
}

/** `null` clears the person's choice (back to the instance default). */
export async function setUserChoice(userId: string, choice: UserChoice | null): Promise<void> {
  const { storePut, storeDelete } = await store();
  if (choice === null) {
    await storeDelete(userTrainingNs(userId), USER_TRAINING_KEY);
    return;
  }
  await storePut(userTrainingNs(userId), USER_TRAINING_KEY, { choice, updatedAt: new Date().toISOString() });
}
