/**
 * quick-lane-escalation.ts — Objective Mid-Turn Quick→Lead Escalation Seam.
 *
 * Pure leaf deciding whether a finished Quick-lane turn should seamlessly hand
 * off to the primary Lead orchestrator via the existing retry path instead of
 * delivering a dead-end shrug.
 *
 * Structural triggers (zero topic/chat-specific phrase hacks):
 *   1. Safety wall: NEVER escalate if a replay-unsafe / side-effect tool fired.
 *   2. `explicit_escalate`: the model or harness explicitly requested escalation.
 *   3. `web_cap_exhausted`: Quick's 1-search / 1-fetch cap refused a tool call
 *      (meaning the model itself judged it needed more web evidence).
 *   4. `unproductive_retrieval_shrug`: web retrieval returned empty/blocked/thin
 *      evidence (or Quick explicitly punted to a manual search / "Dig deeper")
 *      paired with an inability-to-answer closure in `finalText`.
 */

import type { MessagePart } from '../coding/agent';
import {
  isStaticScrapeBrowserFallbackCandidate,
  isUnproductiveWebResult,
  webToolClassOf,
} from '../coding/web-tool-cap';

export type QuickEscalationReason =
  | 'web_cap_exhausted'
  | 'explicit_escalate'
  | 'unproductive_retrieval_shrug';

export interface QuickEscalationInput {
  finalText: string;
  parts: readonly MessagePart[];
  webCapRefused: number;
  explicitEscalationRequested?: boolean;
  replayUnsafeToolFired: boolean;
}

export interface QuickEscalationVerdict {
  escalate: boolean;
  reason?: QuickEscalationReason;
}

const REPLAY_UNSAFE_EXACT = new Set([
  'open_pull_request',
  'start_coding_session',
  'remember_fact',
  'forget_fact',
  'run_command',
  'run_python',
  'ask_user',
  'fill_pdf_form',
  'generate_image',
  'generate_video',
  'image_generate',
  'video_generate',
  'browser_task',
]);

const READ_ONLY_TOOL_RE = new RegExp(
  [
    '^(?:get_|read_|list_|fetch_|search_|find_|query_|inspect_|describe_|check_|lookup_|recall_|view_|browse_|scrape_)',
    '_(?:get|read|list|fetch|search|find|query|inspect|describe|check|lookup|recall|view)(?:_|$)',
    '_(?:metrics|history|details|status|outline|count|info|summary)$',
  ].join('|'),
  'i',
);

const REPLAY_UNSAFE_TOOL_RE = new RegExp(
  [
    '^(?:send_|notify_|deliver_|create_|update_|patch_|delete_|remove_|write_|edit_|apply_|append_|post_|reply_|schedule_|cancel_|archive_|close_|merge_|dispatch_|submit_|mutate_|upload_|draft_|dm_)',
    '_(?:send|notify|deliver|reply|post|create|update|patch|delete|remove|write|edit|apply|append|draft|schedule|cancel|archive|close|merge|submit|mutate|upload|dm)(?:_|$)',
  ].join('|'),
  'i',
);

const READ_ONLY_ALLOW_SET = new Set([
  'search_engine',
  'web_pipe',
  'youtube_pipe',
  'scrape_as_markdown',
  'scrape_as_html',
  'scrape_batch',
  'fetch_url',
  'web_fetch',
  'web_search',
  'search_web',
  'search_memory',
  'list_memory',
  'recall_past_chats',
  'query_knowledge_graph',
  'get_document_outline',
  'list_learnings',
  'list_knowledge_documents',
  'read_document',
  'list_chat_uploads',
  'read_chat_upload',
  'get_chat_messages',
  'list_notes',
  'read_note',
  'get_canvas',
  'list_canvases',
]);

/** Pure helper for callers computing `replayUnsafeToolFired` from `AgentRunResult.parts`. */
export function hasReplayUnsafeToolCall(parts: readonly MessagePart[] | null | undefined): boolean {
  if (!Array.isArray(parts) || parts.length === 0) return false;
  for (const part of parts) {
    if (!part || part.type !== 'tool_call') continue;
    const name = String(part.name ?? '').trim();
    if (!name || READ_ONLY_ALLOW_SET.has(name)) continue;
    if (REPLAY_UNSAFE_EXACT.has(name)) return true;
    if (webToolClassOf(name) !== null) continue;
    if (READ_ONLY_TOOL_RE.test(name)) continue;
    if (REPLAY_UNSAFE_TOOL_RE.test(name)) return true;
  }
  return false;
}

const INABILITY_CLOSURE_RES: readonly RegExp[] = [
  /\b(?:i\s+)?(?:could(?:n't| not)|can(?:'t|not)|was(?:n't| not)\s+able\s+to|am\s+unable\s+to|unable\s+to)\s+(?:pin\s+down|find|locate|verify|confirm|retrieve|access|get|pull|determine|check)\b/i,
  /\b(?:i\s+)?(?:don't|do\s+not)\s+have\s+(?:a\s+|any\s+)?(?:verified|confirmed|current|live|exact|public)\s+(?:name|quote|price|rate|schedule|answer|details?|results?|source|link|info(?:rmation)?)\b/i,
  /\b(?:failed\s+before\s+returning\s+usable\s+results?|returned\s+(?:a\s+)?(?:404|403|error|no\s+usable\s+results?))\b/i,
  /\b(?:did(?:n't| not)|does(?:n't| not))\s+(?:return|turn\s+up|contain|include|show)\s+(?:the\s+|any\s+)?(?:exact|specific|current|live|updated|full|matching|relevant|usable)?\s*(?:quote|price|rate|schedule|time|date|details?|results?|answer|info(?:rmation)?|data|page|link|source)\b/i,
  /\b(?:no\s+(?:exact|verified|current|live|usable)\s+(?:quote|results?|data|info(?:rmation)?|details?)\s+(?:found|available|returned))\b/i,
  /\b(?:from\s+this\s+quick\s+(?:search|lookup|pass)|this\s+quick\s+(?:search|lookup)\s+(?:did(?:n't| not)|could(?:n't| not)))\b/i,
  /\b(?:je\s+n['’]ai\s+pas\s+pu|impossible\s+de)\s+(?:trouver|vérifier|confirmer|récupérer|accéder)\b/i,
  /\b(?:n['’]a\s+pas\s+renvoyé|aucun\s+résultat\s+(?:précis|utilisable))\b/i,
];

const MANUAL_PUNT_OR_TAP_RES: readonly RegExp[] = [
  /\b(?:a\s+)?deeper\s+look\s+is\s+one\s+tap\s+away\b/i,
  /\b(?:tap|click|use)\s+["'“«]?dig\s+deeper["'”»]?\b/i,
  /\b(?:you(?:'ll|\s+will|\s+can|\s+may)?\s+(?:need\s+to\s+|want\s+to\s+)?(?:check|visit|look\s+(?:it\s+)?up\s+on|call|contact)\s+(?:the\s+)?(?:official\s+)?(?:website|site|page|provider|store|airline|ferry))\b/i,
  /\b(?:vous\s+pouvez\s+consulter\s+directement\s+le\s+site|cliquez\s+sur\s+«?\s*approfondir)\b/i,
];

const MARKDOWN_OR_HTTP_CITATION_RE = /\[[^\]]{2,}\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s)<>]{8,}/i;

interface WebReceiptSummary {
  webToolCalls: number;
  webToolResults: number;
  productiveResults: number;
  unproductiveResults: number;
}

function inspectWebReceipts(parts: readonly MessagePart[] | null | undefined): WebReceiptSummary {
  const summary: WebReceiptSummary = {
    webToolCalls: 0,
    webToolResults: 0,
    productiveResults: 0,
    unproductiveResults: 0,
  };
  if (!Array.isArray(parts)) return summary;
  for (const part of parts) {
    if (!part) continue;
    const name = String(part.name ?? '').trim();
    if (!name || webToolClassOf(name) === null) continue;
    if (part.type === 'tool_call') {
      summary.webToolCalls += 1;
    } else if (part.type === 'tool_result') {
      summary.webToolResults += 1;
      const raw = typeof part.result === 'string' ? part.result : JSON.stringify(part.result ?? '');
      const thin = raw.trim().length < 200;
      if (thin || isUnproductiveWebResult(raw) || isStaticScrapeBrowserFallbackCandidate(raw)) {
        summary.unproductiveResults += 1;
      } else {
        summary.productiveResults += 1;
      }
    }
  }
  return summary;
}

/**
 * Evaluate whether a completed Quick-lane attempt should seamlessly escalate
 * mid-turn to the Lead orchestrator. Pure and stateless.
 */
export function evaluateQuickLaneEscalation(input: QuickEscalationInput): QuickEscalationVerdict {
  if (input.replayUnsafeToolFired) {
    return { escalate: false };
  }
  if (input.explicitEscalationRequested === true) {
    return { escalate: true, reason: 'explicit_escalate' };
  }
  if (Number.isFinite(input.webCapRefused) && input.webCapRefused > 0) {
    return { escalate: true, reason: 'web_cap_exhausted' };
  }

  // Normalize typographic/curly apostrophes (U+2018/U+2019/U+02BC) once so
  // inability/punt closures like "couldn’t verify" match identically to "couldn't".
  const text = String(input.finalText ?? '').replace(/[\u2018\u2019\u02BC]/g, "'").trim();
  if (!text) {
    return { escalate: false };
  }

  const receipts = inspectWebReceipts(input.parts);
  if (receipts.webToolCalls === 0 && receipts.webToolResults === 0) {
    return { escalate: false };
  }

  const hasInability = INABILITY_CLOSURE_RES.some((re) => re.test(text));
  const hasManualPunt = MANUAL_PUNT_OR_TAP_RES.some((re) => re.test(text));
  if (!hasInability && !hasManualPunt) {
    return { escalate: false };
  }

  const hasCitation = MARKDOWN_OR_HTTP_CITATION_RE.test(text);
  const isSubstantiveCitedAnswer = hasCitation && text.length >= 180;
  if (receipts.productiveResults > 0 && (isSubstantiveCitedAnswer || (!hasManualPunt && text.length >= 450))) {
    return { escalate: false };
  }

  if (receipts.unproductiveResults > 0 && receipts.productiveResults === 0) {
    return { escalate: true, reason: 'unproductive_retrieval_shrug' };
  }
  if (hasManualPunt && text.length < 900 && !isSubstantiveCitedAnswer) {
    return { escalate: true, reason: 'unproductive_retrieval_shrug' };
  }
  if (hasInability && text.length < 700 && !isSubstantiveCitedAnswer) {
    return { escalate: true, reason: 'unproductive_retrieval_shrug' };
  }
  return { escalate: false };
}

export interface QuickEscalationTargetInput {
  /** Model spec that ran the Quick attempt (e.g. after a quick-seat or no-think swap). */
  quickModel: string | null | undefined;
  /** Configured Lead orchestrator seat spec. Accepted even when === quickModel (profile upgrade). */
  seatOrchestrator: string | null | undefined;
  /** Configured admin custom fallback for the orchestrator seat. */
  orchestratorCustomFallback?: string | null | undefined;
  /** Ordered built-in Lead fallback specs (e.g. LEAD_BUILTIN_FALLBACK_ORDER). */
  builtinFallbackOrder: readonly string[];
  /** Returns null/empty when the candidate is servable, or a non-empty reason string when unservable. */
  unservableReason: (spec: string) => Promise<string | null | undefined>;
}

/**
 * Resolve the Lead target model for a Quick→Lead mid-turn escalation.
 *
 * Unlike provider-error seat fallbacks (`modelErrored === true`), Quick→Lead
 * escalation runs after a healthy Quick attempt hit Quick's lane constraints
 * (web cap, no-think fastSeat profile, thin first-pass retrieval). Therefore
 * `seatOrchestrator` MUST be accepted even when `seatOrchestrator === quickModel`
 * (in-place profile upgrade onto the same fast model with Lead's full thinking,
 * uncapped web tools, and warm KV cache). Only fall through to
 * `orchestratorCustomFallback` / `builtinFallbackOrder` when `seatOrchestrator`
 * is missing or unservable.
 */
export async function resolveQuickEscalationTarget(
  input: QuickEscalationTargetInput,
): Promise<string | null> {
  const checked = new Set<string>();
  const probeServable = async (raw: string | null | undefined): Promise<string | null> => {
    const spec = typeof raw === 'string' ? raw.trim() : '';
    if (!spec || checked.has(spec)) return null;
    checked.add(spec);
    try {
      const problem = await input.unservableReason(spec);
      return problem ? null : spec;
    } catch {
      return null;
    }
  };

  // 1. Primary Lead seat — always preferred, INCLUDING when === quickModel
  //    (in-place profile upgrade from Quick no-think/web-capped to Lead full profile).
  const lead = await probeServable(input.seatOrchestrator);
  if (lead) return lead;

  // 2. Admin custom fallback for the orchestrator seat (only when Lead is missing or unservable).
  const custom = await probeServable(input.orchestratorCustomFallback);
  if (custom) return custom;

  // 3. Built-in fallback ladder: prefer distinct built-ins first, then allow in-place profile upgrade.
  const quickTrimmed = typeof input.quickModel === 'string' ? input.quickModel.trim() : '';
  for (const candidate of input.builtinFallbackOrder) {
    const spec = typeof candidate === 'string' ? candidate.trim() : '';
    if (!spec || spec === quickTrimmed) continue;
    const ok = await probeServable(spec);
    if (ok) return ok;
  }
  if (quickTrimmed && input.builtinFallbackOrder.includes(quickTrimmed)) {
    const ok = await probeServable(quickTrimmed);
    if (ok) return ok;
  }
  return null;
}
