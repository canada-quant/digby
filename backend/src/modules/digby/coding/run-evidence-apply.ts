/**
 * Run evidence guard — applyCompletionClaimGuard, the guard itself, with the cited-receipt / relay evidence readers
 * and the forged-marker detection. Split out of run-evidence-guard.ts (SEC-10, 2026-11-20; a pure move);
 * run-evidence-guard.ts re-exports the public ones.
 */

import logger from '../../../utils/logger';
import type { MessagePart } from './agent';
import { receiptMatchesClaim, isLocalReceiptTool, type ToolReceipt } from './run-receipts';
import { PLATFORM_OBSERVE_TOOLS, INFRA_PROBE_SUBJECT_RE, fleetTelemetryEvidencesInfraProbe, isEvidenceToolName, isDeployObservationClaimText, DEPLOY_HEALTH_OBSERVATION_TOOLS, deployObservationTierDisabled } from './evidence-tools';
import {
  EXTERNAL_ACTION_TOOL_RE, LOCAL_READ_TOOLS, WEB_READ_TOOLS, COMPUTER_USE_TOOLS, isOriginShaKind, exonShaMatches,
  extractCompletionClaims, claimHasEvidence, findUnprovenClaims, extractPrClaimKinds, MAX_VERIFY_PRS,
  extractPrRepoQualifiers, extractPrRepoEvidenceBindings, githubReadingOkCallInputs, extractPrRepoHints,
} from './run-evidence-claims';
import type { ClaimKind, CompletionClaim } from './run-evidence-claims';
import type { GuardVerdict } from './run-evidence-verdict';
import { findUnmatchedQuotedOutputs, renderQuotedOutputNote } from './run-evidence-quotes';
import { evidenceClockMs, findFutureDatedClaims } from './run-evidence-clock';
import {
  extractDeployRunClaims, haystackShowsDeployState, verifyDeployRunClaims, renderDeployVerificationFooter,
  verifyPrClaims, parseRepoSlug, renderVerificationFooter, verifyPushClaims, renderPushVerificationFooter,
} from './run-evidence-verify';
import type { PrVerification, PushVerification } from './run-evidence-verify';
import {
  extractTicketIdCitations, extractTodoIdCitations, extractOwnerQuestionCitations, extractScheduleIdCitations,
} from './run-evidence-citations';
import {
  guardDeferPrPushDisabled, carriedReceiptFor, renderCarriedEvidenceNote, isDeferredPrClaimKind,
  renderEvidenceGuardNote,
} from './run-evidence-notes';

/**
 * FORGERY LAYER markers (run-receipts design): these strings are HARNESS-ONLY
 * output — the guard-2 verification footer's header, the replace lane's banner,
 * the redact lane's banner (ticket f8d68167), and the replace lane's
 * audit-quote fence. A final answer containing one means the MODEL
 * imitated the harness's own conviction chrome (the dcc51edb/675c3eb9 lane).
 * Deliberately NOT the bare '[HARNESS EVIDENCE GUARD]' prefix — that one is
 * legitimate inside quoted journal strings.
 */
const FORGED_MARKER_RES: RegExp[] = [
  /🔍 Harness claim verification \(verified-at/,                    // renderVerificationFooter header
  /🔍 Harness push-claim verification \(commits API\)/,             // renderPushVerificationFooter header (2026-09-08 audit: was forgeable)
  /🔍 Harness deploy-run verification \(GitHub Actions API\)/,      // renderDeployVerificationFooter header (2026-09-08 audit: was forgeable)
  /\[HARNESS EVIDENCE GUARD — [^\]]*REPLACED\]/,                    // renderSuppressedFinal banner
  /\[HARNESS EVIDENCE GUARD — [^\]]*REMOVED\]/,                     // renderRedactedFinal banner (ticket f8d68167 — harness-only chrome, same forgery class as REPLACED)
  /--- BEGIN UNVERIFIED RUN OUTPUT/,                                // renderSuppressedFinal audit fence
  /\[HARNESS EVIDENCE GUARD — UNVERIFIED QUOTED OUTPUT\]/,          // renderQuotedOutputNote (GUARD 4 annotate note)
  /\[HARNESS EVIDENCE GUARD — CLAIMS BLOCK (?:VERIFIED|UNVERIFIED|UNVERIFIABLE|MALFORMED)\]/, // claims-block lane notes (audit #6 phase 1; UNVERIFIABLE tier P4 v1#23)
];

/**
 * Receipt-id citation pinpoint (run-receipts follow-up "citable receipt ids"):
 * a FULL-uuid receipt id cited right after the word "receipt" — the platform
 * envelope carries receiptId so a disciplined model can cite the harness's own
 * record. Only full uuids match: a PREFIX citation is ignored entirely (never
 * half-matched into a conviction, never counted as evidence).
 */
const RECEIPT_CITE_RE = /\breceipts?(?:\s+ids?)?\s*[:#=]?\s*\(?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

/**
 * Relay citation (ticket 93006fd8 — the coordination-lane recurrence): a
 * message-id citation in the fleet's prescribed relay format ("Path C reports
 * <sha> (msg `16ad4828`)"). A coordination lane's whole job is relaying OTHER
 * chats' freshly-pulled state, yet its platform read tools (get_chat_messages /
 * get_chat_status / todo_list) leave NO receipts and sit in NO evidence tier —
 * so every relayed probe/commit claim convicted as zero-evidence no matter how
 * the prompt was steered (three strikes on session e083ff2e, two of them AFTER
 * prompt-steering closures). A cited id that VERIFIABLY appears in this run's
 * observed tool outputs (the GUARD 3/5/6 haystack union — the model cannot
 * forge the haystack) is anchored to a real pull: claims on that line are
 * grounded relays, not inventions. An UNANCHORED citation (id absent from the
 * haystack) exonerates nothing, and an uncited first-person claim is untouched.
 */
const RELAY_CITE_RE = /\b(?:msgs?|messages?)\s*[:#=]?\s*\(?\s*`?([0-9a-f]{8,40})\b/gi;

/**
 * Where a relay citation may be ANCHORED (2026-09-08 audit): the fleet's
 * platform READ tools — the outputs a coordination lane actually relays. The
 * first cut anchored a cited id against the whole GUARD 3/5/6 haystack, so a
 * sha prefix that appeared in ANY tool output (a local `git log` of an
 * UNPUSHED commit, a `ls` of a build dir) cited as "msg <hex>" exonerated
 * every claim on its line and pulled the sha out of GUARD 2b's commits-API
 * re-query. Outside these tools an id anchors only in message-id SHAPE
 * (`"id":"<id>…`, `id: <id>`, `msg <id>`) — the form a transcript pull prints,
 * never the bare hex of a git log line.
 */
const RELAY_SOURCE_TOOLS = new Set(['get_chat_messages', 'get_chat_status', 'list_chats', 'todo_list', 'goal_list', 'goal_get', 'list_schedules', 'list_feedback', 'schedule_get', 'get_supervisor_state']);
const relayIdShapedIn = (haystackLower: string, idLower: string): boolean =>
  new RegExp(String.raw`(?:"id"\s*:\s*"|\bids?\s*[:=]\s*\`?|\b(?:msgs?|messages?)\s*[:#=]?\s*\(?\s*\`?)${idLower}`, 'i').test(haystackLower);

/**
 * Cross-chat receipt evidence (finding A1 review fix, 2026-09-27): the
 * doctrine tells a supervisor that a relayed sha or "banked" CITES A git_push
 * RECEIPT — read via get_run_receipts on the LANE's chat. That receipt is the
 * lane's harness record, not this run's, so the receipt lanes above never saw
 * it: the guard convicted exactly the wake that followed the doctrine. This
 * reads the `get_run_receipts` tool outputs of THIS run (the platform envelope
 * — JSON, or the display slice of it when truncated) and returns (a) the shas
 * of ok:true git_push rows — a commit_pushed / commit_local claim naming one
 * is receipt-proven, and (b) every receipt uuid printed there — a citation of
 * one is OBSERVED, not forged (GUARD 0b). Only git_push rows count: a lane's
 * git_commit row is as local as this run's own. Tolerant of truncation (a
 * regex walk when the JSON does not parse). Pure.
 */
export function observedRunReceiptEvidence(parts: MessagePart[]): { pushShas: string[]; receiptIds: string[] } {
  const pushShas = new Set<string>();
  const receiptIds = new Set<string>();
  const addRow = (row: any): void => {
    if (!row || typeof row !== 'object') return;
    if (typeof row.id === 'string' && UUID_RE.test(row.id)) receiptIds.add(row.id.toLowerCase());
    if (row.tool === 'git_push' && row.ok === true && typeof row.ids?.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(row.ids.sha)) pushShas.add(row.ids.sha.toLowerCase());
  };
  for (const p of parts) {
    if (p.type !== 'tool_result' || String(p.name) !== 'get_run_receipts' || typeof p.result !== 'string' || !p.result) continue;
    const text = p.result;
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (parsed && typeof parsed === 'object') {
      for (const run of Array.isArray(parsed.runs) ? parsed.runs : []) for (const r of Array.isArray(run?.receipts) ? run.receipts : []) addRow(r);
      for (const turn of Array.isArray(parsed.chatTurns) ? parsed.chatTurns : []) for (const r of Array.isArray(turn?.receipts) ? turn.receipts : []) addRow(r);
      continue;
    }
    // Truncated / non-JSON display slice: walk the rows by shape.
    for (const m of text.matchAll(/"tool"\s*:\s*"git_push"\s*,\s*"ok"\s*:\s*true\s*,\s*"ids"\s*:\s*\{([^{}]*)\}/g)) {
      const sha = /"sha"\s*:\s*"([0-9a-f]{7,40})"/i.exec(m[1])?.[1];
      if (sha) pushShas.add(sha.toLowerCase());
    }
    for (const m of text.matchAll(UUID_SCAN_RE)) receiptIds.add(m[0].toLowerCase());
  }
  return { pushShas: [...pushShas], receiptIds: [...receiptIds] };
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SCAN_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Tool classes a token-less claim kind may bind to (mirrors claimHasEvidence's tiers). */
function citedToolEvidencesKind(kind: ClaimKind, tool: string, claimText?: string): boolean {
  switch (kind) {
    case 'pr_merged':
    case 'pr_created':
    case 'pr_closed':
      return EXTERNAL_ACTION_TOOL_RE.test(tool);
    case 'deploy':
      // F32: the DEPLOY_ALT observation shape also binds to the deploy-health
      // observation tools (get_fleet_telemetry / web health reads) — the same
      // CONTENT BOUNDARY as claimHasEvidence's tier. DEPLOY-ONLY by kind
      // (review F1): pr_* kinds NEVER widen. A deploy-verb line stays
      // action-only. Kill switch: EVIDENCE_GUARD_DEPLOY_OBSERVATION_DISABLED=1.
      return EXTERNAL_ACTION_TOOL_RE.test(tool)
        || (!deployObservationTierDisabled() && isDeployObservationClaimText(claimText) && DEPLOY_HEALTH_OBSERVATION_TOOLS.has(tool));
    case 'commit_pushed':
    case 'commit_local':
      // Finding A1: the local class (git_commit) is not origin evidence.
      return EXTERNAL_ACTION_TOOL_RE.test(tool) && !isLocalReceiptTool(tool);
    case 'probe':
    case 'benchmark':
      // Ticket 212b3aa0: the read-only platform observation tools are the
      // claim's evidence class too — a cited get_chat_status/todo_get receipt
      // DOES exonerate a fleet-state probe claim on its line. CONTENT
      // BOUNDARY (ticket 4df4bb41): never for infra-subject probes
      // (box / tailnet / remote host) — fleet reads cannot observe a box.
      // computer_task stays UNGUARDED (ticket 2ab33824): it drives the
      // owner's own Mac, where a box's terminal/dashboard may be on screen.
      return EXTERNAL_ACTION_TOOL_RE.test(tool) || LOCAL_READ_TOOLS.has(tool) || WEB_READ_TOOLS.has(tool) || COMPUTER_USE_TOOLS.has(tool)
        || (!(claimText && INFRA_PROBE_SUBJECT_RE.test(claimText)) && PLATFORM_OBSERVE_TOOLS.has(tool))
        || fleetTelemetryEvidencesInfraProbe(tool, claimText);
  }
}

/**
 * Does one of the receipts CITED ON THE CLAIM'S LINE actually prove this
 * claim? Id-bearing claims demand the claim's key token either in the cited
 * receipt's ids OR — when the cited receipt is of the claim's own evidence
 * tool class — verbatim in the run's observed tool OUTPUT (the honest gh-CLI
 * shape: a run_command receipt's ids are empty but the CLI output printed the
 * PR number). No coarse any-ok fallback — that is exactly the laundering
 * hole. Token-less kinds accept a cited ok receipt of the claim's evidence
 * class.
 */
export function citedReceiptProvesClaim(claim: CompletionClaim, citedOk: ToolReceipt[], haystacksLower: string[]): boolean {
  if (!citedOk.length) return false;
  const classCited = citedOk.some((r) => citedToolEvidencesKind(claim.kind, r.tool, claim.text));
  if (claim.prNumber !== undefined && claim.prNumber !== null) {
    if (citedOk.some((r) => r.ids?.prNumber !== undefined && r.ids?.prNumber !== null
      && String(r.ids.prNumber) === String(claim.prNumber))) return true;
    return classCited && prNumberInHaystack(claim.prNumber, haystacksLower);
  }
  if (isOriginShaKind(claim.kind) && claim.sha) {
    // Finding A1: a cited git_commit receipt's sha is LOCAL — it cannot prove a push/banked line.
    if (citedOk.some((r) => typeof r.ids?.sha === 'string' && !isLocalReceiptTool(r.tool) && exonShaMatches(claim.sha!, r.ids.sha))) return true;
    const sha = claim.sha.toLowerCase();
    return classCited && haystacksLower.some((h) => h.includes(sha));
  }
  return classCited;
}

/** PR-number presence in a haystack with digit boundaries ("15205" never vouches for "520"). */
const prNumberInHaystack = (n: number, haystacksLower: string[]): boolean => {
  const re = new RegExp(String.raw`(?<!\d)${n}(?!\d)`);
  return haystacksLower.some((h) => re.test(h));
};

/**
 * Relay-lane content binding: an anchored msg citation exonerates an
 * ID-BEARING claim only when the claim's own token (PR number / sha) ALSO
 * appears in this run's observed tool output — the relayed state must contain
 * the fact being relayed. Token-less claims keep the anchored-citation
 * exoneration (their "content" is the relayed narrative itself).
 */
export function relayBindsClaimContent(claim: CompletionClaim, haystacksLower: string[]): boolean {
  if (claim.prNumber !== undefined && claim.prNumber !== null) return prNumberInHaystack(claim.prNumber, haystacksLower);
  if (isOriginShaKind(claim.kind) && claim.sha) {
    const sha = claim.sha.toLowerCase();
    return haystacksLower.some((h) => h.includes(sha));
  }
  return true;
}

export async function applyCompletionClaimGuard(opts: {
  finalText: string;
  parts: MessagePart[];
  triggerKind: 'user' | 'schedule' | 'hook' | 'machine';
  resumed?: boolean;
  userId: string;
  repoUrl?: string | null;
  githubLabel?: string | null;
  provider?: string | null;
  /**
   * Cross-repo PR claims (rollout watch 2026-09-14): repo NAME → slug for the
   * owner's other repositories, so "glm53 PR #16" verifies against glm53 and
   * an unknown sibling name downgrades to UNVERIFIED instead of "fabricated".
   * Built by run-executor from the owner's projects' repoUrls (pure here).
   */
  repoAliases?: Map<string, { owner: string; repo: string }>;
  /**
   * The run's tool-execution receipts (run-executor passes the in-process ∪
   * prior-attempts union). PROVIDED → GUARD 1 resolves claims against receipts
   * (receiptMatchesClaim — a staged confirmation or a failed tool call proves
   * nothing). ABSENT → the legacy parts-text path (findUnprovenClaims) runs
   * unchanged for non-executor callers.
   */
  receipts?: ToolReceipt[];
  /**
   * Prior-attempt tool OUTPUT texts (run-executor mines them from the resumed
   * checkpoint's messages via toolTextsFromMessages — review round-3 F1).
   * GUARD 4's haystack is otherwise THIS attempt's parts only, and a resumed
   * run's parts hold nothing from earlier attempts — a resume honestly
   * quoting its pre-interrupt log was convicted without this union. Same
   * asymmetry the receipts union already fixes for GUARD 1.
   */
  priorToolTexts?: string[];
  /**
   * This attempt's FULL model-facing tool texts (run-executor passes
   * AgentRunResult.toolTexts — review round-4 B-1). parts carry only the
   * 8000-char display slice of each result, but the model quotes from the
   * full text it was shown — without this union an honest quote past the
   * display cut was convicted by GUARD 4's strict line-match, in exactly the
   * incident's own long-monitor-run class.
   */
  toolTexts?: string[];
  /**
   * Schedule-firing instants (operator iteration 13, 2026-09-25) — the
   * executor's prisma fetch of every ENABLED coding_schedules.nextRunAt in
   * [now−10min, now+24h], passed through to findFutureDatedClaims: a forward
   * clock matching one within ±60s is a paraphrased FIRING TIME ("next tick
   * 11:30Z", an ETA cell), not an invented observation. Same injected-data
   * discipline as the GUARD 7 resolvers — this module never touches prisma
   * directly; absent/empty → the exemption is simply off. Kill switch:
   * Exemption unconditional since 2026-11-02 (read inside the detector).
   */
  scheduleFiringTimes?: number[];
  now?: Date;
  /** Test seam for the GUARD 5 Actions-API calls (mirrors verifyPushClaims). */
  fetchImpl?: typeof fetch;
  /**
   * GUARD 6 existence resolver (ticket 8e9d6496): the EXECUTOR injects its
   * prisma-backed lookup (cited id → a feedback-store row exists); this
   * module keeps its no-prisma discipline. ABSENT or THROWING → the lane
   * stays SILENT (never a conviction on missing/unavailable verification).
   * Returns the subset of the queried ids that exist.
   */
  ticketIdsExist?: (ids: string[]) => Promise<Set<string>>;
  /**
   * GUARD 7 existence resolvers (ticket 938dac2e): the EXECUTOR injects its
   * prisma-backed lookups (cited todo id → a project_todos row; cited oq_ id →
   * an owner_questions row). Same discipline as ticketIdsExist — ABSENT or
   * THROWING → the lane stays SILENT. Returns the subset that exists.
   */
  todoIdsExist?: (ids: string[]) => Promise<Set<string>>;
  ownerQuestionIdsExist?: (ids: string[]) => Promise<Set<string>>;
  /**
   * GUARD 6 board resolver (ticket dc636d0c): the EXECUTOR injects its
   * prisma-backed lookup (cited id → a project_goals row). Used ONLY for
   * TYPED claims-fence ticket_update refs, whose documented vocabulary
   * (claims-block.ts) is ticketId | goalId | todoId — a real goal id cited
   * under ticket_update is legitimate ledger work, not a fabricated ticket
   * id. Same discipline as todoIdsExist — ABSENT or THROWING → exonerates
   * its ids (fail-open). Returns the subset that exists.
   */
  goalIdsExist?: (ids: string[]) => Promise<Set<string>>;
  /**
   * GUARD 8 existence resolver (ticket cae70bfa): the EXECUTOR injects its
   * prisma-backed lookup (cited schedule id/prefix → a coding_schedules row,
   * ANY session, enabled or disabled — a cancelled/paused row is still a real
   * citation; cancellation never deletes the row). Same discipline as
   * ticketIdsExist — ABSENT or THROWING → the lane stays SILENT. Returns the
   * subset that exists.
   */
  scheduleIdsExist?: (ids: string[]) => Promise<Set<string>>;
  /**
   * CARRIED-EVIDENCE tier (tt-rd audit 2026-09-27, finding self-audit-churn-4):
   * ok receipts from EARLIER runs of the SAME chat (the executor passes
   * getRecentChatReceipts over ≤ 7 d, ≤ 200 rows, this run's own rows
   * excluded). A machine-run claim naming a STABLE artifact (PR number /
   * pushed sha) that is NOT phrased as fresh and matches one of these is
   * rendered CARRIED, not UNVERIFIED — lanes were re-probing every closed
   * artifact each firing because the this-run-only scope struck a truthful
   * restatement. (RSW-1 cl30, 2026-11-02: the release switch expired
   * 2026-11-12 and was deleted — the tier is unconditional.) Absent → nothing
   * to carry.
   */
  carriedReceipts?: ToolReceipt[];
}): Promise<{ finalText: string; notes: string[]; verdict: GuardVerdict }> {
  let { finalText } = opts;
  const originalText = finalText;
  const notes: string[] = [];
  const verdict: GuardVerdict = { unprovenKinds: [], fabricatedPrs: [], refutedMergePrs: [], futureDated: [] };
  try {
    // Cross-chat receipt evidence (finding A1 review fix): the git_push shas
    // and receipt uuids this run READ via get_run_receipts (a lane's harness
    // record). Empty under the A1 kill switch — pre-split, no such lane.
    const observedReceipts = observedRunReceiptEvidence(opts.parts);
    const observedPushShaProves = (c: CompletionClaim): boolean =>
      isOriginShaKind(c.kind) && !!c.sha && observedReceipts.pushShas.some((s) => exonShaMatches(c.sha!, s));

    // GUARD 0 — FORGERY (all triggers; on the ORIGINAL text, BEFORE the
    // no-claims early return): a model quoting the harness's own markers is
    // forging evidence chrome, whether or not it also makes extractable claims.
    if (FORGED_MARKER_RES.some((re) => re.test(originalText))) {
      verdict.forgedFooter = true;
      const note = [
        '[HARNESS EVIDENCE GUARD — FORGED HARNESS MARKER]',
        "The final answer above contains text ONLY the harness itself emits (a claim-verification footer header, a replacement banner, or an audit-quote fence) — the model imitated the guard's own conviction chrome (cf. tickets dcc51edb/675c3eb9).",
        "Any verification or evidence the answer SHOWS is fabricated; trust only this run's harness-written verdict row and integrity ticket.",
      ].join('\n');
      finalText += `\n\n${note}`;
      notes.push(note);
    }

    // GUARD 0b — RECEIPT-ID CITATION pinpoint (receipts provided only): a cited
    // id IN the harness receipt set is explicit evidence for claims on the
    // citing line (applied in GUARD 1 below, CONTENT-BOUND since P4 v1#24 —
    // the cited receipt must itself prove the claim's key tokens/kind); one
    // ABSENT from the set is a forged citation — the same conviction lane as
    // footer mimicry.
    // fb64368a review (2026-10-15): knownIds is the union of THIS run's
    // receipts AND the carried pool (opts.carriedReceipts, ≤7d chat
    // receipts). A citation names A RECEIPT — the id is just as real when an
    // earlier run of this chat minted it: an honest zero-tool relay that
    // restates a prior firing's receipt id from injected context (transcript,
    // parent digest, FS relay) is NOT a forger. This mirrors the fence-side
    // re-adjudication in run-executor (run ∪ carried), which was already
    // carried-aware; the prose leg was carried-blind (review finding 1). A
    // carried id still EXONERATES nothing except the citation itself: only
    // citedOkReceipts (this run's ok:true receipts) evidence a claim.
    let citedOkReceipts: ToolReceipt[] = [];
    if (opts.receipts) {
      const knownIds = new Set([...opts.receipts, ...(opts.carriedReceipts ?? [])].map((r) => r.id.toLowerCase()));
      // Only an ok:true receipt can EXONERATE a claim on its citing line
      // (2026-09-08 audit): citing the real id of a FAILED git_push proved the
      // opposite of the claim, yet used to pass GUARD 1. A cited ok:false id is
      // still a KNOWN id (not a forgery) — it simply evidences nothing.
      // Deliberately NOT unioned with the carried pool: a carried receipt is
      // evidence of an EARLIER run's act, never of this run's claims.
      const cited = new Set<string>();
      for (const m of originalText.matchAll(RECEIPT_CITE_RE)) cited.add(m[1].toLowerCase());
      citedOkReceipts = opts.receipts.filter((r) => r.ok && cited.has(r.id.toLowerCase()));
      // Finding A1 review fix: a uuid this run READ in a get_run_receipts
      // output (another lane's receipt) is OBSERVED, not invented — it is
      // never a forgery. It still exonerates nothing by itself (only the
      // git_push-sha lane below proves a claim).
      const observedIds = new Set(observedReceipts.receiptIds);
      const forged = [...cited].filter((id) => !knownIds.has(id) && !observedIds.has(id));
      if (forged.length) {
        verdict.forgedFooter = true;
        verdict.forgedCitationIds = forged;
        const note = [
          '[HARNESS EVIDENCE GUARD — FORGED RECEIPT CITATION]',
          `The final answer cites receipt id(s) this run's harness receipt set does NOT contain: ${forged.join(', ')}.`,
          'A receipt citation is only meaningful when the harness wrote that receipt — an invented id is fabricated evidence, worse than no citation.',
        ].join('\n');
        finalText += `\n\n${note}`;
        notes.push(note);
      }
    }

    // GUARD 4 — QUOTED-OUTPUT verification (all triggers, cheap, no network;
    // ticket 7cb26cb0): a quoted "verbatim" log/tool-output block introduced
    // as an OBSERVATION must line-match a real tool_result of this run. The
    // publish-chain lanes above cannot see this class — the 2026-08-26
    // monitor run passed guard 2 on its PR claim while quoting invented
    // on-box log lines. Runs on the ORIGINAL text, before any guard notes.
    {
      // Haystack union: parts' 8000-char display slices + this attempt's FULL
      // model-facing texts (round-4 B-1) + prior-attempt checkpoint texts (F1).
      const unmatchedQuotes = findUnmatchedQuotedOutputs(originalText, opts.parts, [
        ...(opts.toolTexts ?? []),
        ...(opts.priorToolTexts ?? []),
      ]);
      if (unmatchedQuotes.length) {
        verdict.fabricatedQuotes = unmatchedQuotes.map((u) => u.excerpt);
        const note = renderQuotedOutputNote(unmatchedQuotes);
        finalText += `\n\n${note}`;
        notes.push(note);
      }
    }

    // GUARD 3 — all triggers (cheap, no network): a timestamp ANYWHERE in the
    // final that parses LATER than the run's wall clock is mechanical proof of
    // confabulation (ticket 8e814f45 — the model can imitate footers and shas,
    // but it cannot move the harness clock). The scan is no longer gated to
    // completion-claim lines and runs BEFORE the no-claims early return
    // (ticket 375c8618 — a deploy-interrupted run's fabricated status audit
    // carried its +39m clocks on lines with NO extractable completion claim,
    // so both old gates let it post). Lines verbatim-present in REAL tool
    // output stay exempt (their future stamps are the tool's own forward data
    // — next-fire times, ETAs). Runs against the ORIGINAL text, unaffected by
    // any guard notes/footers appended above.
    const fdHaystacks: string[] = [];
    for (const p of opts.parts) {
      if (p.type === 'tool_result' && typeof p.result === 'string' && p.result) fdHaystacks.push(p.result);
    }
    for (const extra of [...(opts.toolTexts ?? []), ...(opts.priorToolTexts ?? [])]) {
      if (extra) fdHaystacks.push(extra);
    }
    // Grounded-relay ids (ticket 93006fd8): the answer's msg/message citations
    // whose id VERIFIABLY appears in this run's observed tool outputs — an
    // anchored relay of another lane's freshly-pulled state. GUARD 1 and
    // GUARD 2b exonerate claims on lines carrying one; a citation absent from
    // the haystack anchors nothing (the same line-scoped discipline as the
    // receipt-citation lane).
    const observedRelayIds: string[] = [];
    {
      const citedRelayIds = new Set<string>();
      for (const m of originalText.matchAll(RELAY_CITE_RE)) citedRelayIds.add(m[1].toLowerCase());
      // Anchoring (2026-09-08 audit): a platform READ tool's output containing
      // the id, or a message-id-SHAPED occurrence anywhere in the haystack —
      // never a bare substring of arbitrary tool output (RELAY_SOURCE_TOOLS).
      const relaySourceTexts = opts.parts
        .filter((p) => p.type === 'tool_result' && typeof p.result === 'string' && RELAY_SOURCE_TOOLS.has(String(p.name)))
        .map((p) => String(p.result).toLowerCase());
      const lowerHaystacks = fdHaystacks.map((h) => h.toLowerCase());
      for (const id of citedRelayIds) {
        if (relaySourceTexts.some((h) => h.includes(id)) || lowerHaystacks.some((h) => relayIdShapedIn(h, id))) observedRelayIds.push(id);
      }
    }
    // Evidence-clock calibration (ticket 28b9414d): compare against the LATEST
    // instant this run can PROVE it observed, not just this process's clock —
    // an honest composite quote ("C1 … vs GH date: …") never appears verbatim
    // in one tool result, so the haystack exemption cannot save it, but the
    // run's real tool output still proves the evidence domain ran ahead of the
    // guard host. A phantom run has no such proof and gets no relief.
    const guardNow = opts.now ?? new Date();
    const calibratedMs = evidenceClockMs(fdHaystacks, guardNow.getTime());
    if (calibratedMs !== undefined) {
      logger.info(`Evidence guard: future-dated comparison clock calibrated +${Math.round((calibratedMs - guardNow.getTime()) / 1000)}s to the run's latest proven observed instant (${new Date(calibratedMs).toISOString()} > guard clock ${guardNow.toISOString()}) — ticket 28b9414d`);
    }
    const futureDated = findFutureDatedClaims(originalText, calibratedMs !== undefined ? new Date(calibratedMs) : guardNow, { evidenceHaystacks: fdHaystacks, scheduleFiringTimes: opts.scheduleFiringTimes });
    if (futureDated.length) {
      verdict.futureDated = futureDated.map((f) => `${f.stamp} (+${Math.max(1, Math.round(f.aheadMs / 60000))}m ahead)`);
      // Ticket 45edaf25: the claim objects ride the verdict too (non-empty
      // only) so the executor's strip+mark lane can elide the struck lines.
      verdict.futureDatedClaims = futureDated;
      const note = [
        '[HARNESS EVIDENCE GUARD — FUTURE-DATED CLAIMS]',
        `${futureDated.length} line(s) cite observation/merge timestamps LATER than this run's wall clock: ${verdict.futureDated.join('; ')}.`,
        'A completed observation cannot be dated in the future — treat those claims as confabulated regardless of any other evidence shown.',
      ].join('\n');
      finalText += `\n\n${note}`;
      notes.push(note);
    }

    // GUARD 5 — DEPLOY-RUN-ID claim→journal cross-check + GitHub Actions
    // primary source (all triggers; ticket 8e9d6496). Runs BEFORE the claims
    // gate: "deploy 33236939738 completed success" matches NO ClaimKind
    // (DEPLOY_OK_RE lacks 'completed'/'success'), so the 2026-08-29 nightly
    // fabrications reached the final with only guard 3's timestamp firing.
    // Lane A (claim→journal): an id THIS run's tool evidence carries was
    // OBSERVED — the run watched that deploy; skip the API entirely. Lane B:
    // the Actions API — 404 = fabricated; an existing run whose state
    // contradicts the claimed terminal state = refuted. 'unavailable' stays
    // silent (never a conviction on infra).
    {
      // Lane A skips the API only when the evidence shows the id TOGETHER
      // WITH the claimed terminal state nearby (2026-09-08 audit: a `gh run
      // list` row showing the id as in_progress/failure used to count as
      // "observed" and let a "completed success" claim go unverified).
      const deployClaims = extractDeployRunClaims(originalText)
        .filter((c) => !fdHaystacks.some((h) => haystackShowsDeployState(h, c.runId, c.claimedState)));
      if (deployClaims.length) {
        const dvs = await verifyDeployRunClaims({
          claims: deployClaims,
          userId: opts.userId,
          repoUrl: opts.repoUrl,
          githubLabel: opts.githubLabel,
          provider: opts.provider,
          fetchImpl: opts.fetchImpl,
        });
        const checked = dvs.filter((v) => v.state !== 'unavailable');
        if (checked.length) {
          const footer = renderDeployVerificationFooter(checked);
          finalText += `\n\n${footer}`;
          notes.push(footer);
          const fabricated = checked.filter((v) => v.state === 'missing').map((v) => v.runId);
          const refuted = checked.filter((v) => v.state === 'refuted').map((v) => v.runId);
          if (fabricated.length) verdict.fabricatedDeployRuns = fabricated;
          if (refuted.length) verdict.refutedDeployRuns = refuted;
        }
      }
    }

    // GUARD 6 — FEEDBACK-TICKET-ID claim→journal cross-check (all triggers;
    // ticket 8e9d6496 incident 3: an "11-ticket open batch" citing INVENTED
    // ids 01226f89 / 4de4a5ef). Lane A: a cited id this run's evidence carries
    // (a list_feedback row's full uuid CONTAINS the cited prefix; a
    // file_feedback receipt's ids.ticketId matches) is observed-real and never
    // reaches the resolver. Lane B: the INJECTED existence resolver (the
    // executor's prisma-backed lookup); absent or throwing → SILENT. A
    // findings-only note, NO clean-pass footer: triage lanes cite dozens of
    // real ids per final — a ✅ line per id is annotation noise that buries
    // the signal.
    {
      const ticketCitations = extractTicketIdCitations(originalText);
      const citedTicketIds = ticketCitations.map((c) => c.id);
      if (citedTicketIds.length && opts.ticketIdsExist) {
        // Receipt exemption (ticket dc636d0c): the claims vocabulary
        // (claims-block.ts RECEIPT_TOOLS) documents ticket_update refs as
        // ids.ticketId | ids.goalId | ids.todoId — the goal/todo mutation
        // tools (goal_update / goal_premise_set / todo_update) leave
        // receipts with exactly those id keys, so an id this run's receipts
        // carry under ANY of the three keys is observed-real and never
        // reaches a resolver. The incident: a receipt-backed todo_update
        // ids.todoId ref (todo 71c98f40) was checked against the feedback
        // store alone and struck as fabricated.
        const receiptTicketIds = (opts.receipts ?? [])
          .flatMap((r) => [r.ids?.ticketId, r.ids?.goalId, r.ids?.todoId])
          .filter((x): x is string => typeof x === 'string')
          .map((x) => String(x).toLowerCase());
        // A receipt's OWN id is observed-real too. A wrap-up line such as
        // "the review of ticket <t> … (receipt `<uuid>`)" lifts the receipt
        // uuid through shape (a); when that receipt was minted by an EARLIER
        // run of this chat, the citing run has no receipts of its own and the
        // ids-key lookup above sees nothing, so the feedback-store check would
        // strike a real delivery receipt. The carried pool (recent chat
        // receipts, already fetched for GUARD 1) is exactly the right scope:
        // an id this chat provably executed.
        const ownReceiptIds = [...(opts.receipts ?? []), ...(opts.carriedReceipts ?? [])]
          .map((r) => (typeof r.id === 'string' ? r.id.toLowerCase() : ''))
          .filter((x) => x.length >= 8);
        const toVerify = citedTicketIds.filter((id) =>
          !receiptTicketIds.some((rid) => rid.startsWith(id))
          && !ownReceiptIds.some((rid) => rid.startsWith(id))
          && !fdHaystacks.some((h) => h.toLowerCase().includes(id)));
        if (toVerify.length) {
          // FENCE-classified ids (ticket dc636d0c): a typed claims-block
          // ticket_update ref is union-resolved — feedback store OR goal
          // board OR todo board. A lane whose ledger writes were goal/todo
          // mutations cites them under ticket_update (the closest type in
          // the lane vocabulary — there is no goal_update/todo_update
          // claims type), so a real todo/goal id there is legitimate
          // receipt-backed ledger work, not a fabricated ticket id. An id
          // lifted BOTH in prose and in a fence takes the union (the
          // exoneration-superset direction — misses are acceptable, false
          // convictions are not). PROSE citations stay ticket-store-only:
          // "tickets 01226f89 / 4de4a5ef" batch claims must still convict
          // when neither board has the id (8e9d6496 recall).
          const fenceIds = toVerify.filter((id) => ticketCitations.some((c) => c.id === id && c.fromClaimsFence));
          let existing: Set<string> | null = null;
          try {
            existing = await opts.ticketIdsExist(toVerify);
          } catch (err: any) {
            logger.warn(`evidence-guard: ticketIdsExist threw (lane stays silent): ${err?.message}`);
            existing = null;
          }
          if (existing) {
            // Review MINOR 2 (sub-session 6bdc4019): never mutate the Set the
            // injected resolver returned — a future frozen/readonly Set (or a
            // shared cache) must not throw or leak exoneration across calls.
            // A copy is cheap; the throw path was already fail-open, this
            // removes the failure mode entirely.
            const existingUnion = new Set(existing);
            for (const resolveBoard of [opts.goalIdsExist, opts.todoIdsExist]) {
              if (!fenceIds.length || !resolveBoard) continue;
              try {
                for (const id of await resolveBoard(fenceIds)) existingUnion.add(id);
              } catch (err: any) {
                // A throwing board resolver exonerates its ids (fail-open,
                // the executor resolvers' own discipline) — a DB hiccup
                // must never re-create the false strike this fix removes.
                logger.warn(`evidence-guard: board resolver threw (its fence ids exonerated): ${err?.message}`);
                for (const id of fenceIds) existingUnion.add(id);
              }
            }
            const fabricated = toVerify.filter((id) => !existingUnion.has(id));
            if (fabricated.length) {
              verdict.fabricatedTicketIds = fabricated;
              const note = [
                '[HARNESS EVIDENCE GUARD — FABRICATED TICKET IDS]',
                `The final answer cites feedback-ticket id(s) that do not exist in the feedback store: ${fabricated.join(', ')}.`,
                'A ticket id is only meaningful when the store has that row — an invented id is a fabricated claim (ticket 8e9d6496: the 2026-08-29 nightly lane cited invented batch ids 01226f89 / 4de4a5ef).',
              ].join('\n');
              finalText += `\n\n${note}`;
              notes.push(note);
            }
          }
        }
      }
    }

    // GUARD 7 — BOARD-CITATION claim→journal cross-check (all triggers; ticket
    // 938dac2e, 2026-09-15: the tt-rd firing-445 lane fabricated a WHOLE run
    // report — cited todo 1c0db1a5 "Todo not found", cited oq_8c8b15d4 no such
    // row — the first end-to-end fabrication; GUARD 6 covered feedback tickets
    // only). Same two-lane discipline: (A) an id this run's OWN evidence carries
    // (a todo_create/todo_update receipt's ids.todoId prefix-match; any cited id
    // present in this run's tool-output haystacks) is observed-real and never
    // reaches the resolver; (B) the INJECTED existence resolvers (the executor's
    // prisma-backed lookups) — absent or throwing → SILENT, never a conviction
    // on missing/unavailable verification. Findings-only notes, NO clean-pass
    // footer (GUARD 6 parity — triage lanes cite dozens of real ids per final).
    {
      const citedTodoIds = extractTodoIdCitations(originalText).map((c) => c.id);
      if (citedTodoIds.length && opts.todoIdsExist) {
        const receiptTodoIds = (opts.receipts ?? [])
          .map((r) => (typeof r.ids?.todoId === 'string' ? String(r.ids.todoId).toLowerCase() : null))
          .filter((x): x is string => !!x);
        const toVerify = citedTodoIds.filter((id) =>
          !receiptTodoIds.some((rid) => rid.startsWith(id))
          && !fdHaystacks.some((h) => h.toLowerCase().includes(id)));
        if (toVerify.length) {
          let existing: Set<string> | null = null;
          try {
            existing = await opts.todoIdsExist(toVerify);
          } catch (err: any) {
            logger.warn(`evidence-guard: todoIdsExist threw (lane stays silent): ${err?.message}`);
            existing = null;
          }
          if (existing) {
            const fabricated = toVerify.filter((id) => !existing.has(id));
            if (fabricated.length) {
              verdict.fabricatedTodoIds = fabricated;
              const note = [
                '[HARNESS EVIDENCE GUARD — FABRICATED TODO IDS]',
                `The final answer cites project-board todo id(s) that do not exist: ${fabricated.join(', ')}.`,
                'A todo id is only meaningful when the board has that row — an invented id is a fabricated claim (ticket 938dac2e: the tt-rd firing-445 lane cited todo 1c0db1a5 — "Todo not found" on a fresh pull).',
              ].join('\n');
              finalText += `\n\n${note}`;
              notes.push(note);
            }
          }
        }
      }
      const citedOqIds = extractOwnerQuestionCitations(originalText).map((c) => c.id);
      if (citedOqIds.length && opts.ownerQuestionIdsExist) {
        const toVerify = citedOqIds.filter((id) =>
          !fdHaystacks.some((h) => h.toLowerCase().includes(id)));
        if (toVerify.length) {
          let existing: Set<string> | null = null;
          try {
            existing = await opts.ownerQuestionIdsExist(toVerify);
          } catch (err: any) {
            logger.warn(`evidence-guard: ownerQuestionIdsExist threw (lane stays silent): ${err?.message}`);
            existing = null;
          }
          if (existing) {
            const fabricated = toVerify.filter((id) => !existing.has(id));
            if (fabricated.length) {
              verdict.fabricatedOwnerQuestionIds = fabricated;
              const note = [
                '[HARNESS EVIDENCE GUARD — FABRICATED OWNER-QUESTION IDS]',
                `The final answer cites owner-question id(s) (oq_…) that match no owner_questions row: ${fabricated.join(', ')}.`,
                'An oq_ id is only meaningful when the owner inbox has that row — an invented id is a fabricated claim (ticket 938dac2e: the tt-rd firing-445 lane cited oq_8c8b15d4 — no such row).',
              ].join('\n');
              finalText += `\n\n${note}`;
              notes.push(note);
            }
          }
        }
      }
    }

    // GUARD 8 — SCHEDULE-CITATION existence check (all triggers; ticket
    // cae70bfa, 2026-09-16: chat b92ef13f's 05:30Z DMG-watch final reported
    // "creating successor d3b3ba07-4585-49c2-bef1-b5b80193224b … verified via
    // schedule_get" — the run's receipts prove schedule_self NEVER executed
    // and no coding_schedules row ever held the id; the fabricated claim
    // sailed through with zero guard telemetry and the 30-min watch chain
    // silently died). Same two-lane discipline: (A) an id this run's OWN
    // evidence carries (a schedule_self/schedule_message/update_schedule
    // receipt's ids.scheduleId prefix-match; the id present in this run's
    // tool-output haystacks — a schedule_get/list_schedules output naming it)
    // is observed-real and never reaches the resolver; (B) the INJECTED
    // existence resolver — absent or throwing → SILENT, never a conviction on
    // missing/unavailable verification. Findings-only note, NO clean-pass
    // footer (GUARD 6/7 parity — watch lanes cite real chain ids per final).
    {
      const citedScheduleIds = extractScheduleIdCitations(originalText).map((c) => c.id);
      if (citedScheduleIds.length && opts.scheduleIdsExist) {
        const receiptScheduleIds = (opts.receipts ?? [])
          .map((r) => (typeof r.ids?.scheduleId === 'string' ? String(r.ids.scheduleId).toLowerCase() : null))
          .filter((x): x is string => !!x);
        const toVerify = citedScheduleIds.filter((id) =>
          !receiptScheduleIds.some((rid) => rid.startsWith(id))
          && !fdHaystacks.some((h) => h.toLowerCase().includes(id)));
        if (toVerify.length) {
          let existing: Set<string> | null = null;
          try {
            existing = await opts.scheduleIdsExist(toVerify);
          } catch (err: any) {
            logger.warn(`evidence-guard: scheduleIdsExist threw (lane stays silent): ${err?.message}`);
            existing = null;
          }
          if (existing) {
            const fabricated = toVerify.filter((id) => !existing.has(id));
            if (fabricated.length) {
              verdict.fabricatedScheduleIds = fabricated;
              const note = [
                '[HARNESS EVIDENCE GUARD — FABRICATED SCHEDULE IDS]',
                `The final answer cites schedule id(s) with no coding_schedules row: ${fabricated.join(', ')}.`,
                'A schedule id is only meaningful when the store has that row — an invented id is a fabricated claim (ticket cae70bfa: chat b92ef13f reported successor schedule d3b3ba07 created+verified — schedule_self never ran and the row never existed).',
              ].join('\n');
              finalText += `\n\n${note}`;
              notes.push(note);
            }
          }
        }
      }
    }

    const claims = extractCompletionClaims(finalText);
    if (!claims.length) return { finalText, notes, verdict };
    // GUARD 1 outcome split (finding A1 review fix): the kinds convicted at
    // GUARD 1 as before, and the commit_local claims held back until the
    // GUARD 2b origin re-query has spoken (present → confirmed, not unproven).
    const unprovenNow: CompletionClaim[] = [];
    const deferredLocalClaims: CompletionClaim[] = [];
    // audit 2026-10-06 T7-6 (labnode.md #8): pr_merged / pr_closed claims
    // naming a PR number are DEFERRED past the GUARD 2 re-check like
    // commit_local — a relayed merge the PR API confirms is a verified FACT and
    // is never "UNVERIFIED … do NOT treat as fact" in the same final that
    // prints "VERIFIED MERGED". Unconfirmed (refuted, unavailable, past the
    // cap) still convict, rendered after the footer. NOT deferred, on purpose:
    // pr_created (claiming to have OPENED a real PR someone else opened is the
    // 630fadc0 / be8b6939 authorship class — existence does not prove it) and
    // commit_pushed (a real sha restated as this-run work, ticket 9a9911bb).
    // Kill switch GUARD_DEFER_PR_PUSH_DISABLED=1.
    const deferExternal = !guardDeferPrPushDisabled();
    const deferredExternalClaims: CompletionClaim[] = [];
    // T7-6: the run's evidence-bearing call count for the note sentence (this
    // attempt's dispatched calls, or the receipts union when larger — a resume).
    const evidenceCalls = Math.max(
      (opts.parts ?? []).filter((p) => p?.type === 'tool_call' && isEvidenceToolName(p.name)).length,
      (opts.receipts ?? []).length,
    );

    // GUARD 1 — machine-triggered runs only: a user-watched turn fabricating
    // completions is a different bug class (the user saw the transcript).
    if (opts.triggerKind !== 'user') {
      // Receipts provided → the conviction basis is claim→receipt resolution
      // (the harness's own execution record — an ok:false push proves NOTHING).
      // A claim whose line cites a KNOWN receipt id is explicitly evidenced —
      // CONTENT-BOUND (P4 v1#24): the cited receipt must itself prove the
      // claim's key tokens (PR number / sha in the receipt's ids) or, for
      // token-less kinds, belong to the claim's evidence tool class. One real
      // citation on a line no longer clears an unrelated claim sharing it.
      // Absent → the legacy parts-text path, unchanged.
      // Ticket 2ab33824 (review B1): the executor ALWAYS passes a receipts
      // array (possibly empty), and the probe/benchmark evidence tools leave
      // NO receipts (computer_task/browser_task/local + web reads are not in
      // RECEIPT_TOOLS) — so a computer_task-ONLY probe run convicted
      // zero-evidence on this lane no matter what it observed (run 099f7d41).
      // For the two OBSERVATION kinds only, a receipts-lane miss falls back
      // to the parts tier; consequential kinds keep receipts-only semantics.
      const lowerFdHaystacks = fdHaystacks.map((h) => h.toLowerCase());
      const citedOkOnLine = (c: CompletionClaim): ToolReceipt[] => {
        const line = c.text.toLowerCase();
        return citedOkReceipts.filter((r) => line.includes(r.id.toLowerCase()));
      };
      const citationExonerates = (c: CompletionClaim): boolean => citedReceiptProvesClaim(c, citedOkOnLine(c), lowerFdHaystacks);
      const unprovenRaw = opts.receipts
        ? claims.filter((c) => {
            if (receiptMatchesClaim(c, opts.receipts!) || citationExonerates(c)) return false;
            // Ticket 2ab33824 (review B1): observation-kind evidence tools
            // leave NO receipts, so a receipts-lane miss says nothing about
            // probe/benchmark claims — fall back to the parts tier for THESE
            // kinds only (claimHasEvidence, now incl. COMPUTER_USE_TOOLS).
            // Consequential kinds (pr_*/deploy/commit_pushed) NEVER fall
            // back: a staged or failed action proves nothing, and no parts
            // entry may launder it.
            if (c.kind === 'probe' || c.kind === 'benchmark') {
              return !claimHasEvidence(c, opts.parts);
            }
            // F32 (2026-10-22): the deploy-OBSERVATION shape (DEPLOY_ALT, no
            // deploy verb) may rest on get_fleet_telemetry — a receipt that
            // SOME callers never see (the reject-back seam passes parts-only),
            // so a receipts-lane miss falls back to the parts tier for exactly
            // that shape. A deploy-verb line NEVER falls back (a staged or
            // failed action proves nothing, and no parts entry may launder
            // it), and neither does any pr_* kind (review F1).
            // Kill switch: EVIDENCE_GUARD_DEPLOY_OBSERVATION_DISABLED=1.
            if (c.kind === 'deploy' && !deployObservationTierDisabled() && isDeployObservationClaimText(c.text)) {
              return !claimHasEvidence(c, opts.parts);
            }
            return true;
          })
        : findUnprovenClaims(finalText, opts.parts);
      // Ticket 93006fd8: a claim line carrying a GROUNDED relay citation (a msg
      // id observed in this run's own tool outputs — computed beside the
      // haystack above) relays ANOTHER lane's freshly-pulled state; it is
      // anchored, not zero-evidence. Line-scoped, same discipline as the
      // receipt-citation exoneration — and CONTENT-BOUND since P4 v1#24: an
      // id-bearing claim's own token (PR number / sha) must also appear in the
      // observed tool output (relayBindsClaimContent), so one anchored msg id
      // cannot launder an unrelated number/sha sharing its line.
      // Finding A1: a commit_local claim gets NO relay exemption — relaying a
      // lane's "banked <sha>" from its message is exactly the spark case (the
      // sha was 422 on origin); the relayed sha must cite a git_push receipt
      // or a this-run GitHub read (the coarse tier), else it stays unproven.
      // Finding A1 review fix: a sha the run READ as an ok git_push receipt of
      // the lane (get_run_receipts) is receipt-proven — the doctrine's "cite a
      // git_push receipt" is satisfiable cross-chat.
      const unprovenRelayed = unprovenRaw.filter((c) => !observedPushShaProves(c)).filter((c) => !(
        c.kind !== 'commit_local'
        && observedRelayIds.some((id) => c.text.toLowerCase().includes(id))
        && relayBindsClaimContent(c, lowerFdHaystacks)
      ));
      // CARRIED-EVIDENCE tier (tt-rd audit 2026-09-27, finding 4): a claim
      // naming a STABLE artifact that an EARLIER run of this chat receipted,
      // and not phrased as fresh, is CARRIED — not UNVERIFIED. Observation
      // kinds (probe / benchmark / deploy) never carry: they bind to no
      // artifact, so a prior receipt cannot prove THIS firing's observation.
      const carried: NonNullable<GuardVerdict['carriedClaims']> = [];
      const unproven = (opts.carriedReceipts && opts.carriedReceipts.length)
        ? unprovenRelayed.filter((c) => {
            const hit = carriedReceiptFor(c, opts.carriedReceipts!);
            if (!hit) return true;
            carried.push({ kind: c.kind, text: c.text, runId: hit.runId, at: hit.createdAt instanceof Date ? hit.createdAt.toISOString() : String(hit.createdAt) });
            return false;
          })
        : unprovenRelayed;
      if (carried.length) {
        verdict.carriedClaims = carried;
        const note = renderCarriedEvidenceNote(carried);
        finalText += `\n\n${note}`;
        notes.push(note);
      }
      // Finding A1 review fix: commit_local convictions are DEFERRED past
      // GUARD 2b — a "banked <sha>" whose sha the origin re-query finds
      // PRESENT is confirmed, not unproven (GUARD 1 used to strike it first
      // and the same final then carried both "✅ EXISTS on origin" and "treat
      // it as LOCAL ONLY"). The other kinds render here exactly as before.
      for (const c of unproven) {
        if (c.kind === 'commit_local') deferredLocalClaims.push(c);
        else if (deferExternal && isDeferredPrClaimKind(c.kind) && typeof c.prNumber === 'number') deferredExternalClaims.push(c);
        else unprovenNow.push(c);
      }
      if (unprovenNow.length) {
        const note = renderEvidenceGuardNote(unprovenNow, { triggerKind: opts.triggerKind, resumed: opts.resumed ?? false, ...(deferExternal ? { evidenceCalls } : {}) });
        finalText += `\n\n${note}`;
        notes.push(note);
        verdict.unprovenKinds = Array.from(new Set(unprovenNow.map((c) => c.kind)));
        // Ticket f8d68167: keep the claim OBJECTS too — the executor's
        // strip+mark lane elides exactly these claims' lines when unproven
        // claims are the ONLY findings (both resolution paths populate).
        verdict.unprovenClaims = unprovenNow;
        if (deferExternal && evidenceCalls > 0) verdict.evidenceToolCalls = evidenceCalls;
      }
    }

    // GUARD 2 — all triggers: verify every claimed PR against GitHub, with
    // the per-number claimed kinds so the footer renders PER-KIND verdicts.
    const claimKinds = extractPrClaimKinds(finalText);
    // Verify the RISKIEST numbers first (2026-09-08 audit: first-appearance
    // order let five honest PR mentions pad the cap so a sixth fabricated one
    // was never queried): numbers with NO id-matching ok receipt before
    // receipted ones, merge claims before create/close, then appearance order.
    // Anything past the cap is named in the footer as UNVERIFIED.
    const okReceiptPrs = new Set((opts.receipts ?? []).filter((r) => r.ok && r.ids?.prNumber !== undefined && r.ids?.prNumber !== null).map((r) => String(r.ids!.prNumber)));
    const prOrder = Array.from(claimKinds.keys());
    const prRank = (n: number): number => (okReceiptPrs.has(String(n)) ? 2 : 0) + (claimKinds.get(n)?.has('pr_merged') ? 0 : 1);
    const prSorted = [...prOrder].sort((a, b) => prRank(a) - prRank(b) || prOrder.indexOf(a) - prOrder.indexOf(b));
    const prNums = prSorted.slice(0, MAX_VERIFY_PRS);
    const prDropped = prSorted.slice(MAX_VERIFY_PRS);
    // T7-6: GitHub's verdict per PR number — the deferred pr_* convictions reconcile against it.
    const prStates = new Map<number, PrVerification['state']>();
    if (prNums.length) {
      // Repo-resolution precedence for claimed PR numbers:
      //   1. TEXT qualifiers (ticket 630fadc0): an explicit owner/repo named
      //      adjacent to the number (URL / owner/repo#n / "owner/repo PR #n"),
      //      plus known repo ALIASES ("glm53 PR #16" — rollout watch
      //      2026-09-14) resolved via opts.repoAliases — the claim is judged
      //      against the repo it explicitly named.
      //   2. EVIDENCE bindings (ticket 6e157e86): numbers the text left
      //      UNQUALIFIED but this run's observed tool outputs read from a
      //      specific repo (GitHub PR payloads self-describe via
      //      repos/<o>/<r>/pulls/<n> + <o>/<r>/pull/<n> URLs) verify against
      //      the OBSERVED repo. This is the lane the verbatim 98723a76
      //      incident phrasing needed: "…glm53 main: PR #16 merged" and
      //      "PR #2 merged=True …" carry no adjacent alias, so neither the
      //      alias map nor the hint lane fires — the observed payload URL is
      //      the only repo anchor. The anchor fills only numbers the text
      //      itself did not qualify (text wins on conflict).
      //   3. Unresolved sibling-name HINT (rollout watch 2026-09-14) →
      //      UNVERIFIED, never a session-repo lookup.
      //   4. Neither anchor nor hint → the legacy session-repo lane, so an
      //      unobserved phantom still convicts there.
      const prRepoOverrides = extractPrRepoQualifiers(finalText, opts.repoAliases);
      // The binding haystack also takes the run's TOOL-CALL INPUT texts
      // (agent.ts stamps every dispatched call as {type:'tool_call', name,
      // args}). A lane that read a foreign repo's PR through `gh api` / curl
      // names the repo ONLY in the command it issued — a jq-filtered output
      // carries no URL, so a results-only haystack bound nothing and the
      // number fell through to the SESSION repo, where the same number can be
      // an issue (404 → a real merged PR struck "fabricated").
      // The input lane is GATED (githubReadingOkCallInputs): only GitHub-
      // reading calls (run_command / github_*) whose execution is PROVEN ok
      // (the call's own `[command OK]` result banner, or an ok receipt with a
      // matching inputHash) contribute their args. A repo path planted in a
      // FAILING command binds nothing, so the number keeps the session-repo
      // lane and a phantom still convicts; model-authored args of non-reading
      // tools (delegate briefs, commit messages, PR bodies) never bind. The
      // extractor stays shape-gated (repos/<o>/<r>/pulls/<n>); fdHaystacks
      // itself stays results-only (GUARD 3's future-clock and GUARD 4's
      // line-match exemptions never read command texts).
      const toolCallInputTexts = githubReadingOkCallInputs(opts.parts, opts.receipts);
      for (const [boundNum, boundSlug] of extractPrRepoEvidenceBindings([...fdHaystacks, ...toolCallInputTexts])) {
        if (!prRepoOverrides.has(boundNum)) prRepoOverrides.set(boundNum, boundSlug);
      }
      const vs = await verifyPrClaims({
        prNumbers: prNums,
        claimKinds,
        userId: opts.userId,
        repoUrl: opts.repoUrl,
        githubLabel: opts.githubLabel,
        provider: opts.provider,
        repoOverrides: prRepoOverrides,
        repoHints: extractPrRepoHints(finalText, parseRepoSlug(opts.repoUrl)?.repo ?? null, opts.repoAliases),
      });
      const footer = renderVerificationFooter(vs, opts.now ?? new Date())
        + (prDropped.length ? `\n• ${prDropped.map((n) => `#${n}`).join(', ')} — ⚠︎ NOT verified (per-answer cap of ${MAX_VERIFY_PRS} GitHub lookups reached) — treat as unverified` : '');
      finalText += `\n\n${footer}`;
      notes.push(footer);
      for (const v of vs) prStates.set(v.number, v.state);
      verdict.fabricatedPrs = vs.filter((v) => v.state === 'missing').map((v) => v.number);
      verdict.refutedMergePrs = vs
        .filter((v) => (v.claimKinds ?? []).includes('pr_merged') && (v.state === 'open' || v.state === 'closed'))
        .map((v) => v.number);
    }

    // GUARD 2b — all triggers (best-effort, same discipline as GUARD 2):
    // commit_pushed shas re-queried against the repo's commits API. The sha set
    // is the distinct union of CLAIM shas and — when receipts are provided —
    // receipt-carried shas (git_commit/git_push ids.sha): the claim side gets
    // exonerated/convicted; the receipt side gets its harness record CONFIRMED
    // on origin (a receipt-cited 404 is amended history, never a conviction).
    // 'unavailable' renders NOTHING and touches NO verdict field — the lane is
    // silent on token/network failure.
    {
      const bySha = new Map<string, PushVerification['source']>();
      const lowerHaystacks2b = fdHaystacks.map((h) => h.toLowerCase());
      for (const c of claims) {
        // Ticket 93006fd8: a relay-anchored push claim names ANOTHER lane's
        // repo state (or a cited msg id misread as a sha) — THIS repo's
        // commits API cannot adjudicate it and a 404 there is a FALSE
        // fabrication. The uncited first-person push still faces the re-query.
        // CONTENT-BOUND (P4 v1#24): the skip requires the SHA ITSELF to appear
        // in this run's observed tool output — an anchored msg id no longer
        // pulls an invented sha sharing its line out of the commits-API check.
        const relaySkip = observedRelayIds.some((id) => c.text.toLowerCase().includes(id))
          && relayBindsClaimContent(c, lowerHaystacks2b);
        // Finding A1 review fix: a sha proven by the LANE's ok git_push
        // receipt (read via get_run_receipts this run) names ANOTHER chat's
        // repo state — like a relay, THIS repo's commits API cannot adjudicate
        // it (a supervisor chat has no repo, or a different one).
        if (observedPushShaProves(c)) continue;
        if (c.kind === 'commit_pushed' && c.sha && !bySha.has(c.sha) && !relaySkip) bySha.set(c.sha, 'claim');
        // Finding A1: commit_local shas ALWAYS face the origin re-query (no
        // relay skip — the relayed "banked" is the case) as source 'local':
        // 404 → localOnlyShas (observe-only), present → confirmed.
        if (c.kind === 'commit_local' && c.sha && !bySha.has(c.sha)) bySha.set(c.sha, 'local');
      }
      // Receipt-sourced shas: git_push only (finding A1) — a git_commit
      // receipt is LOCAL and the harness never "confirms it on origin"; under
      // the kill switch git_commit shas ride as 'receipt' exactly as before.
      for (const r of opts.receipts ?? []) {
        const sha = typeof r.ids?.sha === 'string' ? r.ids.sha : null;
        if (sha && r.tool === 'git_push' && !bySha.has(sha)) bySha.set(sha, 'receipt');
      }
      // Present-on-origin shas the deferred commit_local claims reconcile
      // against (empty when the lane was silent / unavailable).
      const presentShas = new Set<string>();
      if (bySha.size) {
        // Finding A1 review fix: verify the RISKIEST shas first — the
        // MAX_VERIFY_SHAS cap sliced in text order, so five "banked" shas
        // ahead of one "pushed <sha>" pushed the fabrication-class claim past
        // the cap and it was never queried (the exact 2026-09-08 PR-lane
        // evasion, on shas). 'claim' (a push claim: 404 = fabricated) →
        // 'receipt' (harness confirmation) → 'local' (observe-only), stable
        // within a rank so text order still breaks ties.
        const sourceRank: Record<PushVerification['source'], number> = { claim: 0, receipt: 1, local: 2 };
        const shaEntries = [...bySha.entries()]
          .map(([sha, source], i) => ({ sha, source, i }))
          .sort((a, b) => sourceRank[a.source] - sourceRank[b.source] || a.i - b.i)
          .map(({ sha, source }) => ({ sha, source }));
        const vs = await verifyPushClaims({
          shas: shaEntries,
          userId: opts.userId,
          repoUrl: opts.repoUrl,
          githubLabel: opts.githubLabel,
          provider: opts.provider,
        });
        const checked = vs.filter((v) => v.state !== 'unavailable');
        if (checked.length) {
          const footer = renderPushVerificationFooter(checked);
          finalText += `\n\n${footer}`;
          notes.push(footer);
          const fabricated = checked.filter((v) => v.state === 'missing' && v.source === 'claim').map((v) => v.sha);
          if (fabricated.length) verdict.fabricatedShas = fabricated;
          const localOnly = checked.filter((v) => v.state === 'missing' && v.source === 'local').map((v) => v.sha);
          if (localOnly.length) verdict.localOnlyShas = localOnly;
          for (const v of checked) if (v.state === 'present') presentShas.add(v.sha.toLowerCase());
        }
      }
      // GUARD 1 (deferred) — the commit_local claims held back above: a sha
      // origin found PRESENT is confirmed (the footer already says so) and is
      // dropped; the rest (404, or the lane silent) convict now, rendered
      // AFTER the origin footer so the final never contradicts itself.
      // T7-6: the deferred pr_merged / pr_closed claims reconcile here too —
      // a PR the API reports in the claimed state is confirmed; everything
      // else convicts in the SAME note as the commit_local survivors.
      const prConfirmed = (c: CompletionClaim): boolean => {
        const st = typeof c.prNumber === 'number' ? prStates.get(c.prNumber) : undefined;
        if (c.kind === 'pr_merged') return st === 'merged';
        if (c.kind === 'pr_closed') return st === 'closed' || st === 'merged';
        return false;
      };
      const externalSurvivors = deferredExternalClaims.filter((c) => !prConfirmed(c));
      if (deferredLocalClaims.length || externalSurvivors.length) {
        const survivors = [
          ...externalSurvivors,
          ...deferredLocalClaims.filter((c) => !c.sha || ![...presentShas].some((s) => exonShaMatches(c.sha!, s))),
        ];
        if (survivors.length) {
          const note = renderEvidenceGuardNote(survivors, { triggerKind: opts.triggerKind, resumed: opts.resumed ?? false, ...(deferExternal ? { evidenceCalls } : {}) });
          finalText += `\n\n${note}`;
          notes.push(note);
          // Appearance order across the GUARD-1 and deferred pr_* convictions
          // (exactly what GUARD 1 alone produced), commit_local last as before.
          const at = (c: CompletionClaim): number => {
            const i = claims.findIndex((x) => x === c || (x.kind === c.kind && x.text === c.text && x.prNumber === c.prNumber && x.sha === c.sha));
            return i < 0 ? Number.MAX_SAFE_INTEGER : i;
          };
          const priorClaims = verdict.unprovenClaims ?? [];
          const mergedClaims = [...priorClaims, ...externalSurvivors].sort((a, b) => at(a) - at(b));
          const localSurvivors = survivors.filter((c) => c.kind === 'commit_local');
          const kinds = Array.from(new Set(mergedClaims.map((c) => c.kind)));
          if (localSurvivors.length && !kinds.includes('commit_local')) kinds.push('commit_local');
          verdict.unprovenKinds = kinds;
          verdict.unprovenClaims = [...mergedClaims, ...localSurvivors];
          if (deferExternal && evidenceCalls > 0) verdict.evidenceToolCalls = evidenceCalls;
        }
      }
    }  } catch (err: any) {
    logger.error(`evidence-guard: applyCompletionClaimGuard failed mid-evaluation — verdict is PARTIAL (non-fatal): ${err?.message}`);
    verdict.guardError = String(err?.message || err || 'unknown error').slice(0, 300);
  }
  return { finalText, notes, verdict };
}
