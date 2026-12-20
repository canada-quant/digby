/**
 * Per-chat LEAD-SEAT override for plain chats (WI-O #4c, 2026-09-25).
 *
 * The Digby seat is instance-wide (model-roles.service, admin PUT). A coding
 * session can already pick its own agent (set_session_model → the satellite's
 * model), but a plain chat could not — every plain chat ran the instance's
 * lead seat. `crossmodel_chats.leadModel` (nullable, additive) stores ONE
 * chat's pick; the run path (chat-agent.service seat resolution) prefers it
 * over resolveRoleModelForRun('chat_orchestrator'). Supervisor chats resolve
 * their OWN seats ('supervisor' / 'project_supervisor') and never honour the
 * column; coding sessions keep set_session_model.
 *
 * The pick set is EXACTLY what the Digby seat offers the admin: the built-ins
 * from builtInOptionsFor('chat_orchestrator') plus enabled registry models
 * flagged [coding] (assertAssignable's rule for chat seats). Legacy ids alias
 * forward the way resolveOneCodingPick does. Servability is checked at RUN
 * time (seatUnservableReason on the resolved lead) so a keyless pick fails
 * fast with the same named-fix message as a dead seat.
 *
 * CHAT-3 (the composer's model picker) adds the instance's MODEL POLICY on top
 * of the pick set, in ONE place (chatLeadPolicyRefusal) read by all three
 * consumers — the write gate (PUT /chats/:id + the set_chat_mode tool, via
 * crossmodel.service updateChat → 400), the picker's option list
 * (listChatLeadOptions → GET /chats/:id/lead-model) and the run path
 * (chatLeadRunRefusal → a named SeatUnservableError, never a silent fallback):
 *   · MODEL_PROFILE=sovereign (config/model-profile.ts): a built-in id is a
 *     hosted vendor model (hardcoded vendor URL, its key stripped at boot), so
 *     it is refused outright; a registry model is refused when its endpoint's
 *     host is a hosted model API the egress guard would refuse
 *     (assertEgressAllowed — SOVEREIGN_EGRESS_ALLOW_HOSTS is honoured exactly as
 *     the guard honours it). An endpoint saved before the instance switched to
 *     sovereign is the case this catches: the save-time host check
 *     (model-endpoints.service assertSovereignEndpointHost) never saw it.
 *   · FRONTIER_SEATS_REFUSE=1 (model-endpoints/provider-class.ts): a
 *     frontier-class registry model is refused, mirroring assertAssignable on
 *     the chat_orchestrator seat (a FRONTIER_GOVERNED_ROLE). Unset = the same
 *     observe-only posture the admin seat has.
 * Ghost mode is not a refusal: a live ghost designation outranks the pick at
 * run time (chat-agent.service seat resolution) and the pick stays stored.
 */

import { isSovereignProfile, assertEgressAllowed, SovereignEgressRefusedError } from '../../../config/model-profile';
import { frontierSeatsRefuse } from '../../crossmodel/model-endpoints/provider-class';

const LEGACY_ALIASES: Record<string, string> = {
  'kimi-k2.6': 'kimi-k3',
  'glm-5.2': 'glm-5.3',
  'deepseek-v4-pro': 'deepseek-flash',
  'deepseek-v4-flash': 'deepseek-flash',
};

/** Why a lead pick is refused: not in the seat's pick set, or the instance's model policy. */
export type ChatLeadRefusalReason = 'not_offered' | 'sovereign' | 'frontier';

export type ChatLeadVerdict =
  | { ok: true; spec: string }
  /** `message` is set for a POLICY refusal (a complete, user-facing sentence); a
   *  plain 'not_offered' leaves the wording to the caller (it lists the offered set). */
  | { ok: false; reason: ChatLeadRefusalReason; message?: string };

/** The registry facts the policy reads (a RegistryModelResolution subset). */
interface RegistryPolicyFacts {
  baseUrl?: string;
  governanceClass?: 'frontier';
}

function hostOf(url: string | undefined): string {
  try { return url ? new URL(url).hostname : ''; } catch { return ''; }
}

/**
 * The instance's model policy for ONE canonical lead spec — null when allowed.
 * Pure over (spec, registry facts, env). A built-in id passes `reg` null.
 */
export function chatLeadPolicyRefusal(
  spec: string,
  reg: RegistryPolicyFacts | null,
  env: NodeJS.ProcessEnv = process.env,
): { reason: Exclude<ChatLeadRefusalReason, 'not_offered'>; message: string } | null {
  const sovereign = isSovereignProfile(env);
  if (!spec.includes(':')) {
    if (!sovereign) return null;
    return {
      reason: 'sovereign',
      message: `"${spec}" is a hosted vendor model and this instance runs MODEL_PROFILE=sovereign — only self-hosted endpoint models can lead a chat here. Pick a "<label>:<modelId>" model from the instance's own endpoints, or clear the override to use the instance default.`,
    };
  }
  if (sovereign && reg) {
    const host = hostOf(reg.baseUrl);
    if (host) {
      try {
        assertEgressAllowed(host, env);
      } catch (err) {
        if (err instanceof SovereignEgressRefusedError) {
          return {
            reason: 'sovereign',
            message: `"${spec}" is served by the hosted model API "${err.host}" and this instance runs MODEL_PROFILE=sovereign — only self-hosted endpoint models can lead a chat here.`,
          };
        }
        throw err;
      }
    }
  }
  if (reg?.governanceClass === 'frontier' && frontierSeatsRefuse()) {
    return {
      reason: 'frontier',
      message: `"${spec}" is a frontier-class model and this instance refuses frontier models on the Digby seat (FRONTIER_SEATS_REFUSE=1). Pick an open-weight model.`,
    };
  }
  return null;
}

/**
 * Validate a lead-model pick against the Digby seat's pick set AND the
 * instance's model policy. `ok` carries the canonical spec to store. Dynamic
 * imports keep this leaf import-light (crossmodel.service loads it on every
 * update). Fails CLOSED on a registry error (this is a write gate).
 */
export async function validateChatLeadPick(pick: string | null | undefined, userId?: string): Promise<ChatLeadVerdict> {
  const raw = String(pick ?? '').trim();
  if (!raw) return { ok: false, reason: 'not_offered' };
  const aliased = Object.hasOwn(LEGACY_ALIASES, raw) ? LEGACY_ALIASES[raw] : raw;
  if (aliased.includes(':')) {
    let reg: (RegistryPolicyFacts & { coding?: boolean }) | null = null;
    try {
      const { resolveRegistryModel } = await import('../../crossmodel/model-endpoints/model-endpoints.service');
      reg = await resolveRegistryModel(aliased, userId);
    } catch {
      return { ok: false, reason: 'not_offered' };
    }
    if (!reg?.coding) return { ok: false, reason: 'not_offered' };
    const refusal = chatLeadPolicyRefusal(aliased, reg);
    return refusal ? { ok: false, ...refusal } : { ok: true, spec: aliased };
  }
  let offered = false;
  try {
    const { builtInOptionsFor } = await import('../../crossmodel/model-endpoints/model-roles.service');
    offered = builtInOptionsFor('chat_orchestrator').includes(aliased);
  } catch {
    return { ok: false, reason: 'not_offered' };
  }
  if (!offered) return { ok: false, reason: 'not_offered' };
  const refusal = chatLeadPolicyRefusal(aliased, null);
  return refusal ? { ok: false, ...refusal } : { ok: true, spec: aliased };
}

/**
 * The canonical spec to store, or null when the pick is not offered (or the
 * policy refuses it). Kept for callers that need only yes/no.
 */
export async function resolveChatLeadPick(pick: string | null | undefined, userId?: string): Promise<string | null> {
  const v = await validateChatLeadPick(pick, userId);
  return v.ok ? v.spec : null;
}

/**
 * Human list of the built-in picks for refusal messages (fail-safe: the known
 * lineup). Empty under MODEL_PROFILE=sovereign — no built-in is offered there.
 */
export async function chatLeadBuiltInOptions(): Promise<string[]> {
  if (isSovereignProfile()) return [];
  try {
    const { builtInOptionsFor } = await import('../../crossmodel/model-endpoints/model-roles.service');
    return builtInOptionsFor('chat_orchestrator');
  } catch {
    return ['kimi-k3', 'glm-5.3', 'deepseek-flash', 'qwen3.6-27b'];
  }
}

/** One choice in the composer's model picker. */
export interface ChatLeadOption {
  /** What PUT /chats/:id { leadModel } stores: a built-in id or '<label>:<modelId>'. */
  spec: string;
  /** Display name (model-catalog's card name). */
  name: string;
  source: 'builtin' | 'registry';
  vision: boolean;
}

/**
 * The picker's options: every SERVABLE chat-capable model on the instance
 * (model-catalog listChatModelCatalog — the same catalog the admin's Auto-pools
 * editor reads) that validateChatLeadPick accepts for this user. So the list
 * can never offer what the write gate refuses: sovereign-refused and
 * frontier-refused models never appear, a registry model resolves through the
 * user-scoped lookup (instance-wide rows + the user's own), and a legacy alias
 * card is dropped in favour of its canonical id. Never throws.
 */
export async function listChatLeadOptions(userId?: string): Promise<ChatLeadOption[]> {
  let cards: Array<{ spec: string; name: string; source: 'builtin' | 'registry'; vision: boolean; servable: boolean }> = [];
  try {
    const { listChatModelCatalog } = await import('../../crossmodel/model-endpoints/model-catalog');
    cards = await listChatModelCatalog();
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const candidates = cards.filter((c) => {
    if (!c.servable || seen.has(c.spec)) return false;
    seen.add(c.spec);
    return true;
  });
  const verdicts = await Promise.all(candidates.map((c) => validateChatLeadPick(c.spec, userId).catch((): ChatLeadVerdict => ({ ok: false, reason: 'not_offered' }))));
  return candidates
    .filter((c, i) => { const v = verdicts[i]; return v.ok && v.spec === c.spec; })
    .map((c) => ({ spec: c.spec, name: c.name, source: c.source, vision: c.vision === true }));
}

/** What an unpinned chat's lead resolves to right now (the "Default" hint), or null. */
export async function chatLeadSeatModel(): Promise<string | null> {
  try {
    const { resolveRoleModel } = await import('../../crossmodel/model-endpoints/model-roles.service');
    return (await resolveRoleModel('chat_orchestrator')) || null;
  } catch {
    return null;
  }
}

/**
 * The run path's re-check of a STORED pick (chat-agent.service, right before
 * the seat pre-flight): the policy message when the instance refuses it now —
 * a pick saved before MODEL_PROFILE=sovereign or FRONTIER_SEATS_REFUSE=1 was
 * set — else null. The sovereign built-in rule is pure and always applies; a
 * registry lookup error or an unresolvable spec answers null (the seat
 * pre-flight already names an unresolvable pick).
 */
export async function chatLeadRunRefusal(spec: string, userId?: string): Promise<string | null> {
  if (!spec.includes(':')) return chatLeadPolicyRefusal(spec, null)?.message ?? null;
  let reg: RegistryPolicyFacts | null = null;
  try {
    const { resolveRegistryModel } = await import('../../crossmodel/model-endpoints/model-endpoints.service');
    reg = await resolveRegistryModel(spec, userId);
  } catch {
    return null;
  }
  if (!reg) return null;
  return chatLeadPolicyRefusal(spec, reg)?.message ?? null;
}

/**
 * The lead override the RUN should honour for this chat row, or null: a
 * non-empty stored pick on a NON-supervisor chat. Pure — the row comes from
 * the run's existing chat read.
 */
export function chatLeadOverrideForRun(
  row: { leadModel?: string | null; isSupervisor?: boolean | null; isProjectSupervisor?: boolean | null } | null | undefined,
): string | null {
  if (!row) return null;
  if (row.isSupervisor === true || row.isProjectSupervisor === true) return null;
  const v = typeof row.leadModel === 'string' ? row.leadModel.trim() : '';
  return v || null;
}
