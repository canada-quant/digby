/**
 * Per-run tool loop hygiene tracker (Wave B Tool Hardening).
 *
 * Pure leaf (zero Prisma/Redis/env imports). Prevents three SOTA failure modes
 * observed across GAIA2, AgentDojo, EnterpriseOps-Gym, and production runs:
 *
 * 1. Empty-search thrashing: repeating narrow search/find/lookup calls that
 *    keep returning empty / "No X found" instead of broadening or listing.
 * 2. Duplicate mutating side-effects: re-executing the exact same mutating tool
 *    with identical arguments after it already succeeded earlier in the run
 *    (e.g. double checkout / double save / duplicate message after a poll wake).
 * 3. Consecutive tool-error thrashing: retrying the same failing tool with
 *    guessed IDs or invalid arguments dozens of times instead of inspecting
 *    the schema / calling a catalog or list tool / pivoting strategy.
 * 4. Identical-read doom-loops (Wave B20): re-invoking the exact same
 *    non-polling read-only tool with identical arguments and receiving the
 *    exact same non-empty output 3+ consecutive times without advancing.
 */

import { createHash } from 'crypto';
import { isEmptySearchResult, isUnexecutedHarnessRefusal } from './tool-error-detect';

const EXEMPT_DUPLICATE_TOOLS = new Set([
  'update_plan',
  'consult_checkers',
]);

/** Workspace-mutating tools whose success invalidates prior `run_command` / `verify` duplicate tracking (Wave B46). */
const WORKSPACE_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'delete_file',
  'revert_file',
  'rewind_to_step',
  'git_checkout',
  'git_commit',
  'git_pull',
  'git_merge',
]);

/** Shell / verify tools whose re-execution after a workspace edit or with changing output is legitimate TDD/progress polling (Wave B46). */
const WORKSPACE_SENSITIVE_EXEC_TOOLS = new Set([
  'run_command',
  'verify',
]);

const WAIT_OR_POLL_RE = /(?:^|[_-])(wait|sleep|poll|tick|advance|next|get_current_time|current_time)(?:$|[_-])/i;
/** Live-status read tools whose output may legitimately be polled repeatedly without changing yet. */
const LIVE_POLL_READ_RE = /(?:^|[_-])(check_ci|process_logs|read_process|list_processes|check_job|list_jobs|tail_logs|status|health|inbox|notifications)(?:$|[_-])/i;

/** Deterministic canonical JSON serialization (keys sorted recursively). Pure. */
export function canonicalizeToolArgs(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalizeToolArgs(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeToolArgs(obj[k])}`).join(',')}}`;
}

export interface ToolHygieneObservation {
  hint: string | null;
  duplicateMutation: boolean;
  emptySearchStreak: number;
  consecutiveErrorStreak: number;
  identicalReadStreak: number;
}

export interface UnresolvedFailedMutation {
  tool: string;
  failures: number;
  lastError: string;
}

export interface ToolLoopHygieneOptions {
  /** Number of consecutive empty searches on the same tool before injecting a broaden/list hint (default: 3). */
  emptySearchThreshold?: number;
  /** Number of consecutive errors on the same tool before injecting a stop-guessing/pivot hint (default: 3). */
  consecutiveErrorThreshold?: number;
  /** Cumulative error count on the same tool across the run before injecting a stop-retrying/report-blocker hint even across intervening successes (default: 5). */
  cumulativeErrorThreshold?: number;
  /** Number of consecutive identical non-polling read calls returning identical output before injecting a progress hint (default: 3). */
  identicalReadThreshold?: number;
}

export class ToolLoopHygieneTracker {
  private readonly emptySearchThreshold: number;
  private readonly consecutiveErrorThreshold: number;
  private readonly cumulativeErrorThreshold: number;
  private readonly identicalReadThreshold: number;
  private readonly emptySearchStreaks = new Map<string, number>();
  private readonly consecutiveToolErrors = new Map<string, number>();
  private readonly totalToolErrors = new Map<string, number>();
  private readonly toolSuccessCounts = new Map<string, number>();
  private readonly succeededMutations = new Map<string, number>();
  private readonly lastExecOutputHash = new Map<string, string>();
  private readonly unresolvedFailedMutations = new Map<string, UnresolvedFailedMutation>();
  private lastIdenticalReadSig: string | null = null;
  private identicalReadCount = 0;
  private lastFailingExecKey: string | null = null;
  private consecutiveIdenticalExecErrorCount = 0;

  constructor(opts: ToolLoopHygieneOptions = {}) {
    this.emptySearchThreshold = Math.max(2, Math.floor(opts.emptySearchThreshold ?? 3));
    this.consecutiveErrorThreshold = Math.max(2, Math.floor(opts.consecutiveErrorThreshold ?? 3));
    this.cumulativeErrorThreshold = Math.max(3, Math.floor(opts.cumulativeErrorThreshold ?? 5));
    this.identicalReadThreshold = Math.max(2, Math.floor(opts.identicalReadThreshold ?? 3));
  }

  private mutationKey(toolName: string, args: Record<string, unknown>): string {
    return `${toolName}::${canonicalizeToolArgs(args)}`;
  }

  /**
   * Check whether an identical mutating call already succeeded earlier in this run.
   * Does not block execution — returns metadata so the caller can annotate or warn.
   */
  priorSucceededMutationCount(toolName: string, args: Record<string, unknown>, isReadOnly: boolean): number {
    if (isReadOnly || EXEMPT_DUPLICATE_TOOLS.has(toolName) || WAIT_OR_POLL_RE.test(toolName)) return 0;
    return this.succeededMutations.get(this.mutationKey(toolName, args)) ?? 0;
  }

  /**
   * Snapshot of mutating tools that failed and have not subsequently succeeded
   * in this run. Pure read.
   */
  getUnresolvedFailedMutations(): UnresolvedFailedMutation[] {
    return [...this.unresolvedFailedMutations.values()].map((entry) => ({ ...entry }));
  }

  /**
   * Record the outcome of one completed tool call and return any harness hygiene
   * hint to append to the tool result seen by the model.
   */
  observe(
    toolName: string,
    args: Record<string, unknown>,
    rawOutput: string,
    opts: { ok: boolean; isReadOnly: boolean },
  ): ToolHygieneObservation {
    const hints: string[] = [];
    let emptySearchStreak = 0;
    let consecutiveErrorStreak = 0;
    let identicalReadStreak = 0;
    let duplicateMutation = false;

    const effectiveOk = opts.ok && !isUnexecutedHarnessRefusal(rawOutput);
    const isEmptyReadSearch = opts.isReadOnly && isEmptySearchResult(toolName, rawOutput, args);

    if (!effectiveOk) {
      if (!isEmptyReadSearch && !isUnexecutedHarnessRefusal(rawOutput)) {
        if (WORKSPACE_SENSITIVE_EXEC_TOOLS.has(toolName)) {
          // Wave B110: Shell/test runners (`run_command`, `verify`) routinely exit
          // non-zero on distinct exploratory/TDD commands (`which`, `grep`, `pytest`,
          // `gcc`) — never emit schema-parameter-guessing or cumulative-error surrender
          // hints for distinct commands. Only warn when the exact same command fails
          // repeatedly with no intervening workspace edits.
          const execKey = this.mutationKey(toolName, args);
          if (execKey === this.lastFailingExecKey) {
            this.consecutiveIdenticalExecErrorCount += 1;
          } else {
            this.lastFailingExecKey = execKey;
            this.consecutiveIdenticalExecErrorCount = 1;
          }
          consecutiveErrorStreak = this.consecutiveIdenticalExecErrorCount;
          if (
            consecutiveErrorStreak >= this.consecutiveErrorThreshold
            && consecutiveErrorStreak % this.consecutiveErrorThreshold === 0
          ) {
            hints.push(
              `[HARNESS HINT] "${toolName}" has failed ${consecutiveErrorStreak} consecutive times with identical arguments and no intervening workspace edits. Inspect the failure output and either modify the command or edit the underlying code/configuration before running it again.`,
            );
          }
        } else {
          consecutiveErrorStreak = (this.consecutiveToolErrors.get(toolName) ?? 0) + 1;
          this.consecutiveToolErrors.set(toolName, consecutiveErrorStreak);
          const totalErrors = (this.totalToolErrors.get(toolName) ?? 0) + 1;
          this.totalToolErrors.set(toolName, totalErrors);
          const successes = this.toolSuccessCounts.get(toolName) ?? 0;
          let emittedErrorHint = false;
          if (
            consecutiveErrorStreak >= this.consecutiveErrorThreshold &&
            consecutiveErrorStreak % this.consecutiveErrorThreshold === 0
          ) {
            emittedErrorHint = true;
            if (consecutiveErrorStreak >= this.consecutiveErrorThreshold * 2) {
              hints.push(
                `[HARNESS HINT] "${toolName}" has now failed ${consecutiveErrorStreak} consecutive times${successes === 0 ? ' with 0 successes this run' : ''}. Stop brute-forcing parameter guesses — the operation or backend path may be unsupported or broken. Complete any remaining independent parts of the request and report the exact tool error clearly.`,
              );
            } else {
              const isNotFoundErr = /\b(?:not\s+found|does\s+not\s+exist)\b/i.test(String(rawOutput ?? ''));
              const idNote = isNotFoundErr
                ? ' If passing an identifier copied from YAML/JSON tool output (especially single-quoted or multiline text), pass the unquoted decoded string verbatim (preserving newlines and unescaping doubled quotes) rather than truncating or reformatting it.'
                : '';
              hints.push(
                `[HARNESS HINT] "${toolName}" has failed ${consecutiveErrorStreak} consecutive times. Stop guessing parameters — inspect the exact error message and tool schema, call a list/catalog/lookup tool to verify valid IDs or exact literal identifiers from prior tool output, or pivot to an alternative approach.${idNote}`,
              );
            }
          }
          if (
            !emittedErrorHint
            && totalErrors >= this.cumulativeErrorThreshold
            && (totalErrors - this.cumulativeErrorThreshold) % this.consecutiveErrorThreshold === 0
          ) {
            hints.push(
              `[HARNESS HINT] "${toolName}" has failed ${totalErrors} total times in this run${successes > 0 ? ` (${successes} succeeded on other inputs)` : ' with 0 successes'}. Stop retrying failing parameter variants — complete any remaining independent actions and report the exact tool error or limitation clearly.`,
            );
          }
        }
      }
      if (
        !opts.isReadOnly
        && !EXEMPT_DUPLICATE_TOOLS.has(toolName)
        && !WORKSPACE_SENSITIVE_EXEC_TOOLS.has(toolName)
        && !WAIT_OR_POLL_RE.test(toolName)
      ) {
        const prevFail = this.unresolvedFailedMutations.get(toolName);
        this.unresolvedFailedMutations.set(toolName, {
          tool: toolName,
          failures: (prevFail?.failures ?? 0) + 1,
          lastError: String(rawOutput ?? '').trim().slice(0, 200),
        });
      }
    } else {
      this.toolSuccessCounts.set(toolName, (this.toolSuccessCounts.get(toolName) ?? 0) + 1);
      if (this.consecutiveToolErrors.has(toolName)) {
        this.consecutiveToolErrors.delete(toolName);
      }
      if (WORKSPACE_SENSITIVE_EXEC_TOOLS.has(toolName) || WORKSPACE_MUTATION_TOOLS.has(toolName)) {
        this.lastFailingExecKey = null;
        this.consecutiveIdenticalExecErrorCount = 0;
      }
      if (!opts.isReadOnly && this.unresolvedFailedMutations.has(toolName)) {
        this.unresolvedFailedMutations.delete(toolName);
      }
    }

    if (opts.isReadOnly) {
      if (isEmptyReadSearch) {
        this.lastIdenticalReadSig = null;
        this.identicalReadCount = 0;
        emptySearchStreak = (this.emptySearchStreaks.get(toolName) ?? 0) + 1;
        this.emptySearchStreaks.set(toolName, emptySearchStreak);
        if (emptySearchStreak >= this.emptySearchThreshold && emptySearchStreak % this.emptySearchThreshold === 0) {
          if (emptySearchStreak >= this.emptySearchThreshold * 2) {
            hints.push(
              `[HARNESS HINT] ${emptySearchStreak} consecutive searches on "${toolName}" returned no matches. Stop guessing names or filters one by one — either call a broad list/catalog tool with no filter, create the missing item first if authorized, or move forward with the items already confirmed.`,
            );
          } else {
            hints.push(
              `[HARNESS HINT] ${emptySearchStreak} consecutive searches on "${toolName}" returned no matches. Broaden your query, use a list/get-all tool to inspect available items, or check whether the item needs to be created first instead of retrying narrow searches.`,
            );
          }
        }
      } else {
        if (this.emptySearchStreaks.has(toolName)) {
          this.emptySearchStreaks.delete(toolName);
        }
        if (
          effectiveOk
          && !EXEMPT_DUPLICATE_TOOLS.has(toolName)
          && !WAIT_OR_POLL_RE.test(toolName)
          && !LIVE_POLL_READ_RE.test(toolName)
        ) {
          const trimmedOut = String(rawOutput ?? '').trim();
          const outHash = createHash('sha256').update(trimmedOut).digest('hex');
          const sig = `${toolName}::${canonicalizeToolArgs(args)}::${outHash}`;
          if (sig === this.lastIdenticalReadSig) {
            this.identicalReadCount += 1;
          } else {
            this.lastIdenticalReadSig = sig;
            this.identicalReadCount = 1;
          }
          identicalReadStreak = this.identicalReadCount;
          if (
            identicalReadStreak >= this.identicalReadThreshold
            && identicalReadStreak % this.identicalReadThreshold === 0
          ) {
            hints.push(
              `[HARNESS HINT] "${toolName}" returned identical output ${identicalReadStreak} consecutive times for identical arguments. If you are not waiting on an external state change, use the result already in context and move to your next step instead of repeating the same read.`,
            );
          }
        } else {
          this.lastIdenticalReadSig = null;
          this.identicalReadCount = 0;
        }
      }
    } else {
      this.lastIdenticalReadSig = null;
      this.identicalReadCount = 0;
      if (effectiveOk && !EXEMPT_DUPLICATE_TOOLS.has(toolName) && !WAIT_OR_POLL_RE.test(toolName)) {
        if (WORKSPACE_MUTATION_TOOLS.has(toolName)) {
          for (const k of [...this.succeededMutations.keys()]) {
            const sep = k.indexOf('::');
            const name = sep > 0 ? k.slice(0, sep) : k;
            if (WORKSPACE_SENSITIVE_EXEC_TOOLS.has(name)) {
              this.succeededMutations.delete(k);
              this.lastExecOutputHash.delete(k);
            }
          }
        }
        const key = this.mutationKey(toolName, args);
        if (WORKSPACE_SENSITIVE_EXEC_TOOLS.has(toolName)) {
          const outHash = createHash('sha256').update(String(rawOutput ?? '').trim()).digest('hex');
          const prevHash = this.lastExecOutputHash.get(key);
          if (prevHash !== undefined && prevHash === outHash) {
            const prev = this.succeededMutations.get(key) ?? 1;
            this.succeededMutations.set(key, prev + 1);
            duplicateMutation = true;
            hints.push(
              `[HARNESS NOTE — DUPLICATE ACTION] "${toolName}" with identical arguments already succeeded ${prev} time(s) earlier in this run with identical output and no intervening file edits. Verify whether you are repeating an already-completed action before calling it again.`,
            );
          } else {
            this.lastExecOutputHash.set(key, outHash);
            this.succeededMutations.set(key, 1);
          }
        } else {
          const prev = this.succeededMutations.get(key) ?? 0;
          this.succeededMutations.set(key, prev + 1);
          if (prev >= 1) {
            duplicateMutation = true;
            hints.push(
              `[HARNESS NOTE — DUPLICATE ACTION] "${toolName}" with identical arguments already succeeded ${prev} time(s) earlier in this run. Verify whether you are repeating an already-completed action before calling it again.`,
            );
          }
        }
      }
    }

    return {
      hint: hints.length > 0 ? hints.join('\n') : null,
      duplicateMutation,
      emptySearchStreak,
      consecutiveErrorStreak,
      identicalReadStreak,
    };
  }
}

const USER_DELIVERY_TOOL_RE = /(?:^|__)(?:send_message_to_user|reply_to_user)$/i;

/**
 * Identify an explicit environment user-delivery tool (e.g. GAIA2's
 * `AgentUserInterface__send_message_to_user`) declared in `tools`. Pure.
 */
export function findExplicitUserDeliveryTool(tools: ReadonlyArray<{ name: string }>): string | null {
  for (const t of tools) {
    if (typeof t?.name === 'string' && USER_DELIVERY_TOOL_RE.test(t.name.trim())) {
      return t.name.trim();
    }
  }
  return null;
}
