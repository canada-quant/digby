/**
 * G20 — Prompt-Built Live Refreshable Home Panels service.
 *
 * Persists up to 6 pinned live widgets per user in `context-store.ts` under
 * namespace `['home-panels', 'user', userId]` (zero Prisma schema edits).
 *
 * Supported panel kinds:
 *   - `commitments`   — caller's open `NamedAgentFinding` commitments/loops
 *   - `routines`      — caller's enabled `ChatSchedule` jobs with `cronHuman`
 *   - `calendar`      — bounded live snapshot of today's connected calendar
 *   - `plaid`         — read-only snapshot of connected Plaid accounts & recent spending
 *   - `mcp`           — read-only health & safe snapshot of caller's configured MCP server(s)
 *   - `custom_prompt` — lightweight, non-blocking workspace snapshot for a
 *                       user-authored prompt (opens in chat for full LLM run)
 *
 * SECURITY & TENANCY:
 *   - Every read/write is strictly scoped to `viewer.userId`.
 *   - Non-admin viewers never see internal supervisor/fleet chats or schedules.
 *   - Raw 36-char UUIDs and harness prefixes are scrubbed from all panel text.
 *   - Plaid panels NEVER leak account numbers, masked digits, or access tokens.
 *   - MCP panels are strictly READ-ONLY — mutating/destructive tools NEVER execute.
 */

import crypto from 'crypto';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { humanizeCron } from '../../digby/coding/cron-next';
import { storeGet, storePut } from '../memory/context-store';
import { redactOutboundSecrets } from '../../digby/platform/secret-scan';

// ── Constants & limits ───────────────────────────────────────────────────────

export const HOME_PANEL_KINDS = ['commitments', 'routines', 'calendar', 'plaid', 'mcp', 'custom_prompt'] as const;
export type HomePanelKind = (typeof HOME_PANEL_KINDS)[number];

export const HOME_PANELS_LIMITS = Object.freeze({
  maxPanelsPerUser: 6,
  maxItemsPerPanel: 8,
  defaultRefreshIntervalMin: 30,
  minRefreshIntervalMin: 5,
  maxRefreshIntervalMin: 1440,
  titleMax: 80,
  promptMax: 600,
  mcpServerIdMax: 80,
  summaryMax: 240,
  itemTitleMax: 120,
  itemSubtitleMax: 160,
  itemMetaMax: 80,
});

export const HOME_PANELS_STORE_KEY = 'panels';

export function homePanelsNamespace(userId: string): string[] {
  return ['home-panels', 'user', userId];
}

// ── Public DTOs ──────────────────────────────────────────────────────────────

export interface HomePanelItem {
  id: string;
  title: string;
  subtitle?: string | null;
  meta?: string | null;
  status?: string | null;
  chatId?: string | null;
  dueAt?: string | null;
}

export interface HomePanel {
  id: string;
  title: string;
  kind: HomePanelKind;
  prompt?: string;
  /** Optional MCP server id, slug, or label for `kind: 'mcp'` panels. */
  mcpServerId?: string;
  refreshIntervalMin: number;
  lastRefreshedAt: string | null;
  cachedSummary?: string;
  items?: HomePanelItem[];
  createdAt: string;
}

export interface PinHomePanelInput {
  kind: HomePanelKind;
  title?: string;
  prompt?: string;
  mcpServerId?: string;
  refreshIntervalMin?: number;
}

export interface HomePanelsViewer {
  userId: string;
  isAdmin?: boolean;
}

export interface PlaidPanelAccount {
  id?: string;
  institution?: string;
  name: string;
  subtype?: string;
  balance?: string;
}

export interface PlaidPanelTransaction {
  id?: string;
  merchant: string;
  amount: string;
  date?: string;
}

export interface PlaidPanelSnapshot {
  connected: boolean;
  institutions?: string[];
  accounts?: PlaidPanelAccount[];
  recentSpendingSummary?: string;
  recentTransactions?: PlaidPanelTransaction[];
  error?: string;
}

export interface McpPanelToolInfo {
  name: string;
  description?: string;
  readOnly: boolean;
  destructive?: boolean;
}

export interface McpPanelServerInfo {
  id: string;
  name: string;
  slug: string;
  enabled: boolean;
  status: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  lastCheckAt?: string | null;
  lastOkAt?: string | null;
  lastError?: string | null;
  tools: McpPanelToolInfo[];
}

export interface McpPanelSnapshot {
  servers: McpPanelServerInfo[];
  disabled?: boolean;
  readOnlySnapshot?: {
    serverId?: string;
    toolName: string;
    summary: string;
    fetchedAt?: string;
  } | null;
}

export interface HomePanelsDeps {
  now?: Date;
  loadCalendar?: (userId: string) => Promise<{
    connected?: boolean;
    events?: Array<{
      id?: string;
      title?: string;
      startTime?: string;
      location?: string;
      source?: string;
      startEpoch?: number;
    }>;
    error?: string;
  }>;
  loadPlaid?: (userId: string) => Promise<PlaidPanelSnapshot>;
  loadMcp?: (userId: string, opts: { serverId?: string; prompt?: string }) => Promise<McpPanelSnapshot>;
  /** Optional read-only MCP tool runner (STRICTLY guarded by `isSafeReadOnlyMcpTool`). */
  executeReadOnlyMcpTool?: (userId: string, serverId: string, toolName: string) => Promise<string | null>;
}

interface StoredHomePanelsDoc {
  version: 1;
  panels: HomePanel[];
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const INTERNAL_ID_RE = /\b(?:cf|oq|br|cr|run)_[0-9a-z-]{6,}\b/gi;
const HARNESS_PREFIX_RE = /^(?:\[(?:PROACTIVE PASS|SCHEDULED(?:\s+RUN)?|SYSTEM|HARNESS|WAKE|AUTO)[^\]]*\]\s*)+/i;
const MARKDOWN_PREFIX_RE = /^(?:#+\s+|[-*•]\s+)/;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where',
  'your', 'have', 'been', 'will', 'about', 'into', 'over', 'after', 'before',
  'show', 'list', 'give', 'tell', 'make', 'check', 'summary', 'summarize', 'today',
  'update', 'status', 'latest', 'recent', 'open', 'my', 'all', 'any', 'are', 'was',
]);

export function cleanPanelText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\r?\n+/g, ' ')
    .replace(HARNESS_PREFIX_RE, '')
    .replace(MARKDOWN_PREFIX_RE, '')
    .replace(UUID_RE, '')
    .replace(INTERNAL_ID_RE, '')
    .replace(/[`*_~]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·—–:,-]+|[\s·—–:,-]+$/g, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function defaultTitleForKind(kind: HomePanelKind, prompt?: string): string {
  switch (kind) {
    case 'commitments':
      return 'Open commitments';
    case 'routines':
      return 'Active routines';
    case 'calendar':
      return "Today's calendar";
    case 'plaid':
      return 'Bank & spending';
    case 'mcp':
      return 'MCP sources';
    case 'custom_prompt': {
      const derived = cleanPanelText(prompt, 56);
      return derived || 'Custom panel';
    }
  }
}

const PLAID_TOKEN_RE = /\b(?:access|public|link)-(?:sandbox|development|production)-[0-9a-z-]+\b/gi;
const PLAID_ITEM_ID_RE = /\bitem_[0-9a-zA-Z_-]{6,}\b/g;
const MASKED_ACCT_RE = /\(?[*•xX]{2,}\d{2,4}\)?/g;
const LABELED_ACCT_RE = /\b(?:account|routing|iban|card)\s*(?:#|no\.?|number)?\s*[:#-]?\s*[*•xX\d-]{4,}\b/gi;
const LONG_DIGIT_RUN_RE = /\b(?:\d[\s-]?){6,}\d\b/g;

/**
 * Scrub Plaid tokens, account/routing numbers, and masked digits (`****1234`)
 * from panel text so financial panels NEVER leak raw credentials or numbers. Pure.
 */
export function scrubPlaidSensitiveText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return redactOutboundSecrets(raw)
    .text
    .replace(PLAID_TOKEN_RE, '')
    .replace(PLAID_ITEM_ID_RE, '')
    .replace(LABELED_ACCT_RE, '')
    .replace(MASKED_ACCT_RE, '')
    .replace(LONG_DIGIT_RUN_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const MUTATING_MCP_TOOL_RE =
  /(?:^|[_-])(?:create|add|new|insert|write|update|edit|modify|set|put|patch|delete|del|remove|rm|drop|destroy|purge|clear|reset|send|post|reply|publish|deploy|merge|push|commit|trigger|exec|execute|mutate|pay|charge|transfer|refund|cancel|revoke|archive|close|approve|reject)(?:$|[_-])/i;

/**
 * Strict read-only guard for MCP home panels: returns true ONLY when a tool is
 * explicitly annotated read-only, non-destructive, AND its name contains no
 * mutating verbs. Pure.
 */
export function isSafeReadOnlyMcpTool(tool: {
  name?: string;
  readOnly?: boolean;
  destructive?: boolean;
}): boolean {
  if (!tool || tool.readOnly !== true || tool.destructive === true) return false;
  const name = String(tool.name ?? '').trim();
  if (!name) return false;
  return !MUTATING_MCP_TOOL_RE.test(name);
}

function cleanMcpServerId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, HOME_PANELS_LIMITS.mcpServerIdMax);
  return cleaned || undefined;
}

function parsePlaidAccountsText(raw: string): PlaidPanelAccount[] {
  if (!raw || !raw.trim()) return [];
  const accounts: PlaidPanelAccount[] = [];
  let currentInst = '';
  let current: PlaidPanelAccount | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('[')) continue;
    if (!line.startsWith('•') && line.endsWith(':') && !/^(?:Account|Balance|Available|Current|Limit):/i.test(line)) {
      if (current) accounts.push(current);
      current = null;
      currentInst = scrubPlaidSensitiveText(line.slice(0, -1));
      continue;
    }
    if (line.startsWith('•')) {
      if (current) accounts.push(current);
      const body = line.slice(1).trim();
      const subMatch = /\(([^()]+)\)\s*$/.exec(body);
      const rawName = subMatch ? body.slice(0, subMatch.index).trim() : body;
      const subtype = subMatch ? scrubPlaidSensitiveText(subMatch[1]) : undefined;
      current = {
        institution: currentInst || undefined,
        name: scrubPlaidSensitiveText(rawName) || 'Linked account',
        ...(subtype ? { subtype } : {}),
      };
      continue;
    }
    if (current && /^(?:Balance|Current):/i.test(line)) {
      const val = line.replace(/^(?:Balance|Current):\s*/i, '').trim();
      if (val && val !== 'N/A') current.balance = scrubPlaidSensitiveText(val);
    }
  }
  if (current) accounts.push(current);
  return accounts.slice(0, HOME_PANELS_LIMITS.maxItemsPerPanel);
}

function parsePlaidRecentTransactions(raw: string): { summary?: string; transactions: PlaidPanelTransaction[] } {
  if (!raw || !raw.trim()) return { transactions: [] };
  const transactions: PlaidPanelTransaction[] = [];
  let current: PlaidPanelTransaction | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('[')) continue;
    if (line.startsWith('•')) {
      if (current) transactions.push(current);
      const body = line.slice(1).trim();
      const parts = body.split(/\s+—\s+/);
      current = {
        date: parts.length > 1 ? scrubPlaidSensitiveText(parts[0]) : undefined,
        merchant: scrubPlaidSensitiveText(parts.length > 1 ? parts.slice(1).join(' — ') : body) || 'Transaction',
        amount: '',
      };
      continue;
    }
    if (current && /^Amount:/i.test(line)) {
      current.amount = scrubPlaidSensitiveText(line.replace(/^Amount:\s*/i, '').trim());
    }
  }
  if (current) transactions.push(current);
  const valid = transactions.filter((t) => t.merchant && t.amount).slice(0, 4);
  const summary = valid.length > 0
    ? `${valid.length} recent ${valid.length === 1 ? 'transaction' : 'transactions'} in the last 14 days`
    : undefined;
  return { summary, transactions: valid };
}

function clampRefreshInterval(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : HOME_PANELS_LIMITS.defaultRefreshIntervalMin;
  return Math.max(HOME_PANELS_LIMITS.minRefreshIntervalMin, Math.min(n, HOME_PANELS_LIMITS.maxRefreshIntervalMin));
}

function formatCadenceLabel(row: {
  kind?: string | null;
  cronExpr?: string | null;
  timezone?: string | null;
  intervalSec?: number | null;
}): string {
  if (row.cronExpr) {
    const human = humanizeCron(row.cronExpr, row.timezone ?? undefined);
    if (human) return human;
  }
  if (row.kind === 'once') return 'One-time';
  if (typeof row.intervalSec === 'number' && row.intervalSec > 0) {
    if (row.intervalSec % 86400 === 0) {
      const days = row.intervalSec / 86400;
      return days === 1 ? 'Every day' : `Every ${days} days`;
    }
    if (row.intervalSec % 3600 === 0) {
      const hrs = row.intervalSec / 3600;
      return hrs === 1 ? 'Every hour' : `Every ${hrs} hours`;
    }
    const mins = Math.max(1, Math.round(row.intervalSec / 60));
    return `Every ${mins} min`;
  }
  return 'Recurring';
}

function toNullableIso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  if (d instanceof Date && Number.isFinite(d.getTime())) return d.toISOString();
  if (typeof d === 'string') {
    const parsed = new Date(d);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  }
  return null;
}

function normalizeStoredPanel(raw: unknown): HomePanel | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id.trim()) return null;
  if (typeof obj.kind !== 'string' || !(HOME_PANEL_KINDS as readonly string[]).includes(obj.kind)) return null;
  const kind = obj.kind as HomePanelKind;
  const prompt = typeof obj.prompt === 'string' && obj.prompt.trim()
    ? cleanPanelText(obj.prompt, HOME_PANELS_LIMITS.promptMax)
    : undefined;
  const mcpServerId = kind === 'mcp' ? cleanMcpServerId(obj.mcpServerId) : undefined;
  const title = cleanPanelText(obj.title, HOME_PANELS_LIMITS.titleMax) || defaultTitleForKind(kind, prompt);
  const items: HomePanelItem[] | undefined = Array.isArray(obj.items)
    ? obj.items
        .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object' && !Array.isArray(it)))
        .slice(0, HOME_PANELS_LIMITS.maxItemsPerPanel)
        .map((it, idx) => ({
          id: typeof it.id === 'string' && it.id.trim() ? it.id.trim().slice(0, 80) : `item-${idx}`,
          title: cleanPanelText(it.title, HOME_PANELS_LIMITS.itemTitleMax) || 'Item',
          ...(typeof it.subtitle === 'string' && it.subtitle.trim()
            ? { subtitle: cleanPanelText(it.subtitle, HOME_PANELS_LIMITS.itemSubtitleMax) }
            : {}),
          ...(typeof it.meta === 'string' && it.meta.trim()
            ? { meta: cleanPanelText(it.meta, HOME_PANELS_LIMITS.itemMetaMax) }
            : {}),
          ...(typeof it.status === 'string' && it.status.trim()
            ? { status: it.status.trim().slice(0, 40) }
            : {}),
          ...(typeof it.chatId === 'string' && it.chatId.trim()
            ? { chatId: it.chatId.trim().slice(0, 80) }
            : {}),
          ...(typeof it.dueAt === 'string' && it.dueAt.trim()
            ? { dueAt: toNullableIso(it.dueAt) }
            : {}),
        }))
    : undefined;

  return {
    id: obj.id.trim().slice(0, 80),
    title,
    kind,
    ...(prompt ? { prompt } : {}),
    ...(mcpServerId ? { mcpServerId } : {}),
    refreshIntervalMin: clampRefreshInterval(obj.refreshIntervalMin),
    lastRefreshedAt: toNullableIso(obj.lastRefreshedAt as string | Date | null | undefined),
    ...(typeof obj.cachedSummary === 'string' && obj.cachedSummary.trim()
      ? { cachedSummary: cleanPanelText(obj.cachedSummary, HOME_PANELS_LIMITS.summaryMax) }
      : {}),
    ...(items ? { items } : {}),
    createdAt: toNullableIso(obj.createdAt as string | Date | null | undefined) ?? new Date(0).toISOString(),
  };
}

function extractPromptKeywords(prompt: string): string[] {
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return [...new Set(words)].slice(0, 8);
}

// ── Store helpers ────────────────────────────────────────────────────────────

async function readUserPanels(userId: string): Promise<HomePanel[]> {
  const raw = await storeGet<StoredHomePanelsDoc>(homePanelsNamespace(userId), HOME_PANELS_STORE_KEY);
  if (!raw || !Array.isArray(raw.panels)) return [];
  const normalized: HomePanel[] = [];
  for (const entry of raw.panels) {
    const p = normalizeStoredPanel(entry);
    if (p) normalized.push(p);
    if (normalized.length >= HOME_PANELS_LIMITS.maxPanelsPerUser) break;
  }
  return normalized;
}

async function writeUserPanels(userId: string, panels: HomePanel[]): Promise<void> {
  const doc: StoredHomePanelsDoc = {
    version: 1,
    panels: panels.slice(0, HOME_PANELS_LIMITS.maxPanelsPerUser),
  };
  await storePut(
    homePanelsNamespace(userId),
    HOME_PANELS_STORE_KEY,
    doc as unknown as Record<string, unknown>,
  );
}

// ── Snapshot builders (per panel kind) ───────────────────────────────────────

async function defaultLoadCalendar(userId: string) {
  if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) {
    return { connected: false, events: [] };
  }
  try {
    const mod = await import('../calendar/home-calendar');
    return await mod.getHomeCalendarData(userId, {
      firstPaintWaitMs: 1_500,
      firstPaintGoogleWaitMs: 800,
    });
  } catch {
    return { connected: false, events: [], error: 'unavailable' };
  }
}

async function defaultLoadPlaid(userId: string): Promise<PlaidPanelSnapshot> {
  if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) {
    return { connected: false };
  }
  try {
    if (typeof (prisma as any).plaidAccessToken?.findMany !== 'function') {
      return { connected: false };
    }
    const rows = await (prisma as any).plaidAccessToken.findMany({
      where: { userId },
      select: { id: true, institutionName: true, label: true },
      take: HOME_PANELS_LIMITS.maxItemsPerPanel,
    }) as Array<{ id: string; institutionName?: string | null; label?: string | null }>;
    if (!rows.length) {
      return { connected: false };
    }
    const institutions = [
      ...new Set(
        rows
          .map((r) => scrubPlaidSensitiveText(r.institutionName || r.label || 'Linked bank'))
          .filter(Boolean),
      ),
    ];

    // Best-effort read-only Plaid accounts + 14-day transactions snapshot (never blocks or throws).
    const plaid = await import('../plaid/plaid-mcp');
    const [accountsText, txText] = await Promise.all([
      plaid.getAccounts(userId).catch(() => ''),
      plaid.getTransactions(userId, 14, 10, 0).catch(() => ''),
    ]);
    const accounts = parsePlaidAccountsText(accountsText);
    const tx = parsePlaidRecentTransactions(txText);

    return {
      connected: true,
      institutions,
      accounts,
      recentSpendingSummary: tx.summary,
      recentTransactions: tx.transactions,
    };
  } catch {
    return { connected: false, error: 'unavailable' };
  }
}

async function defaultLoadMcp(
  userId: string,
  _opts: { serverId?: string; prompt?: string },
): Promise<McpPanelSnapshot> {
  if (process.env.JEST_WORKER_ID && !process.env.REDIS_URL) {
    return { servers: [] };
  }
  try {
    const [{ listUserServers, listUserHealth, emptyHealth }, { userMcpDisabled }] = await Promise.all([
      import('../user-mcp/user-mcp.store'),
      import('../user-mcp/user-mcp-tools'),
    ]);
    if (userMcpDisabled()) {
      return { servers: [], disabled: true };
    }
    const [servers, healthMap] = await Promise.all([
      listUserServers(userId),
      listUserHealth(userId),
    ]);
    return {
      servers: servers.map((s) => {
        const h = healthMap.get(s.id) ?? emptyHealth();
        const disabledTools = new Set(s.disabledTools ?? []);
        return {
          id: s.id,
          name: s.name,
          slug: s.slug,
          enabled: s.enabled,
          status: h.status,
          lastCheckAt: h.lastCheckAt,
          lastOkAt: h.lastOkAt,
          lastError: h.lastError,
          tools: (h.tools ?? [])
            .filter((t) => !disabledTools.has(t.name))
            .map((t) => ({
              name: t.name,
              description: t.description,
              readOnly: t.readOnly === true,
              destructive: t.destructive === true,
            })),
        };
      }),
    };
  } catch {
    return { servers: [] };
  }
}

async function buildPanelSnapshot(
  viewer: HomePanelsViewer,
  panel: HomePanel,
  deps: HomePanelsDeps = {},
): Promise<{ cachedSummary: string; items: HomePanelItem[]; lastRefreshedAt: string }> {
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const userId = viewer.userId;
  const isAdmin = viewer.isAdmin === true;

  const chatScopeWhere = {
    userId,
    archivedAt: null,
    NOT: { codingState: { status: 'archived' } },
    ...(!isAdmin ? { isSupervisor: false, isProjectSupervisor: false } : {}),
  };

  if (panel.kind === 'commitments') {
    const rows = await prisma.namedAgentFinding
      .findMany({
        where: {
          ownerId: userId,
          status: 'open',
          agent: { archivedAt: null },
        },
        orderBy: [{ dueAt: 'asc' }, { createdAt: 'desc' }],
        take: HOME_PANELS_LIMITS.maxItemsPerPanel,
        select: {
          id: true,
          kind: true,
          source: true,
          title: true,
          summary: true,
          dueAt: true,
          createdAt: true,
          agent: {
            select: {
              name: true,
              homeChatId: true,
            },
          },
        },
      })
      .catch(() => [] as any[]);

    const items: HomePanelItem[] = rows.map((r: any) => ({
      id: String(r.id),
      title: cleanPanelText(r.title, HOME_PANELS_LIMITS.itemTitleMax) || 'Open item',
      subtitle: cleanPanelText(r.summary, HOME_PANELS_LIMITS.itemSubtitleMax) || null,
      meta: cleanPanelText(r.agent?.name ?? r.source ?? r.kind, HOME_PANELS_LIMITS.itemMetaMax) || null,
      status: typeof r.kind === 'string' ? r.kind : 'open_loop',
      chatId: typeof r.agent?.homeChatId === 'string' ? r.agent.homeChatId : null,
      dueAt: toNullableIso(r.dueAt),
    }));

    const cachedSummary =
      items.length === 0
        ? 'All caught up — no open commitments.'
        : items.length === 1
          ? `1 open commitment: ${items[0].title}`
          : `${items.length} open commitments — top: ${items[0].title}`;

    return {
      cachedSummary: cleanPanelText(cachedSummary, HOME_PANELS_LIMITS.summaryMax),
      items,
      lastRefreshedAt: nowIso,
    };
  }

  if (panel.kind === 'routines') {
    const rows = await prisma.chatSchedule
      .findMany({
        where: {
          userId,
          enabled: true,
          chat: chatScopeWhere,
        },
        orderBy: { nextRunAt: 'asc' },
        take: HOME_PANELS_LIMITS.maxItemsPerPanel,
        select: {
          id: true,
          sessionId: true,
          name: true,
          prompt: true,
          kind: true,
          intervalSec: true,
          cronExpr: true,
          timezone: true,
          nextRunAt: true,
          lastStatus: true,
          chat: { select: { title: true } },
        },
      })
      .catch(() => [] as any[]);

    const items: HomePanelItem[] = rows.map((r: any) => {
      const cronHuman = formatCadenceLabel(r);
      const title =
        cleanPanelText(r.name, HOME_PANELS_LIMITS.itemTitleMax) ||
        cleanPanelText(r.prompt, HOME_PANELS_LIMITS.itemTitleMax) ||
        cleanPanelText(r.chat?.title, HOME_PANELS_LIMITS.itemTitleMax) ||
        'Scheduled routine';
      return {
        id: String(r.id),
        title,
        subtitle: cronHuman,
        meta: cleanPanelText(r.lastStatus ?? '', HOME_PANELS_LIMITS.itemMetaMax) || null,
        status: typeof r.lastStatus === 'string' ? r.lastStatus : 'active',
        chatId: typeof r.sessionId === 'string' ? r.sessionId : null,
        dueAt: toNullableIso(r.nextRunAt),
      };
    });

    const cachedSummary =
      items.length === 0
        ? 'No active routines scheduled yet.'
        : items.length === 1
          ? `1 active routine (${items[0].subtitle ?? 'scheduled'}).`
          : `${items.length} active routines — next: ${items[0].title}`;

    return {
      cachedSummary: cleanPanelText(cachedSummary, HOME_PANELS_LIMITS.summaryMax),
      items,
      lastRefreshedAt: nowIso,
    };
  }

  if (panel.kind === 'calendar') {
    const loader = deps.loadCalendar ?? defaultLoadCalendar;
    const cal = await loader(userId).catch(() => ({ connected: false, events: [], error: 'unavailable' }));
    const rawEvents = Array.isArray(cal?.events) ? cal.events : [];

    if (!cal?.connected) {
      return {
        cachedSummary: cal?.error === 'reconnect'
          ? 'Calendar needs reconnecting in Integrations.'
          : 'Connect Google or Apple Calendar to see today’s schedule here.',
        items: [],
        lastRefreshedAt: nowIso,
      };
    }

    const items: HomePanelItem[] = rawEvents.slice(0, HOME_PANELS_LIMITS.maxItemsPerPanel).map((ev: any, idx: number) => ({
      id: typeof ev.id === 'string' && ev.id ? ev.id : `cal-${idx}`,
      title: cleanPanelText(ev.title, HOME_PANELS_LIMITS.itemTitleMax) || 'Calendar event',
      subtitle: cleanPanelText(ev.startTime ?? '', HOME_PANELS_LIMITS.itemSubtitleMax) || null,
      meta: cleanPanelText(ev.location ?? ev.source ?? '', HOME_PANELS_LIMITS.itemMetaMax) || null,
      status: 'scheduled',
      chatId: null,
      dueAt: typeof ev.startEpoch === 'number' && Number.isFinite(ev.startEpoch)
        ? new Date(ev.startEpoch).toISOString()
        : null,
    }));

    const cachedSummary =
      items.length === 0
        ? 'Nothing on your calendar today.'
        : items.length === 1
          ? `1 event today: ${items[0].title}`
          : `${items.length} events today — next: ${items[0].title}`;

    return {
      cachedSummary: cleanPanelText(cachedSummary, HOME_PANELS_LIMITS.summaryMax),
      items,
      lastRefreshedAt: nowIso,
    };
  }

  if (panel.kind === 'plaid') {
    const loader = deps.loadPlaid ?? defaultLoadPlaid;
    const snap = await loader(userId).catch(() => ({ connected: false, error: 'unavailable' } as PlaidPanelSnapshot));

    if (!snap?.connected) {
      return {
        cachedSummary: 'Connect Plaid in Account → Integrations to see accounts and recent spending here.',
        items: [],
        lastRefreshedAt: nowIso,
      };
    }

    const items: HomePanelItem[] = [];
    const accounts = Array.isArray(snap.accounts) ? snap.accounts : [];
    for (const [idx, acc] of accounts.slice(0, HOME_PANELS_LIMITS.maxItemsPerPanel).entries()) {
      const name = cleanPanelText(scrubPlaidSensitiveText(acc.name), HOME_PANELS_LIMITS.itemTitleMax) || 'Linked account';
      const inst = cleanPanelText(scrubPlaidSensitiveText(acc.institution ?? ''), 60);
      const subtype = cleanPanelText(scrubPlaidSensitiveText(acc.subtype ?? ''), 40);
      const balance = cleanPanelText(scrubPlaidSensitiveText(acc.balance ?? ''), 40);
      const subParts = [inst, subtype, balance].filter(Boolean);
      items.push({
        id: acc.id ? String(acc.id).slice(0, 80) : `plaid-acct-${idx}`,
        title: name,
        subtitle: cleanPanelText(subParts.join(' · '), HOME_PANELS_LIMITS.itemSubtitleMax) || null,
        meta: balance || inst || null,
        status: 'connected',
        chatId: null,
        dueAt: null,
      });
    }

    const transactions = Array.isArray(snap.recentTransactions) ? snap.recentTransactions : [];
    const txSlots = Math.max(0, HOME_PANELS_LIMITS.maxItemsPerPanel - items.length);
    for (const [idx, tx] of transactions.slice(0, txSlots).entries()) {
      const merchant = cleanPanelText(scrubPlaidSensitiveText(tx.merchant), HOME_PANELS_LIMITS.itemTitleMax) || 'Recent transaction';
      const amount = cleanPanelText(scrubPlaidSensitiveText(tx.amount), 40);
      const dateStr = cleanPanelText(scrubPlaidSensitiveText(tx.date ?? ''), 40);
      const sub = [amount, dateStr].filter(Boolean).join(' · ');
      items.push({
        id: tx.id ? String(tx.id).slice(0, 80) : `plaid-tx-${idx}`,
        title: merchant,
        subtitle: cleanPanelText(sub, HOME_PANELS_LIMITS.itemSubtitleMax) || null,
        meta: amount || null,
        status: 'transaction',
        chatId: null,
        dueAt: null,
      });
    }

    if (items.length === 0 && Array.isArray(snap.institutions) && snap.institutions.length > 0) {
      for (const [idx, inst] of snap.institutions.slice(0, HOME_PANELS_LIMITS.maxItemsPerPanel).entries()) {
        const cleanInst = cleanPanelText(scrubPlaidSensitiveText(inst), HOME_PANELS_LIMITS.itemTitleMax);
        if (!cleanInst) continue;
        items.push({
          id: `plaid-inst-${idx}`,
          title: cleanInst,
          subtitle: 'Connected bank',
          meta: null,
          status: 'connected',
          chatId: null,
          dueAt: null,
        });
      }
    }

    const spendingSummary = snap.recentSpendingSummary
      ? cleanPanelText(scrubPlaidSensitiveText(snap.recentSpendingSummary), HOME_PANELS_LIMITS.summaryMax)
      : '';
    const instCount = Array.isArray(snap.institutions) && snap.institutions.length > 0
      ? snap.institutions.length
      : new Set(accounts.map((a) => a.institution).filter(Boolean)).size || 1;
    const defaultSummary = accounts.length > 0
      ? `${accounts.length} linked ${accounts.length === 1 ? 'account' : 'accounts'} across ${instCount} ${instCount === 1 ? 'institution' : 'institutions'}.`
      : `${instCount} connected ${instCount === 1 ? 'institution' : 'institutions'} — click Open to review accounts and spending.`;

    return {
      cachedSummary: cleanPanelText(spendingSummary || defaultSummary, HOME_PANELS_LIMITS.summaryMax),
      items,
      lastRefreshedAt: nowIso,
    };
  }

  if (panel.kind === 'mcp') {
    const loader = deps.loadMcp ?? defaultLoadMcp;
    const snap = await loader(userId, { serverId: panel.mcpServerId, prompt: panel.prompt })
      .catch(() => ({ servers: [] } as McpPanelSnapshot));

    if (snap?.disabled) {
      return {
        cachedSummary: 'MCP servers are currently disabled on this instance.',
        items: [],
        lastRefreshedAt: nowIso,
      };
    }

    const servers = Array.isArray(snap?.servers) ? snap.servers : [];
    const targetRef = cleanMcpServerId(panel.mcpServerId);
    const matchedServer = targetRef
      ? servers.find(
          (s) =>
            s.id === targetRef
            || s.slug.toLowerCase() === targetRef.toLowerCase()
            || s.name.toLowerCase() === targetRef.toLowerCase(),
        )
      : undefined;

    if (targetRef && !matchedServer) {
      return {
        cachedSummary: 'Selected MCP server is not connected. Manage servers in Account → Integrations.',
        items: [],
        lastRefreshedAt: nowIso,
      };
    }

    const statusLabel = (st: McpPanelServerInfo['status'], enabled: boolean): string => {
      if (!enabled) return 'Paused';
      if (st === 'healthy') return 'Healthy';
      if (st === 'degraded') return 'Degraded';
      if (st === 'unhealthy') return 'Needs attention';
      return 'Not tested yet';
    };

    // Single bound MCP server view: show health + optional safe read-only tool snapshot + read-only tools.
    if (matchedServer) {
      const safeTools = (matchedServer.tools ?? []).filter((t) => isSafeReadOnlyMcpTool(t));
      const items: HomePanelItem[] = [];

      let toolSnapshotText =
        snap.readOnlySnapshot
        && (!snap.readOnlySnapshot.serverId || snap.readOnlySnapshot.serverId === matchedServer.id)
          ? cleanPanelText(redactOutboundSecrets(snap.readOnlySnapshot.summary).text, HOME_PANELS_LIMITS.itemSubtitleMax)
          : '';
      let toolSnapshotName = snap.readOnlySnapshot?.toolName ?? '';

      // If caller injected a read-only tool runner and a healthy server has a safe read-only tool,
      // invoke ONLY after verifying `isSafeReadOnlyMcpTool` (NEVER executes mutating/destructive tools).
      if (!toolSnapshotText && deps.executeReadOnlyMcpTool && matchedServer.enabled && matchedServer.status === 'healthy') {
        const candidateTool = safeTools.find((t) => isSafeReadOnlyMcpTool(t));
        if (candidateTool && isSafeReadOnlyMcpTool(candidateTool)) {
          const rawOut = await deps.executeReadOnlyMcpTool(userId, matchedServer.id, candidateTool.name).catch(() => null);
          if (typeof rawOut === 'string' && rawOut.trim()) {
            toolSnapshotText = cleanPanelText(redactOutboundSecrets(rawOut).text, HOME_PANELS_LIMITS.itemSubtitleMax);
            toolSnapshotName = candidateTool.name;
          }
        }
      }

      const healthLabel = statusLabel(matchedServer.status, matchedServer.enabled);
      items.push({
        id: `mcp-srv-${matchedServer.slug || matchedServer.id.slice(0, 12)}`,
        title: cleanPanelText(matchedServer.name, HOME_PANELS_LIMITS.itemTitleMax) || 'MCP server',
        subtitle: `${healthLabel} · ${safeTools.length} read-only ${safeTools.length === 1 ? 'tool' : 'tools'}`,
        meta: matchedServer.status,
        status: matchedServer.enabled ? matchedServer.status : 'paused',
        chatId: null,
        dueAt: toNullableIso(matchedServer.lastOkAt ?? matchedServer.lastCheckAt),
      });

      if (toolSnapshotText) {
        items.push({
          id: `mcp-snap-${matchedServer.slug || 'live'}`,
          title: cleanPanelText(toolSnapshotName || 'Latest read-only snapshot', HOME_PANELS_LIMITS.itemTitleMax),
          subtitle: toolSnapshotText,
          meta: 'read-only',
          status: 'ok',
          chatId: null,
          dueAt: toNullableIso(snap.readOnlySnapshot?.fetchedAt ?? nowIso),
        });
      }

      for (const tool of safeTools.slice(0, Math.max(0, HOME_PANELS_LIMITS.maxItemsPerPanel - items.length))) {
        items.push({
          id: `mcp-tool-${tool.name.slice(0, 60)}`,
          title: cleanPanelText(tool.name, HOME_PANELS_LIMITS.itemTitleMax) || 'Read-only tool',
          subtitle: cleanPanelText(tool.description ?? 'Read-only MCP tool', HOME_PANELS_LIMITS.itemSubtitleMax) || null,
          meta: 'read-only',
          status: 'read_only',
          chatId: null,
          dueAt: null,
        });
      }

      const summary = toolSnapshotText
        ? `${cleanPanelText(matchedServer.name, 48)} (${healthLabel}): ${toolSnapshotText}`
        : `${cleanPanelText(matchedServer.name, 48)} — ${healthLabel} (${safeTools.length} read-only ${safeTools.length === 1 ? 'tool' : 'tools'} available).`;

      return {
        cachedSummary: cleanPanelText(summary, HOME_PANELS_LIMITS.summaryMax),
        items,
        lastRefreshedAt: nowIso,
      };
    }

    // Overview across caller's configured MCP servers (optionally narrowed by prompt keywords).
    if (servers.length === 0) {
      return {
        cachedSummary: 'Connect an MCP server in Account → Integrations to pin live read-only status here.',
        items: [],
        lastRefreshedAt: nowIso,
      };
    }

    const keywords = panel.prompt ? extractPromptKeywords(panel.prompt) : [];
    const filtered = keywords.length > 0
      ? servers.filter((s) => {
          const hay = `${s.name} ${s.slug} ${(s.tools ?? []).map((t) => t.name).join(' ')}`.toLowerCase();
          return keywords.some((kw) => hay.includes(kw));
        })
      : servers;
    const list = (filtered.length > 0 ? filtered : servers).slice(0, HOME_PANELS_LIMITS.maxItemsPerPanel);

    const items: HomePanelItem[] = list.map((s) => {
      const roCount = (s.tools ?? []).filter((t) => isSafeReadOnlyMcpTool(t)).length;
      const healthText = statusLabel(s.status, s.enabled);
      return {
        id: `mcp-srv-${s.slug || s.id.slice(0, 12)}`,
        title: cleanPanelText(s.name, HOME_PANELS_LIMITS.itemTitleMax) || 'MCP server',
        subtitle: `${healthText} · ${roCount} read-only ${roCount === 1 ? 'tool' : 'tools'}`,
        meta: s.status,
        status: s.enabled ? s.status : 'paused',
        chatId: null,
        dueAt: toNullableIso(s.lastOkAt ?? s.lastCheckAt),
      };
    });

    const healthyCount = list.filter((s) => s.enabled && s.status === 'healthy').length;
    const cachedSummary = `${healthyCount}/${list.length} MCP ${list.length === 1 ? 'server' : 'servers'} healthy (read-only view).`;

    return {
      cachedSummary: cleanPanelText(cachedSummary, HOME_PANELS_LIMITS.summaryMax),
      items,
      lastRefreshedAt: nowIso,
    };
  }

  // kind === 'custom_prompt' — fast, non-blocking live workspace snapshot (never blocks on an LLM call)
  const keywords = extractPromptKeywords(`${panel.title} ${panel.prompt ?? ''}`);
  const recentChats = await prisma.crossModelChat
    .findMany({
      where: chatScopeWhere,
      orderBy: { updatedAt: 'desc' },
      take: 15,
      select: {
        id: true,
        title: true,
        titleStep: true,
        updatedAt: true,
      },
    })
    .catch(() => [] as any[]);

  const scored = recentChats
    .map((chat: any) => {
      const hay = `${chat.title ?? ''} ${chat.titleStep ?? ''}`.toLowerCase();
      const score = keywords.reduce((acc, kw) => acc + (hay.includes(kw) ? 1 : 0), 0);
      return { chat, score };
    })
    .filter((entry: { score: number }) => entry.score > 0)
    .sort((a: { score: number }, b: { score: number }) => b.score - a.score)
    .slice(0, 4);

  const items: HomePanelItem[] = scored.map(({ chat }: { chat: any }) => ({
    id: String(chat.id),
    title: cleanPanelText(chat.title, HOME_PANELS_LIMITS.itemTitleMax) || 'Chat thread',
    subtitle: cleanPanelText(chat.titleStep, HOME_PANELS_LIMITS.itemSubtitleMax) || null,
    meta: null,
    status: 'recent',
    chatId: String(chat.id),
    dueAt: toNullableIso(chat.updatedAt),
  }));

  const cachedSummary =
    items.length > 0
      ? `${items.length} matching ${items.length === 1 ? 'thread' : 'threads'} ready — open to run a fresh answer.`
      : 'Ready — click Open to run this prompt with live tools.';

  return {
    cachedSummary: cleanPanelText(cachedSummary, HOME_PANELS_LIMITS.summaryMax),
    items,
    lastRefreshedAt: nowIso,
  };
}

// ── Public CRUD & refresh API ────────────────────────────────────────────────

export async function listHomePanels(userId: string): Promise<HomePanel[]> {
  return readUserPanels(userId);
}

export async function pinHomePanel(
  viewer: HomePanelsViewer,
  input: PinHomePanelInput,
  deps: HomePanelsDeps = {},
): Promise<HomePanel> {
  const userId = viewer.userId;
  const now = deps.now ?? new Date();
  const existing = await readUserPanels(userId);

  if (existing.length >= HOME_PANELS_LIMITS.maxPanelsPerUser) {
    throw new AppError(409, `You can pin at most ${HOME_PANELS_LIMITS.maxPanelsPerUser} live panels`);
  }

  const prompt = input.prompt ? cleanPanelText(input.prompt, HOME_PANELS_LIMITS.promptMax) : undefined;
  if (input.kind === 'custom_prompt' && !prompt) {
    throw new AppError(400, 'A custom prompt panel requires a prompt');
  }
  const mcpServerId = input.kind === 'mcp' ? cleanMcpServerId(input.mcpServerId) : undefined;

  const title = cleanPanelText(input.title, HOME_PANELS_LIMITS.titleMax) || defaultTitleForKind(input.kind, prompt);
  const panel: HomePanel = {
    id: crypto.randomUUID(),
    title,
    kind: input.kind,
    ...(prompt ? { prompt } : {}),
    ...(mcpServerId ? { mcpServerId } : {}),
    refreshIntervalMin: clampRefreshInterval(input.refreshIntervalMin),
    lastRefreshedAt: null,
    createdAt: now.toISOString(),
  };

  try {
    const snap = await buildPanelSnapshot(viewer, panel, deps);
    panel.cachedSummary = snap.cachedSummary;
    panel.items = snap.items;
    panel.lastRefreshedAt = snap.lastRefreshedAt;
  } catch {
    // Non-blocking: panel still pins cleanly even if a live source is temporarily unavailable.
  }

  await writeUserPanels(userId, [...existing, panel]);
  // Explicitly pinning a panel ensures the Live panels section is visible on Home again.
  await import('./home-visibility')
    .then((m) => m.updateHomeVisibilityPrefs(userId, { homeLivePanelsVisible: true }))
    .catch(() => {});
  return panel;
}

export async function unpinHomePanel(userId: string, panelId: string): Promise<{ deleted: true; id: string }> {
  const existing = await readUserPanels(userId);
  const next = existing.filter((p) => p.id !== panelId);
  if (next.length === existing.length) {
    throw new AppError(404, 'Home panel not found');
  }
  await writeUserPanels(userId, next);
  return { deleted: true, id: panelId };
}

export async function refreshHomePanel(
  viewer: HomePanelsViewer,
  panelId: string,
  deps: HomePanelsDeps = {},
): Promise<HomePanel> {
  const userId = viewer.userId;
  const existing = await readUserPanels(userId);
  const idx = existing.findIndex((p) => p.id === panelId);
  if (idx < 0) {
    throw new AppError(404, 'Home panel not found');
  }

  const target = existing[idx];
  const snap = await buildPanelSnapshot(viewer, target, deps);
  const updated: HomePanel = {
    ...target,
    cachedSummary: snap.cachedSummary,
    items: snap.items,
    lastRefreshedAt: snap.lastRefreshedAt,
  };

  const next = [...existing];
  next[idx] = updated;
  await writeUserPanels(userId, next);
  return updated;
}
