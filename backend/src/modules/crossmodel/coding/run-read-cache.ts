/**
 * Per-run READ CACHE for identical read-only platform calls (audit 2026-10-08
 * W2-12 — sota.md #4, fleet.md F1/F12).
 *
 * Evidence: `schedule_get` ×481 in 52 h for a drift-check duty; within ONE
 * owner turn `list_owner_questions` ×7, `todo_list` (same project) ×5,
 * `list_chats` ×5. Each repeat re-runs the DB reads AND pastes the same block
 * into the context again.
 *
 * Rule: inside one agent loop (a run, or one worker), the SAME allowlisted
 * read-only tool with the SAME (canonical) arguments within its TTL — and with
 * no state-changing call dispatched since — returns the first result with a
 * one-line "(cached from step k …)" note instead of executing again. Any
 * dispatched call that is neither an allowlisted read nor a known pure local
 * read (read_file / grep / search_memory …) clears the cache: a send, a
 * schedule edit, a todo update, a run_command, a delegation — anything that
 * could have moved the state the reads describe. Error / refusal results are
 * never cached. A cached answer mints NO new receipt (the first call's receipt
 * — named in the note — is the evidence).
 *
 * Pure leaf.
 */

export function runReadCacheDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = String(env.RUN_READ_CACHE_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

const FIVE_MIN = 5 * 60_000;
const ONE_MIN = 60_000;

/** Allowlisted read-only tools → how long an identical result is served from the cache. */
export const READ_CACHE_TTL_MS: Readonly<Record<string, number>> = {
  // configuration-like state: changes only when someone edits it
  schedule_get: FIVE_MIN,
  list_schedules: FIVE_MIN,
  list_owner_questions: FIVE_MIN,
  todo_list: FIVE_MIN,
  todo_get: FIVE_MIN,
  goal_list: FIVE_MIN,
  goal_get: FIVE_MIN,
  list_projects: FIVE_MIN,
  get_project: FIVE_MIN,
  hook_list: FIVE_MIN,
  get_account_overview: FIVE_MIN,
  get_supervisor_state: FIVE_MIN,
  // live state (other lanes' runs move it): a short window only
  get_chat_status: ONE_MIN,
  list_chats: ONE_MIN,
};

/** Pure local / web reads that cannot move the platform state the cached reads describe — they never clear the cache. */
const NON_INVALIDATING: ReadonlySet<string> = new Set([
  'read_file', 'list_files', 'list_dir', 'glob', 'grep', 'search_code', 'search_code_semantic',
  'search_memory', 'list_memory', 'search_engine', 'scrape_as_markdown', 'scrape_as_html', 'web_search', 'web_fetch',
  'update_plan', 'think', 'delegate_status', 'list_tool_groups', 'load_tools', 'load_tool_group',
  'get_chat_messages', 'get_run_receipts', 'get_fleet_telemetry', 'list_feedback', 'get_feedback',
  // ENG-6 (public b9dda22): SKILL.md skills — pure reads of a skill's text (skills/run-skills.ts).
  'load_skill', 'read_skill_file',
  // ENG-13: the language-server queries (coding/lsp/lsp-tools.ts) — read the worktree, change nothing (lsp_rename writes: not here).
  'lsp_diagnostics', 'lsp_definition', 'lsp_references',
  // G19 Cowork Mode: read-only local folder queries (local_write_file writes: NEVER here).
  'local_list_files', 'local_read_file', 'local_search_files',
  // G15: programmatic read-only batching only dispatches PARALLEL_SAFE_LOCAL_READS (never mutates state).
  'batch_read_tools',
]);

/** Max simultaneous in-flight reads for both the loop's parallel-read pre-phase and batch_read_tools (G15). */
export const PARALLEL_READ_CONCURRENCY = 6;

export function isCacheableRead(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(READ_CACHE_TTL_MS, String(name ?? ''));
}

export function isReadOnlyToolName(name: string): boolean {
  const n = String(name ?? '');
  return isCacheableRead(n) || NON_INVALIDATING.has(n);
}

/**
 * Pure local / web / platform / connector reads whose PARALLEL execution inside
 * one turn is safe (port of public 8852981, canada-quant/digby #77 — "owner gap
 * audit #3", expanded in G15 for multi-source personal & research turns so a
 * turn fanning out across web_pipe, Gmail, Calendar, Drive, Microsoft 365,
 * Slack, Asana, Memory, Notes, and platform reads runs concurrently under
 * PARALLEL_READ_CONCURRENCY instead of serially).
 *
 * NARROWER than "every read-ish tool" on purpose:
 *   - NON_INVALIDATING's bookkeeping members are NOT reads the executor runs
 *     side-effect-free — update_plan writes the plan, think / delegate_status
 *     are loop-owned, and list_tool_groups / load_tools / load_tool_group are
 *     answered by the agent loop's own preflight (never runTool);
 *   - raw page fetches (scrape_as_markdown / scrape_as_html / web_fetch /
 *     scrape_batch) stay sequential — the per-host politeness rule
 *     web-pipe-batch.ts keeps for Bright Data (concurrent searches & web_pipe
 *     calls manage their own host gate / retry ladder; raw same-host scrapes do
 *     not);
 *   - gmail_get_attachment stays excluded because saveTo:'file' mutates
 *     GeneratedFile rows and isParallelSafeRead inspects only the tool name;
 *   - discord_scrape_channel stays excluded (long paginated bulk scrape);
 *   - wait_for_chat (blocking wait) and test_model_role (live LLM probe) stay
 *     excluded.
 * Everything else (writes, sends, deletes, drafts, spawns, delegations,
 * browser/computer tasks, run_command) is never parallel. Pure.
 */
export const PARALLEL_SAFE_LOCAL_READS: ReadonlySet<string> = new Set([
  // Workspace / code / document reads
  'read_file', 'list_files', 'list_dir', 'glob', 'grep', 'ast_search',
  'search_code', 'search_code_semantic', 'read_document',
  // Memory, notes, skills & synced work-file reads
  'search_memory', 'list_memory', 'recall_past_chats', 'list_learnings',
  'query_knowledge_graph', 'get_document_outline',
  'list_notes', 'read_note', 'search_work_files',
  'load_skill', 'read_skill_file',
  // Web & research reads (raw scrapes stay sequential for BrightData host politeness)
  'search_engine', 'web_search', 'web_pipe', 'youtube_pipe',
  // Platform reads beyond READ_CACHE_TTL_MS (wait_for_chat & test_model_role excluded)
  'get_chat_messages', 'get_run_receipts', 'get_fleet_telemetry',
  'list_feedback', 'get_feedback', 'list_canvases', 'get_canvas',
  'list_knowledge_documents', 'search_chats', 'list_chat_uploads', 'read_chat_upload',
  'get_spend', 'get_preferences', 'get_chat_instructions', 'get_chat_capabilities',
  'get_instance_setup', 'list_github_repos', 'list_session_files', 'read_session_file',
  'task_get', 'task_list', 'list_drive_watches', 'list_infra_blockers', 'list_batch_trains',
  'get_model_roles', 'get_chat_autonomy', 'list_pending_confirmations', 'list_instances',
  'get_session_diff', 'resolve_id', 'get_chat_webhook', 'get_decision_gate_status',
  'memory_rebuild_status', 'topology_check', 'get_platform_network_info', 'telegram_connect_link',
  // Google Workspace reads (gmail_get_attachment excluded: saveTo:'file' writes GeneratedFile)
  'gmail_search', 'gmail_get_message', 'gmail_get_message_html',
  'gmail_list_drafts', 'gmail_list_labels', 'gmail_list_filters', 'gmail_get_settings',
  'calendar_list_events', 'calendar_free_busy',
  'drive_search', 'drive_get_doc', 'sheets_get_data',
  // Microsoft 365 reads (Outlook, Teams, OneDrive, SharePoint)
  'outlook_search_mail', 'outlook_read_mail', 'outlook_list_events', 'outlook_get_event',
  'teams_list_teams', 'teams_list_channels', 'teams_channel_messages',
  'teams_list_chats', 'teams_chat_messages',
  'onedrive_search_files', 'onedrive_read_file',
  'sharepoint_search_files', 'sharepoint_read_file',
  // Other connector reads (GitHub, Slack, Asana, Discord, X, Xero, Plaid, Mac/iMessage;
  // discord_scrape_channel excluded: long paginated bulk scrape)
  'github_search_code', 'github_get_file_contents', 'github_list_issues', 'github_get_issue', 'github_list_prs',
  'slack_search', 'slack_list_channels', 'slack_get_channel_history',
  'asana_search', 'asana_list_tasks', 'asana_list_projects',
  'discord_list_guilds', 'discord_list_channels', 'discord_channel_history', 'discord_list_dms',
  'x_search', 'x_get_user_profile', 'x_get_trends',
  'xero_get_organisation', 'xero_get_contacts', 'xero_get_invoices',
  'plaid_get_accounts', 'plaid_get_balances', 'plaid_get_transactions',
  'imessage_list_chats', 'imessage_get_messages', 'mac_calendar_list_events',
  // ENG-13 (public 780a858): the language-server queries — concurrent requests share one
  // server per (session, language) by request id; a cold start is shared, never raced.
  'lsp_diagnostics', 'lsp_definition', 'lsp_references',
  // G19 Cowork Mode: read-only allowlisted local folder tools (local_write_file MUST NEVER be here).
  'local_list_files', 'local_read_file', 'local_search_files',
]);
export function isParallelSafeRead(name: string): boolean {
  const n = String(name ?? '');
  return isCacheableRead(n) || PARALLEL_SAFE_LOCAL_READS.has(n);
}

/** Canonical JSON (sorted keys, recursively; strings trimmed) of a tool's raw argument string, or null when unparseable. Pure. */
export function canonicalArgs(argsJson: string | undefined | null): string | null {
  let v: unknown;
  try { v = JSON.parse(argsJson && String(argsJson).trim() ? String(argsJson) : '{}'); } catch { return null; }
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(x as Record<string, unknown>).sort()) out[k] = norm((x as Record<string, unknown>)[k]);
      return out;
    }
    return typeof x === 'string' ? x.trim() : x;
  };
  return JSON.stringify(norm(v));
}

/** A result that must never be served again (an error, a refusal, a staged / not-ok envelope). Pure. */
const STRUCTURED_TOOL_ERROR_RE = /^\[tool_error code=[a-z_]+ retryable=(?:true|false)\]/i;

export function isUncacheableResult(result: string): boolean {
  const r = String(result ?? '');
  if (!r.trim()) return true;
  if (STRUCTURED_TOOL_ERROR_RE.test(r.trimStart())) return true;
  if (/^(?:Error\b|Tool "|Tool [a-z_]+ failed|\[tool call rejected|\[command REFUSED|\[HARNESS|Unknown|No such|Not found|Chat not found)/i.test(r.trimStart())) return true;
  const head = r.trimStart();
  if (head.startsWith('{')) {
    try {
      const o = JSON.parse(head);
      if (o && typeof o === 'object' && ((o as any).ok === false || (o as any).needsConfirmation === true || typeof (o as any).error === 'string')) return true;
    } catch { /* not a JSON envelope — prose results are cacheable */ }
  }
  return false;
}

export interface CachedRead {
  /** The model-facing text: the one-line note + the first result. */
  text: string;
  /** The step / receipt the result came from. */
  step: number;
  receiptId: string | null;
  ageMs: number;
}

interface Entry { result: string; step: number; at: number; receiptId: string | null; tool: string }

export class RunReadCache {
  private readonly entries = new Map<string, Entry>();
  private readonly byTool = new Map<string, { hits: number; misses: number }>();
  hits = 0;
  misses = 0;
  invalidations = 0;

  constructor(private readonly now: () => number = Date.now) {}

  private keyOf(name: string, argsJson: string | undefined | null): string | null {
    if (!isCacheableRead(name)) return null;
    const a = canonicalArgs(argsJson);
    return a === null ? null : `${name}:${a}`;
  }

  /** Call for EVERY dispatched tool call, before it runs: a state-changing call clears the cache. */
  noteDispatch(name: string): void {
    const n = String(name ?? '');
    if (isCacheableRead(n) || NON_INVALIDATING.has(n) || PARALLEL_SAFE_LOCAL_READS.has(n)) return;
    if (this.entries.size) { this.entries.clear(); this.invalidations += 1; }
  }

  /** Would `lookup` serve this call from the cache right now? Side-effect free (no counters, no eviction) —
   *  the parallel-read pre-phase uses it so a call the loop will answer from the cache is never pre-started. */
  peek(name: string, argsJson: string | undefined | null): boolean {
    const key = this.keyOf(name, argsJson);
    if (!key) return false;
    const e = this.entries.get(key);
    return !!e && this.now() - e.at <= READ_CACHE_TTL_MS[name];
  }

  lookup(name: string, argsJson: string | undefined | null): CachedRead | null {
    const key = this.keyOf(name, argsJson);
    if (!key) return null;
    const e = this.entries.get(key);
    const t = this.now();
    const stat = this.byTool.get(name) ?? { hits: 0, misses: 0 };
    this.byTool.set(name, stat);
    if (!e || t - e.at > READ_CACHE_TTL_MS[name]) {
      if (e) this.entries.delete(key);
      this.misses += 1; stat.misses += 1;
      return null;
    }
    this.hits += 1; stat.hits += 1;
    const ageMs = t - e.at;
    const ttlS = Math.round(READ_CACHE_TTL_MS[name] / 1000);
    const note = `(cached from step ${e.step}, ${Math.max(0, Math.round(ageMs / 1000))} s ago${e.receiptId ? `, receipt ${e.receiptId}` : ''} — an identical ${name} call already returned this and nothing state-changing has run since, so it was not re-executed; an identical read within ${ttlS} s returns this same copy — use the result you have, or wait / change something before reading again)`;
    return { text: `${note}\n${e.result}`, step: e.step, receiptId: e.receiptId, ageMs };
  }

  record(name: string, argsJson: string | undefined | null, result: string, step: number, receiptId: string | null): void {
    const key = this.keyOf(name, argsJson);
    if (!key || isUncacheableResult(result)) return;
    this.entries.set(key, { result, step, at: this.now(), receiptId, tool: name });
  }

  /** Per-run telemetry summary (null when the cache was never consulted). */
  summary(): { hits: number; misses: number; invalidations: number; byTool: Record<string, { hits: number; misses: number }> } | null {
    if (!this.hits && !this.misses) return null;
    return { hits: this.hits, misses: this.misses, invalidations: this.invalidations, byTool: Object.fromEntries(this.byTool) };
  }
}
