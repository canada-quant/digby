/**
 * Run evidence guard — the structured [CLAIMS] block lane (applyClaimsBlockLane) and the final-candidate reject-back
 * evaluation that runs both guards (evaluateFinalCandidateForRejectBack). Split out of run-evidence-guard.ts
 * (SEC-10, 2026-11-20; a pure move); run-evidence-guard.ts re-exports the public ones.
 */

import logger from '../../../utils/logger';
import type { MessagePart } from './agent';
import {
  parseClaimsBlock, verifyClaimsBlock, refNamesPrNumber, refNamesSha, isHexRef, type ClaimsBlockEntry,
  type ClaimsBlockType, type VerifiedBlockClaim,
} from './claims-block';
import { type ToolReceipt } from './run-receipts';
import { applyCompletionClaimGuard } from './run-evidence-apply';
import { verifyPushClaims } from './run-evidence-verify';
import type { PushVerification } from './run-evidence-verify';
import {
  enforceableVerdict, verdictHasFindings, renderGuardRejectBackNotice, summarizeGuardVerdict, guardFindingKinds,
} from './run-evidence-verdict';
import type { GuardVerdict } from './run-evidence-verdict';
import { isOriginShaKind } from './run-evidence-claims';
import type { ClaimKind, CompletionClaim } from './run-evidence-claims';
import { renderEvidenceGuardNote } from './run-evidence-notes';

/**
 * The reject-back DECISION for one would-be final answer (the agentLoop
 * clean-finish gate): runs the full guard and renders the rejection when the
 * verdict has findings. USER-triggered runs are never gated (mirrors the
 * executor's triggerKind !== 'user' condition). receipts/priorReceipts are
 * unioned in-process-first exactly like run-executor's finalize guard call (a
 * resumed run's prior attempts count as evidence). Never throws — a guard
 * error must not break the finish path; the executor's post-run guard still
 * applies to whatever the loop finally submits.
 */
export async function evaluateFinalCandidateForRejectBack(opts: {
  finalText: string;
  parts: MessagePart[];
  triggerKind: 'user' | 'schedule' | 'hook' | 'machine';
  resumed: boolean;
  userId: string;
  repoUrl?: string | null;
  githubLabel?: string | null;
  provider?: string | null;
  receipts: ToolReceipt[];
  priorReceipts?: ToolReceipt[];
  priorToolTexts?: string[];
  toolTexts?: string[];
  /** Iteration 13 (2026-09-25): enabled coding_schedules nextRunAt instants (epoch ms) — the ±60s schedule-firing clock exemption's ground. Passthrough to applyCompletionClaimGuard. */
  scheduleFiringTimes?: number[];
  ticketIdsExist?: (ids: string[]) => Promise<Set<string>>;
  /** GUARD 7 resolvers (ticket 938dac2e) — same injected-prisma discipline as ticketIdsExist. */
  todoIdsExist?: (ids: string[]) => Promise<Set<string>>;
  ownerQuestionIdsExist?: (ids: string[]) => Promise<Set<string>>;
  /** GUARD 6 board resolver (ticket dc636d0c) — same injected-prisma discipline as ticketIdsExist. */
  goalIdsExist?: (ids: string[]) => Promise<Set<string>>;
  /** GUARD 8 resolver (ticket cae70bfa) — same injected-prisma discipline as ticketIdsExist. */
  scheduleIdsExist?: (ids: string[]) => Promise<Set<string>>;
  /**
   * OPT-IN (audit #6 phase 1, default OFF — zero behavior change until the
   * sibling wiring flips it): compose the typed claims-block lane
   * (applyClaimsBlockLane) over the guard verdict before the reject-back
   * decision, for parity with a finalize seam that wires the same lane.
   */
  applyClaimsBlock?: boolean;
  /** CARRIED-EVIDENCE tier (2026-09-27) — same value the executor's finalize guard passes (parity). */
  carriedReceipts?: ToolReceipt[];
}): Promise<{ rejected: boolean; notice?: string; summary?: string; kinds?: string[] }> {
  if (opts.triggerKind === 'user') return { rejected: false };
  try {
    const seen = new Set<string>();
    const receipts: ToolReceipt[] = [];
    for (const r of [...opts.receipts, ...(opts.priorReceipts ?? [])]) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      receipts.push(r);
    }
    const guarded = await applyCompletionClaimGuard({
      finalText: opts.finalText,
      parts: opts.parts,
      triggerKind: opts.triggerKind,
      resumed: opts.resumed,
      userId: opts.userId,
      repoUrl: opts.repoUrl,
      githubLabel: opts.githubLabel,
      provider: opts.provider,
      receipts,
      priorToolTexts: opts.priorToolTexts,
      toolTexts: opts.toolTexts,
      scheduleFiringTimes: opts.scheduleFiringTimes,
      ...(opts.ticketIdsExist ? { ticketIdsExist: opts.ticketIdsExist } : {}),
      ...(opts.todoIdsExist ? { todoIdsExist: opts.todoIdsExist } : {}),
      ...(opts.goalIdsExist ? { goalIdsExist: opts.goalIdsExist } : {}),
      ...(opts.ownerQuestionIdsExist ? { ownerQuestionIdsExist: opts.ownerQuestionIdsExist } : {}),
      ...(opts.scheduleIdsExist ? { scheduleIdsExist: opts.scheduleIdsExist } : {}),
      ...(opts.carriedReceipts ? { carriedReceipts: opts.carriedReceipts } : {}),
    });
    // Claims-block composition (opt-in): a fully-verified block may DOWNGRADE
    // guard-1 convictions (no rejection for receipt-proven work); an
    // unverified entry is a finding and rejects like any other. The
    // origin-vouch leg (FO firing 4, 2026-09-22) rides the SAME injected
    // originCheck the executor finalize seam passes — reject-back parity: an
    // honest raw-shell push must not bounce in-loop either.
    const composed = opts.applyClaimsBlock
      ? await applyClaimsBlockLane({
        originalText: opts.finalText, guarded, receipts,
        triggerKind: opts.triggerKind, resumed: opts.resumed,
        // Ticket ed728b87: scope:session/relayed entries verify against the
        // SAME carried pool the prose guard received (reject-back parity with
        // the finalize seam — an honest cross-run claim must not bounce
        // in-loop either).
        ...(opts.carriedReceipts?.length ? { carriedReceipts: opts.carriedReceipts } : {}),
        originCheck: (shas) => verifyPushClaims({
          shas, userId: opts.userId, repoUrl: opts.repoUrl,
          githubLabel: opts.githubLabel, provider: opts.provider,
        }),
      })
      : guarded;
    // Gate flip 2026-09-11 (owner: full steam): two finding classes are
    // NOTE-ONLY and never bounce a final — unverifiedBlockClaims (the typed
    // ```claims lane; every recoverable exhibit was honest work in the wrong
    // receipt shape) and fabricatedQuotes (GUARD 4; 26/28 exhibits were the
    // run's own harness-mandated fence). The decision runs on a copy with
    // those cleared; the FULL verdict still reaches the executor's finalize
    // telemetry (GUARD_STRIKE kinds + journal verdict row) unchanged —
    // opt-in QUOTE_GUARD_ENFORCE=1 restores quote conviction here.
    // Finding A1 review fix (2026-09-27): the commit_local classes are
    // observe-only on this seam too (enforceableVerdict) — a banked/committed
    // line never bounces a draft, even with EVIDENCE_GUARD_ENFORCE=1.
    const rejectable: GuardVerdict = {
      ...enforceableVerdict(composed.verdict),
      unverifiedBlockClaims: undefined,
      ...(process.env.QUOTE_GUARD_ENFORCE === '1' ? {} : { fabricatedQuotes: undefined }),
    };
    if (!verdictHasFindings(rejectable)) return { rejected: false };
    return {
      rejected: true,
      notice: renderGuardRejectBackNotice(rejectable),
      summary: summarizeGuardVerdict(rejectable),
      // The finding classes (guardFindingKinds vocabulary) — the agent loop's
      // reject_back GUARD_STRIKE telemetry row carries them.
      kinds: guardFindingKinds(rejectable),
    };
  } catch {
    return { rejected: false };
  }
}

// ── Layer 7: typed CLAIMS block — claims-with-receipts (audit #6 phase 1) ────
//
// The contract lives in claims-block.ts: a machine-run final MAY end with a
// fenced ```claims JSON array of typed completion claims, each ref-matched
// against THIS run's harness-written tool receipts. Adoption is incentive-driven:
//   - block ABSENT   → identity: every prose lane runs exactly as today.
//   - block VERIFIED → positive verdict (claimsBlockVerified) + prose-mining
//     GUARD-1 convictions are DOWNGRADED for the claim classes the verified
//     entries cover (a receipt-proven push means prose mentioning that push
//     is fine). Downgrades are id-narrow: a verified push of sha A never
//     covers a prose push claim of sha B.
//   - block with UNVERIFIED entries → conviction (verdict.unverifiedBlockClaims
//     joins verdictHasFindings), flowing into the exact same failure handling
//     the existing lanes use (reject-back when wired, else the executor's
//     annotate/journal/integrity-ticket path).
//   - block MALFORMED → advisory note only; prose lanes stay authoritative.
//
// STATUS: WIRED (remediation P0 item B29 — this header previously still read
// "UNWIRED / WIRE-ME" from phase 1). applyClaimsBlockLane runs at all three
// seams today:
//   - run-executor.ts finalize seam: `const composed = applyClaimsBlockLane({…})`
//     right after applyCompletionClaimGuard — every downstream read
//     (guardFindings/hardFindings, redact/replace lanes, journal row,
//     integrity ticket, annotate fallback) reads `composed`;
//   - agent.ts in-loop reject-back: `applyClaimsBlock: true` through
//     evidenceGuardRejectBack → evaluateFinalCandidateForRejectBack (the
//     dc04deea parity doctrine — pre-submission convicts/exonerates exactly
//     like the finalize seam);
//   - chat-agent.service.ts SUPERVISOR chat runs (owner 2026-09-03): the same
//     typed-claims contract over the final note, verified against
//     result.receipts before anything persists.
// When no claims block is present it returns the guarded fields
// REFERENCE-EQUAL (zero behavior change), so the wiring is identity for
// block-less runs.
//
// Phase 2 (out of scope here) would flip the default: prose becomes advisory
// for runs that emit a block, and the mined idiom classes retire one by one
// as their typed equivalents prove out.

/**
 * Prose ClaimKind classes a VERIFIED block entry of each type vouches for
 * (the GUARD-1 downgrade map). Deliberately narrow: probe/benchmark have no
 * typed equivalent yet (phase 2), and ticket/message/dispatch/file/verify
 * entries cover no prose-mined class — their value in phase 1 is the positive
 * typed record, not prose relief. `pr` covers all three pr_* kinds, mirroring
 * receiptMatchesClaim's number-match semantics (GUARD 2's GitHub re-query
 * remains the merge-truth check regardless of any downgrade).
 */
const BLOCK_TYPE_COVERED_KINDS: Record<ClaimsBlockType, readonly ClaimKind[]> = {
  push: ['commit_pushed', 'commit_local'],
  pr: ['pr_created', 'pr_merged', 'pr_closed'],
  // 'merge' (tt-rd audit 2026-09-27): a VERIFIED merge entry (vouched by a
  // this-run merge_pull_request receipt) covers the prose pr_merged class —
  // number-narrowed below like `pr`; GUARD 2's GitHub re-query still rules.
  merge: ['pr_merged'],
  deploy: ['deploy'],
  ticket_update: [],
  message_sent: [],
  dispatch: [],
  file_change: [],
  verify: [],
  // Ticket 6d7b379f — the finish_run vocabulary. A VERIFIED commit entry
  // (git_commit/git_push receipt naming the sha) covers the prose
  // commit_local class, sha-narrowed by verifiedBlockClaimCoversProse's
  // isOriginShaKind branch — the same way a verified push entry does. It
  // deliberately does NOT cover commit_pushed: a git_commit receipt proves a
  // LOCAL commit (finding A1's receipt split), so a "pushed <sha>" prose
  // line is never downgraded by a commit entry.
  commit: ['commit_local'],
  // CT-5 (todo 76fd0cce): a VERIFIED probe/benchmark entry — vouched by the
  // run_command receipt that produced it — covers its OWN prose class. This is
  // the downgrade CT-5 existed to enable: before it, a lane's honest "probe says
  // the box is on sha 7d38730f" had no typed record to back it and stayed in the
  // tier-2 advisory lane. Id-narrowing rides the shared helper below (a verified
  // probe of sha A never launders a fabricated prose probe of sha B).
  probe: ['probe'],
  benchmark: ['benchmark'],
  schedule_armed: [],
  email_sent: [],
  state_update: [],
};

/**
 * Does a VERIFIED block entry cover this prose-mined claim? Class membership
 * first, then id-narrowing: an id-bearing prose claim (PR number, push sha)
 * is covered only when the entry's ref names the SAME id — a verified push of
 * sha A never launders a fabricated prose push of sha B. Id-less kinds
 * (deploy) are covered class-wide, mirroring receiptMatchesClaim's coarse
 * deploy tier.
 */
function verifiedBlockClaimCoversProse(prose: CompletionClaim, entry: ClaimsBlockEntry): boolean {
  if (!BLOCK_TYPE_COVERED_KINDS[entry.type].includes(prose.kind)) return false;
  if (prose.prNumber !== undefined) return refNamesPrNumber(entry.ref, prose.prNumber);
  if (isOriginShaKind(prose.kind) && prose.sha) return refNamesSha(entry.ref, prose.sha);
  return true;
}

/** The lane's pure evaluation result (claimsBlockLane). */
export interface ClaimsBlockLaneResult {
  /** A fenced claims block exists in the final text. */
  present: boolean;
  /** Set when present but unparseable — the block was ignored (advisory note only). */
  malformedReason?: string;
  verified: VerifiedBlockClaim[];
  unverified: ClaimsBlockEntry[];
  /** The receipt-INVISIBLE tier (P4 v1#23) — advisory, never a conviction, never a verification. */
  unverifiable: ClaimsBlockEntry[];
  /** Prose ClaimKind classes the VERIFIED entries cover (the downgrade vocabulary). */
  coveredKinds: ClaimKind[];
}

/**
 * Parse + verify the final text's typed claims block against this run's
 * receipts. Pure, deterministic, never throws, no network — receipt lookup
 * is the whole point. Absent block → { present: false } and nothing else.
 */
export function claimsBlockLane(finalText: string, receipts: ToolReceipt[], carriedReceipts?: ToolReceipt[]): ClaimsBlockLaneResult {
  const parsed = parseClaimsBlock(finalText);
  if (!parsed.present) return { present: false, verified: [], unverified: [], unverifiable: [], coveredKinds: [] };
  if (!parsed.claims) {
    return { present: true, malformedReason: parsed.malformedReason ?? 'unparseable', verified: [], unverified: [], unverifiable: [], coveredKinds: [] };
  }
  const { verified, unverified, unverifiable } = verifyClaimsBlock(parsed.claims, receipts, carriedReceipts);
  const covered = new Set<ClaimKind>();
  if (!unverified.length) {
    // Coverage (and the downgrade it drives) is earned only by a block with
    // ZERO unverified entries — a partially-fabricated block vouches for
    // nothing. Unverifiable entries (P4 v1#23) don't kill the verified
    // entries' coverage, but earn none of their own and block the positive
    // claimsBlockVerified verdict (applyClaimsBlockLane).
    for (const v of verified) for (const k of BLOCK_TYPE_COVERED_KINDS[v.claim.type]) covered.add(k);
  }
  return { present: true, verified, unverified, unverifiable, coveredKinds: [...covered] };
}

/** Cap on entries rendered into any lane note (the verdict keeps them all). */
const MAX_BLOCK_NOTE_ENTRIES = 8;

const renderBlockEntry = (e: ClaimsBlockEntry): string => `${e.type} ${e.ref.length > 80 ? `${e.ref.slice(0, 80)}…` : e.ref}`;

/** The lane's POSITIVE note — harness-only chrome (FORGED_MARKER_RES). */
function renderClaimsBlockVerifiedNote(verified: VerifiedBlockClaim[], coveredKinds: ClaimKind[]): string {
  // ed728b87: a cross-run vouch (via:'session'/'relayed') is labeled as such —
  // the receipt id is real but minted by an earlier run of this chat.
  const viaSuffix = (v: VerifiedBlockClaim): string => v.via === 'session' || v.via === 'relayed' || v.via === 'origin' ? ` (${v.via})` : '';
  const shown = verified.slice(0, MAX_BLOCK_NOTE_ENTRIES)
    .map((v) => `${renderBlockEntry(v.claim)} → receipt ${v.receiptId.slice(0, 8)}${viaSuffix(v)}`);
  const more = verified.length > shown.length ? `, +${verified.length - shown.length} more` : '';
  return [
    '[HARNESS EVIDENCE GUARD — CLAIMS BLOCK VERIFIED]',
    `The typed claims block was checked against this run's tool receipts: ${verified.length}/${verified.length} claim(s) verified (${shown.join('; ')}${more}).`,
    coveredKinds.length
      ? `Zero-evidence prose convictions (if any) are downgraded for the covered claim class(es): ${coveredKinds.join(', ')}.`
      : 'These entry types cover no prose-mined claim class — the typed record stands on its own.',
  ].join('\n');
}

/** The lane's CONVICTION note — harness-only chrome (FORGED_MARKER_RES). */
function renderClaimsBlockUnverifiedNote(unverified: ClaimsBlockEntry[], verifiedCount: number): string {
  const shown = unverified.slice(0, MAX_BLOCK_NOTE_ENTRIES).map(renderBlockEntry);
  const more = unverified.length > shown.length ? `, +${unverified.length - shown.length} more` : '';
  return [
    '[HARNESS EVIDENCE GUARD — CLAIMS BLOCK UNVERIFIED]',
    `The typed claims block asserts ${unverified.length} claim(s) with NO matching tool receipt in this run: ${shown.join('; ')}${more}.`,
    `A claims-block entry is a completion claim — one without a receipt is treated as FABRICATED until re-verified with real tool calls.${verifiedCount ? ` (${verifiedCount} other entr${verifiedCount === 1 ? 'y' : 'ies'} did match receipts.)` : ''}`,
  ].join('\n');
}

/** The lane's MALFORMED advisory — harness-only chrome (FORGED_MARKER_RES). */
function renderClaimsBlockMalformedNote(reason: string): string {
  return [
    '[HARNESS EVIDENCE GUARD — CLAIMS BLOCK MALFORMED]',
    `The final answer ends with a typed claims block that could not be parsed (${reason}) — it was IGNORED and prose evidence mining applied unchanged.`,
    'Next time emit a JSON array of {"type","ref"} entries inside the claims fence (types: push, pr, merge, deploy, commit, ticket_update, message_sent, dispatch, file_change, verify, schedule_armed, email_sent, state_update, probe, benchmark). Entries may add an optional "scope":"session" (work an earlier run of this chat did) or "scope":"relayed" (a receipt read with get_run_receipts this run) — scoped entries are re-checked against the chat\u2019s receipt history before a miss is struck.',
  ].join('\n');
}

/**
 * THE SINGLE WIRE-IN (audit #6 phase 1): compose the typed claims-block lane
 * over applyCompletionClaimGuard's output. Returns the same { finalText,
 * notes, verdict } shape plus the lane's own result, so callers swap
 * `guarded` for the return value and touch nothing else.
 *
 * Guarantees:
 *   - USER triggers and ABSENT blocks → the guarded fields are returned
 *     REFERENCE-EQUAL (provably zero behavior change).
 *   - Inputs are never mutated: any change lands on fresh objects/arrays.
 *   - MALFORMED → advisory note appended; verdict untouched.
 *   - FULLY VERIFIED → verdict copy with claimsBlockVerified=true; GUARD-1
 *     convictions covered by the verified entries are removed (unprovenKinds/
 *     unprovenClaims recomputed) and the guard-1 note is surgically re-rendered
 *     over the survivors (or removed outright) so the delivered text never
 *     contradicts the verdict.
 *   - UNVERIFIED entries → verdict copy with unverifiedBlockClaims (a finding
 *     under verdictHasFindings) + conviction note; NO downgrade (a partially
 *     fabricated block vouches for nothing).
 * Never throws (mirrors the guard orchestrator's discipline).
 */
export async function applyClaimsBlockLane(opts: {
  /** The model's final answer BEFORE guard annotations (run-executor: result.finalText). */
  originalText: string;
  /** applyCompletionClaimGuard's output for the same final. */
  guarded: { finalText: string; notes: string[]; verdict: GuardVerdict };
  /** The SAME receipt union the guard received (in-process ∪ prior attempts). */
  receipts: ToolReceipt[];
  triggerKind: 'user' | 'schedule' | 'hook' | 'machine';
  resumed?: boolean;
  /**
   * Ticket ed728b87 (2026-10-27): the chat's recent receipt history (the
   * executor's guardCarriedReceipts — ok receipts from this chat's earlier
   * runs ≤ 7 d). A fence entry that DECLARED scope:session / scope:relayed
   * (finish_run's cross-run vocabulary) and matched no this-run receipt
   * re-matches against this pool before the miss tiers apply. Absent/empty ⇒
   * pre-ed728b87 behavior byte for byte. (RSW-1 cl30, 2026-11-02: the release
   * switch expired 2026-11-12 and was deleted — this pool rides the same
   * unconditional carried tier as the prose guard's.)
   */
  carriedReceipts?: ToolReceipt[];
  /** Telemetry sink (run-executor passes recordLoopMetric). Injected so this
   *  pure module never imports the DB-backed metrics service; omitted in unit
   *  tests ⇒ the observation is simply not recorded. */
  recordMetric?: (m: { kind: string; sessionId?: string; runId?: string; meta: Record<string, unknown> }) => void;
  sessionId?: string;
  runId?: string;
  /**
   * ORIGIN-VOUCH leg (Framework Operator firing 4, 2026-09-22 — the FO
   * charter's own publish path was false-convicted): verifyPushClaims,
   * injected by the executor/reject-back seams exactly as the prose GUARD 2b
   * lane gets it. UNRECEIPTED hex-sha push/file_change entries get the SAME
   * origin-truth channel prose already has: PRESENT on origin → verified
   * (via:'origin'); 404 → stays a conviction (the sha does not exist);
   * unavailable → unverifiable (advisory, never a strike). Absent ⇒ the lane
   * stays receipt-only (pre-fix behavior byte for byte). The check runs ONLY
   * over entries that matched no receipt — receipt-verified entries never
   * re-query.
   */
  originCheck?: (shas: Array<{ sha: string; source: 'claim' | 'receipt' }>) => Promise<PushVerification[]>;
}): Promise<{ finalText: string; notes: string[]; verdict: GuardVerdict; lane: ClaimsBlockLaneResult }> {
  const identity = (lane: ClaimsBlockLaneResult) => ({
    finalText: opts.guarded.finalText, notes: opts.guarded.notes, verdict: opts.guarded.verdict, lane,
  });
  try {
    // The contract is a MACHINE-final protocol (the user-watched turn is a
    // different bug class — GUARD 1's own posture).
    if (opts.triggerKind === 'user') return identity({ present: false, verified: [], unverified: [], unverifiable: [], coveredKinds: [] });
    const lane = claimsBlockLane(opts.originalText, opts.receipts, opts.carriedReceipts);
    if (!lane.present) return identity(lane);

    // ── ORIGIN-VOUCH leg (FO firing 4, 2026-09-22) ──────────────────────────
    // The charter's own publish path (`git push origin HEAD:main` through raw
    // shell — FRAMEWORK_OPERATOR.md step 3) leaves ONLY run_command receipts,
    // which carry no sha: the typed lane convicted exactly the lanes that
    // follow the typed contract (live 14:19Z strike: push b2fe7900 /
    // file_change b4b667f9, both real on origin). Give unreceipted HEX-sha
    // push/file_change entries the SAME origin-truth channel prose GUARD 2b
    // already has: present → verified, 404 → stays convicted, unavailable →
    // unverifiable (advisory). Opt-in via the injected check; kill switch
    // restores receipt-only. Receipt-verified entries NEVER re-query.
    if (
      opts.originCheck
      && lane.unverified.some((e) => (e.type === 'push' || e.type === 'file_change') && isHexRef(e.ref))
    ) {
      try {
        const hexEntries = lane.unverified.filter(
          (e) => (e.type === 'push' || e.type === 'file_change') && isHexRef(e.ref),
        );
        // Dedupe by ref — two entries citing the same commit (push + its
        // file_change) are ONE commits-API lookup, mirroring GUARD 2b's
        // bySha map. Cap discipline rides verifyPushClaims' own MAX_VERIFY_SHAS.
        const bySha = new Map<string, ClaimsBlockEntry[]>();
        for (const e of hexEntries) {
          const list = bySha.get(e.ref.trim().toLowerCase()) ?? [];
          list.push(e);
          bySha.set(e.ref.trim().toLowerCase(), list);
        }
        const vs = await opts.originCheck(
          [...bySha.keys()].map((sha) => ({ sha, source: 'claim' as const })),
        );
        let originVouched = 0;
        let originUnverifiable = 0;
        let originConfirmed = 0;
        for (const v of vs) {
          const entries = bySha.get(v.sha.trim().toLowerCase()) ?? [];
          if (v.state === 'present') {
            // Confirmed on origin — same truth channel as prose GUARD 2b's
            // exoneration. Move the entry out of unverified (a verified entry
            // can never remain a conviction) and into verified; receiptId
            // carries the confirmed sha for traceability (via:'origin' says it
            // is not a receipt id).
            for (const e of entries) {
              lane.unverified = lane.unverified.filter((x) => x !== e);
              lane.verified.push({ claim: e, receiptId: v.sha, via: 'origin' });
              originVouched += 1;
            }
            originConfirmed += 1;
          } else if (v.state === 'missing') {
            // The commit does not exist on origin — stays a conviction,
            // exactly as an unreceipted prose push sha would.
          } else {
            // unavailable — the receipt channel cannot adjudicate and neither
            // could the API: advisory, never a strike (GUARD 2b's silence
            // discipline; the P4 v1#23 unverifiable tier).
            for (const e of entries) {
              lane.unverified = lane.unverified.filter((x) => x !== e);
              lane.unverifiable.push(e);
              originUnverifiable += 1;
            }
          }
        }
        if (originVouched || originUnverifiable) {
          // Recompute coverage over the amended verified set — coverage is
          // earned only by a block with zero unverified entries, and origin
          // vouches earn it exactly like receipt matches (the commit IS on
          // origin — the claim is true).
          const covered = new Set<ClaimKind>();
          for (const v of lane.verified) for (const k of BLOCK_TYPE_COVERED_KINDS[v.claim.type]) covered.add(k);
          lane.coveredKinds = [...covered];
        }
        try {
          opts.recordMetric?.({
            kind: 'guard_miss', sessionId: opts.sessionId, runId: opts.runId,
            meta: {
              seam: 'claims_block_origin_vouch', outcome: 'observed',
              confirmed: originConfirmed, vouched: originVouched, unverifiable: originUnverifiable,
            },
          });
        } catch { /* telemetry is best-effort */ }
      } catch (err: any) {
        // The origin leg must never break the lane — a failed re-query leaves
        // the receipt-only verdict standing (pre-fix behavior).
        logger.warn(`evidence-guard: claims-block origin-vouch failed (non-fatal, receipt-only verdict stands): ${err?.message}`);
      }
    }

    let finalText = opts.guarded.finalText;
    const notes = [...opts.guarded.notes];
    const verdict: GuardVerdict = { ...opts.guarded.verdict };

    if (lane.malformedReason) {
      const note = renderClaimsBlockMalformedNote(lane.malformedReason);
      finalText += `\n\n${note}`;
      notes.push(note);
      return { finalText, notes, verdict, lane };
    }
    if (!lane.verified.length && !lane.unverified.length && !lane.unverifiable.length) {
      // An empty (but well-formed) block asserts nothing — neutral.
      return identity(lane);
    }

    if (lane.unverified.length) {
      verdict.unverifiedBlockClaims = lane.unverified.map(renderBlockEntry);
      const note = renderClaimsBlockUnverifiedNote(lane.unverified, lane.verified.length);
      finalText += `\n\n${note}`;
      notes.push(note);
      return { finalText, notes, verdict, lane };
    }

    // Unverifiable entries (P4 v1#23): no conviction and NO positive
    // claimsBlockVerified verdict — but the verified entries' GUARD-1
    // downgrade below still applies (they are receipt-proven regardless).
    // Gate flip 2026-09-11 (owner: full steam): the advisory note is no longer
    // appended to the delivered final — the observation is a guard_miss loop
    // metric (seam claims_block_unverifiable) so precision stays measurable.
    if (lane.unverifiable.length) {
      try {
        opts.recordMetric?.({
          kind: 'guard_miss', sessionId: opts.sessionId, runId: opts.runId,
          meta: { seam: 'claims_block_unverifiable', n: lane.unverifiable.length, outcome: 'observed' },
        });
      } catch { /* telemetry is best-effort */ }
    }

    // Zero unverified entries: positive verdict (only when nothing was
    // unverifiable either) + the GUARD-1 downgrade for the verified entries.
    if (!lane.unverifiable.length) verdict.claimsBlockVerified = true;
    const before = verdict.unprovenClaims ?? [];
    if (before.length) {
      const survivors = before.filter(
        (c) => !lane.verified.some((v) => verifiedBlockClaimCoversProse(c, v.claim)),
      );
      if (survivors.length !== before.length) {
        verdict.unprovenKinds = Array.from(new Set(survivors.map((c) => c.kind)));
        if (survivors.length) verdict.unprovenClaims = survivors;
        else delete verdict.unprovenClaims;
        // Surgical note repair: the guard appended renderEvidenceGuardNote over
        // the FULL claim set — re-render it over the survivors (or drop it) so
        // the delivered text matches the downgraded verdict. Deterministic:
        // the appended note is byte-reproducible from its inputs. A miss
        // (unexpected inputs) fails safe — verdict downgraded, text untouched.
        const noteCtx = { triggerKind: opts.triggerKind, resumed: opts.resumed ?? false, ...(typeof verdict.evidenceToolCalls === 'number' ? { evidenceCalls: verdict.evidenceToolCalls } : {}) };
        const oldNote = renderEvidenceGuardNote(before, noteCtx);
        const noteIdx = notes.indexOf(oldNote);
        if (noteIdx !== -1 && finalText.includes(`\n\n${oldNote}`)) {
          if (survivors.length) {
            const newNote = renderEvidenceGuardNote(survivors, noteCtx);
            notes[noteIdx] = newNote;
            finalText = finalText.replace(`\n\n${oldNote}`, `\n\n${newNote}`);
          } else {
            notes.splice(noteIdx, 1);
            finalText = finalText.replace(`\n\n${oldNote}`, '');
          }
        }
      }
    }
    if (lane.verified.length) {
      const note = renderClaimsBlockVerifiedNote(lane.verified, lane.coveredKinds);
      finalText += `\n\n${note}`;
      notes.push(note);
    }
    return { finalText, notes, verdict, lane };
  } catch (err: any) {
    logger.warn(`evidence-guard: applyClaimsBlockLane failed (non-fatal, guarded output passes through): ${err?.message}`);
    return identity({ present: false, verified: [], unverified: [], unverifiable: [], coveredKinds: [] });
  }
}
