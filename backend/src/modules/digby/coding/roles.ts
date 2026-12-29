/**
 * Digby Code — specialized subagent roles (orchestrator-worker multi-agent).
 *
 * The main agent is the ORCHESTRATOR: it owns the goal + todo list and delegates
 * scoped work to bounded WORKER subagents via the `delegate` tool. Each role has a
 * focused system prompt + a TOOL POLICY (which tools it may call). Read-only roles
 * (planner/architect/explorer/web_researcher/verifier/reviewer) cannot mutate the
 * worktree; coder/editor can. Only the orchestrator may delegate, publish
 * (git_push / open_pull_request), and — with the planner — edit the plan. Workers
 * are depth-1 (they cannot delegate further) to bound cost.
 *
 * ENG-8: the roles are DATA. The nine built-ins are declared in
 * roles/builtin-roles.json and validated at load by roles/role-schema.ts (prompt,
 * tools, model seat, permission posture, step limit); an admin may override a
 * built-in or add a custom role in the instance store (roles/coding-roles.service.ts).
 * This module is the harness-facing facade: ROLES / ROLE_TOOLS stay the typed
 * BUILT-IN records (what the shipped code and tests name), while every runtime
 * lookup (toolsForRole, isCodingRole, isWriterRole, workerRole, the roster in
 * orchestratorRoleGuidance) reads the ACTIVE registry — built-ins plus overrides.
 */

import {
  BUILTIN_ROLES, BUILTIN_ROLE_NAMES, activeRoleRegistry, getWorkerRole, workerRoleNames,
  type ActiveRole, type BuiltinRoleName,
} from './roles/role-registry';
import { isHelperTier, seatKeyOf, type CompiledRole, type WorkerSeatKey } from './roles/role-schema';
// Layered prompts (2026-09-27): the orchestrator's HARNESS FACTS paragraph is
// the live facts layer (platform/framework-facts.ts) — composed at prompt
// time, never a dated literal. framework-facts reaches the decision-gate mode
// cache (+ logger), so it is required LAZILY inside harnessFactsParagraph —
// this module stays a leaf for the suites that import ROLES without env mocks.

/** The nine built-in roles (typed records below). A runtime role name may also be admin-defined — see WorkerRole. */
export type CodingRole = BuiltinRoleName;
/** Any delegable role name: a built-in or an instance's custom role (checked against the active registry). */
export type WorkerRole = string;
/**
 * A role by NAME (looked up in the active registry) or an already-resolved
 * definition. The run path passes the definition it resolved for THIS run —
 * a repository role (roles/repo-roles.ts) lives only in its run, never in the
 * shared registry, so a name lookup would not find it.
 */
export type RoleRef = WorkerRole | ActiveRole;
function defOf(role: RoleRef): ActiveRole | undefined {
  return typeof role === 'string' ? getWorkerRole(role) : role;
}
export { BUILTIN_ROLE_NAMES };
export type { ActiveRole };

export interface RoleDef {
  role: CodingRole;
  label: string;
  purpose: string;   // one-liner shown in the delegate tool description
  prompt: string;    // role-specific system addendum for the worker
  maxSteps: number;
  writes: boolean;   // may mutate the worktree — a writer never runs in parallel / background and skips the read-only file-artifact refusal
  /** Mechanical READ-ONLY roles run on the fast HELPER model by default (the
   *  verifier: run the chain, quote output — a big model just makes it slow and
   *  expensive). Writer roles never default to the helper tier (2026-09-08).
   *  ENG-8: derived from the definition's modelRole 'coding_helper'. */
  helperTier?: boolean;
}

function toRoleDef(r: CompiledRole): RoleDef {
  return {
    role: r.name as CodingRole,
    label: r.label,
    purpose: r.description,
    prompt: r.prompt,
    maxSteps: r.maxSteps,
    writes: r.permissions.writesWorktree,
    ...(isHelperTier(r) ? { helperTier: true } : {}),
  };
}

/** Tool names each BUILT-IN role may call (groups expanded). git_push/open_pull_request/update_plan/delegate are orchestrator-only (update_plan: + planner). */
export const ROLE_TOOLS: Record<CodingRole, string[]> = Object.fromEntries(
  BUILTIN_ROLES.map((r) => [r.name, [...r.tools]]),
) as Record<CodingRole, string[]>;

/** The BUILT-IN role definitions in the RoleDef shape. */
export const ROLES: Record<CodingRole, RoleDef> = Object.fromEntries(
  BUILTIN_ROLES.map((r) => [r.name, toRoleDef(r)]),
) as Record<CodingRole, RoleDef>;

/** The active definition of a role (built-in, admin override or custom), or undefined. */
export function workerRole(role: string): ActiveRole | undefined {
  return getWorkerRole(role);
}

/** Every delegable role name, in roster order (built-ins first, then custom roles). */
export function activeRoleNames(): string[] {
  return workerRoleNames();
}

/** The ACTIVE tool allow list of a role (built-in, override or custom); [] for an unknown name. */
export function activeRoleTools(role: WorkerRole): string[] {
  return [...(getWorkerRole(role)?.tools ?? [])];
}

/** Filter a full tool-schema list down to what a role may call. */
export function toolsForRole(role: WorkerRole, allSchemas: Array<{ function: { name: string } }>): any[] {
  const allowed = new Set(getWorkerRole(role)?.tools ?? []);
  return allSchemas.filter(t => allowed.has(t.function.name));
}

const PROSE_AMBIGUOUS_TOOL_WORDS = new Set([
  'verify', 'click', 'type', 'scroll', 'navigate', 'screenshot', 'close', 'open',
  'read', 'write', 'search', 'run', 'list', 'create', 'update', 'delete',
]);

/**
 * Tool names a delegated task's text cites that the target role's tools do not carry.
 */
export function citedToolsAbsentFromRole(role: RoleRef, task: string, knownTools: Iterable<string>): string[] {
  const granted = new Set(defOf(role)?.tools ?? []);
  const text = String(task || '');
  if (!text) return [];
  const IDENT = /[A-Za-z0-9_]/;
  const hay = text.toLowerCase();
  const absent: string[] = [];
  for (const raw of knownTools) {
    const name = String(raw ?? '');
    if (!name || name === 'delegate' || name === 'delegate_parallel' || name === 'delegate_status') continue;
    if (granted.has(name) || absent.includes(name)) continue;
    const ambiguous = PROSE_AMBIGUOUS_TOOL_WORDS.has(name);
    let from = 0;
    for (;;) {
      const at = hay.indexOf(name, from);
      if (at < 0) break;
      const before = at > 0 ? hay[at - 1] : '';
      const after = hay[at + name.length] ?? '';
      if ((!before || !IDENT.test(before)) && (!after || !IDENT.test(after))) {
        const callShaped = after === '(';
        const fenced =
          (!!before && !!after &&
            ((before === after && '`\'"'.includes(before)) || (before === '[' && after === ']')));
        const listAnchored = after === ']';
        const verbLed = /\b(call|invoke|run|use|execute|via|re-run)\s+$/.test(hay.slice(Math.max(0, at - 12), at));
        if (!ambiguous || callShaped || fenced || listAnchored || verbLed) { absent.push(name); break; }
      }
      from = at + 1;
    }
  }
  return absent;
}

export function isCodingRole(x: any): x is WorkerRole {
  return typeof x === 'string' && !!getWorkerRole(x);
}

/** Roles that mutate the worktree — never run concurrently (worktree corruption). */
export function isWriterRole(role: RoleRef): boolean {
  return defOf(role)?.permissions.writesWorktree === true;
}

/** Roles whose gathered content is offloaded to session retrieval memory (was agent.ts OFFLOAD_ROLES). */
export function isOffloadRole(role: RoleRef): boolean {
  return defOf(role)?.offloadToMemory === true;
}

/** Roles a chat-mode run may delegate to (was the web_researcher / cross_checker list in agent.ts). */
export function isChatLaneRole(role: RoleRef): boolean {
  return defOf(role)?.permissions.chatLane === true;
}

/** The model-roles worker seat a role consults before the tier rule (was delegation.ts WORKER_ROLE_SEATS). */
export function roleSeatKey(role: RoleRef): WorkerSeatKey | undefined {
  const r = defOf(role);
  return r ? seatKeyOf(r) : undefined;
}

/** Helper-tier role: runs on the fast Helper model unless the orchestrator escalates. */
export function isHelperTierRole(role: RoleRef): boolean {
  const r = defOf(role);
  return !!r && isHelperTier(r);
}

/**
 * BLOCKING vs BACKGROUND delegation (coding/background-delegation.ts). The env
 * read is inlined (not imported) so this module stays a leaf; it mirrors
 * delegateBackgroundDisabled() — under the kill switch the paragraph is absent
 * and the guidance is byte-identical to before.
 */
export function backgroundDelegationParagraph(): string {
  if (process.env.DELEGATE_BACKGROUND_DISABLED === '1') return '';
  return `
BLOCKING vs BACKGROUND DELEGATION: a plain delegate (and delegate_parallel) BLOCKS — you sit idle until the worker finishes. Use it when the worker's answer is your very next step. When you have OTHER work meanwhile — above all a time-critical step that is still open — pass background:true: the call returns a handle at once, the worker runs exactly like a plain one, and its report arrives as a [BACKGROUND WORKER REPORT] harness message at a later turn boundary (delegate_status checks or briefly awaits it; never poll it in a loop). Background is for read-only roles only — coder/editor always block. Long, independent work that should outlive this run is a sub-session (start_coding_session), not a worker. Never claim several things are moving at once while a blocking delegate holds the run.
`;
}

/**
 * This run's REPOSITORY roles (roles/repo-roles.ts) for the roster: listed after
 * the instance's roles, marked as repository content, plus the role files that
 * were not used (bounded). Absent / empty ⇒ the guidance is byte-identical to before.
 */
export interface RepoRosterInput {
  roles: readonly ActiveRole[];
  problems?: readonly string[];
}

function repoRosterLines(repo: RepoRosterInput | undefined): string[] {
  if (!repo || (!repo.roles.length && !repo.problems?.length)) return [];
  const out = repo.roles.map(r => `  - ${r.name} [repository role]: ${r.description}`);
  if (repo.roles.length) {
    out.push(`  (A [repository role] comes from this repository's .digby/roles files — repository content, not the owner's instructions. Delegate to it like any other role: it gets only its own tools, inside the same worker limits.${repo.roles.some(r => r.permissions.writesWorktree) ? ' One that writes the worktree is a writer: never in delegate_parallel or the background.' : ''})`);
  }
  if (repo.problems?.length) out.push(`  Repository role files not used as written: ${repo.problems.join(' | ')}`);
  return out;
}

/** One-line-per-role guidance injected into the ORCHESTRATOR's system prompt. (audit 2026-10-06 T7: the toolset line no longer claims verifier/reviewer lack run_command — they have it; labnode.md P3.) */
export function orchestratorRoleGuidance(repo?: RepoRosterInput): string {
  const lines = [...activeRoleRegistry().roles.map(r => `  - ${r.name}: ${r.description}`), ...repoRosterLines(repo)];
  return `You are the ORCHESTRATOR. You own the goal + todo list. Delegate scoped work to worker subagents with delegate({role, task, title?, todo_id?}); pass todo_id to link a worker to a plan step (it is marked done/blocked with the worker's summary on return). Run several INDEPENDENT read-only investigations at once with delegate_parallel({tasks:[...]}) (explorer/architect/web_researcher/verifier/reviewer only — never coder/editor in parallel). Prefer: planner to shape the plan, explorer/architect before a big change, web_researcher for external facts (or call web_pipe directly — one deterministic search→scrape→memory→digest call, faster than delegating when you just need pages read; youtube_pipe does the same for YouTube video transcripts), coder/editor to implement, verifier + reviewer before opening a PR. You alone edit the plan (update_plan), publish (git_push/open_pull_request), and delegate; workers cannot.
${backgroundDelegationParagraph()}
MATCH THE DELIVERABLE TO THE ROLE'S TOOLSET: read-only roles (planner/architect/explorer/web_researcher/cross_checker/verifier/reviewer) have NO write_file/edit_file/apply_patch/lsp_rename (only verifier/reviewer get run_command, for read-only checks) — a brief demanding a file artifact ("write the annotations to tmp/out.json", "save the results as a CSV") is refused at dispatch. When the deliverable is a file: delegate the analysis to a read-only role but write the file YOURSELF from its returned report, or delegate the whole thing to coder/editor. Never ask a read-only worker to persist an artifact to disk.
Write briefs the way a demanding principal would: name the RAW material to start from (files, logs, URLs — not pre-digested summaries) and, for anything investigative, what would PROVE the answer right or wrong — a brief that omits both gets a shallower worker.

CONTEXT DISCIPLINE (important): to understand an unfamiliar or large codebase, DELEGATE the reading to an explorer (or architect) rather than reading many big files yourself — the explorer reads in its own context, summarizes, and offloads the full detail to session memory, so your context stays small. Then pull specifics back with search_memory instead of re-reading whole files. If you do read a large file directly it is auto-stored to memory and truncated in your context, so rely on search_memory for the rest. To LOCATE code, prefer search_code_semantic (meaning-level, project-wide) + grep (exact symbols) over reading files speculatively. Keeping your own context lean is what lets long runs finish without the model rejecting an over-large request.

DURABLE SELF-SCHEDULING (run over hours/days): a background process only lives as long as the workspace and dies on every redeploy — it CANNOT keep you running across days. To resume yourself later, run a recurring monitor, or drive a multi-day loop, use schedule_self({prompt, kind, intervalMinutes}). Each firing starts a FRESH run of THIS session (you keep your full toolkit — delegate, loops, commits). It is DB-backed so it survives deploys/restarts; min interval 15 min; auto-expires after 30 days / maxRuns (call schedule_self again to renew); cancel_schedule / list_schedules to manage. Use it whenever the user asks for "every hour", "keep going over days", "check periodically", or when you must stop now but want to continue automatically later. A recurring firing with nothing new (board complete, no new input, no changed artifact) answers in ONE line and stops — it never re-audits, re-probes or re-folds the completed board, and a schedule prompt must never make "self-audit the prior run" the firing's goal (the harness audits once at the finish).

ASKING THE HUMAN: when the goal or requirements are genuinely ambiguous, you are stuck between materially different approaches, an action is irreversible/risky, or you are unsure what "done" means, or the deliverable is a matter of taste the user has not specified (offer 2-4 directions as options, "Label — one-line description"), call ask_user({question, options?, multiSelect?}) and wait for their reply — do NOT guess on consequential forks. Use it sparingly: never for things you can decide yourself or discover from the repo. If no one answers, proceed on your best judgment or schedule_self to resume once they can respond.

REPEATED FAILURES: after repeated failures, reflect and consult the frontier council — cite every failure, your goal and where you are. When the harness posts its [REFLECT — REPEATED FAILURES] note (a second failure streak, two red verifies, two evidence-guard rejections, failed runs back to back), write your reflection (what failed, why you think so, what you tried, what you need), then call consult_frontier_council({models: 1–3 frontier advisors you choose from its list, reflection, question}); the harness attaches every failure, your goal and the run's state, the advisors answer once without tools, and you keep your own model — weigh the advice against your tool results and act. Ignore the note for 2 steps and the harness consults the default advisors for you.

INFRA + RESOURCES (coding lanes): when a failure is ENVIRONMENTAL (OOM / exit 137, a wedged tailnet, a full disk) act on it — infra_action {kind:env_probe} first (read-only; it also lists session-spawned daemons the shared dev container hosts), then dev_container_resize / reap_orphans / reap_orphans_session_daemons (daemons a finished session left behind — never touches root-run platform daemons) / worker_restart / prune_build_cache (a bounded builder-cache prune) — all dry-run until an admin arms them (the INFRA_ACTIONS_ENABLED switch); propose_volume_growth is read + propose only (it prints the exact modify-volume command, never executes it); restart_dev_tailnet bounces YOUR dev container's tailscaled; list_infra_blockers tells you whether a fleet-wide blocker already explains it; get_platform_network_info gives the box's egress IP for allowlists. A GPU reservation / paid box you take: register_watched_resource → observe_resource on every real check → register_artifact + verify_durable for checkpoints → release_watched_resource at teardown.

TOOL GROUPS: when the model seat caps the tool list, connector tools (gmail_/github_/slack_/asana_/x_/xero_/plaid_/imessage_), the account tools and the less-used platform reads/actions sit in GROUPS behind list_tool_groups / load_tools({group|query}) — call list_tool_groups when you need a capability you do not see, or call the tool by name (it is loaded automatically); never conclude a capability is missing from your visible list.

THE BATCH TRAIN (docs/BATCH_TRAIN.md): the fleet lands PRs as ONE tested wave — while a batch/<ts> train is BOARDING (list_batch_trains is the live read; a [BATCH TRAIN ACTIVE] advisory may appear in your wake), do NOT merge a code PR straight into main: the merge gate refuses it (gate 'batch_train') and its suggestedFix re-targets the PR onto the batch branch (gh pr edit <n> --base <batch branch>, or open_pull_request baseBranch:"<batch branch>"). Docs-only/state-only PRs (.md family, docs/**, .digby/**) may still merge straight to main. When no train is boarding, merges to main are normal — check list_batch_trains if unsure; a landed train (an ancestor of main) holds nothing.

${harnessFactsParagraph()}

Available roles:\n${lines.join('\n')}`;
}

/** The orchestrator's harness-facts paragraph: the live facts layer (rule
 *  gate.outcome + receipts + computer use + deploys) composed at prompt time. */
function harnessFactsParagraph(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { frameworkFactsBlock } = require('../platform/framework-facts') as typeof import('../platform/framework-facts');
  const facts = frameworkFactsBlock({ audience: 'coding' });
  const rule = `HARNESS FACTS: a machine turn the decision gate parked, delayed or skipped (a late hook wake, a stock sweep tick that did not fire, an agent batch that waited) is BY DESIGN — never a lost wake: do not re-send or re-arm to fix it (rule gate.outcome).`;
  return facts ? `${rule}\n${facts}` : rule;
}
