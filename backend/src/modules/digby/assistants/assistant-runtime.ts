/**
 * Assistants (CHAT-11) — what an assistant changes about a RUN.
 *
 * A chat started with an assistant carries `crossmodel_chats.assistantId`.
 * Every run of that chat (human turns, machine wakes, the kid pipeline)
 * re-reads the assistant HERE and re-checks the caller's access, so:
 *   - an edit to the assistant applies from the next turn;
 *   - a revoked share, a deleted assistant (assistantId → NULL by the FK), or a
 *     workspace deprovision turns the chat back into a normal chat at once.
 *
 * What applies (chat-agent.service.ts / chat-context.ts / coding/agent.ts):
 *   INSTRUCTIONS  standing instructions, placed AFTER the project chain and
 *                 BEFORE the user's own chat instructions (which win on
 *                 conflict), bounded to ASSISTANT_LIMITS.instructionsMax and
 *                 framed so they never outrank safety, permissions, approval
 *                 rules or the system doctrine.
 *   KNOWLEDGE     retrieval is scoped to the assistant's documents (owner-owned,
 *                 'ready') — rag.service retrieveDocumentChunks. A viewer who is
 *                 not the owner gets ranked passages only: the API never lists
 *                 the documents to them and never serves their bytes.
 *   TOOLS         the stored groups narrow the run (assistant-tools.ts); never widen.
 *   MODEL         applies only when it was set by a user who is STILL an admin,
 *                 the instance's model policy accepts it (validateChatLeadPick:
 *                 MODEL_PROFILE=sovereign, FRONTIER_SEATS_REFUSE, the seat's
 *                 pick set) and the run is not a ghost run. Anything else is
 *                 IGNORED — the run uses the chat's own pick or the instance
 *                 seat — never an error and never a silent re-route.
 */

import prisma from '../../../config/database';
import { isAdminViewer } from '../view/view-mode';
import { ASSISTANT_LIMITS, normalizeStarters } from './assistant-limits';
export { renderAssistantInstructionsBlock, composeProjectStandingInstructions, composeChatStandingInstructions } from './assistant-prompt';
import type { NamedAgentPromptFacts } from './assistant-prompt';
import { normalizeAssistantToolGroups, type AssistantToolGroupId } from './assistant-tools';
import { resolveAssistantScope, visibleAssistantWhere } from './assistant-access';

export interface AssistantRunContext {
  id: string;
  name: string;
  emoji: string | null;
  /** Bounded standing instructions ('' = none). */
  instructions: string;
  /** Knowledge documents that still belong to the owner and are ready. */
  knowledgeDocumentIds: string[];
  ownerId: string;
  /** null = the default tool set; else the groups the run is narrowed to. */
  toolGroups: AssistantToolGroupId[] | null;
  /** The stored model when an admin set it (policy is checked separately). */
  model: string | null;
  /** The caller owns the assistant. */
  viewerIsOwner: boolean;
  /**
   * SUP-2: set ONLY by named-agents/named-agent-runtime.ts when the run is a
   * named agent's — its own memory lines and whether the owner shares their
   * general memory with it. Absent for every CHAT-11 assistant.
   */
  agent?: NamedAgentPromptFacts | null;
}

/** What the run read: the context, or why the chat runs as a normal chat. */
export type AssistantRunLoad =
  | { ok: true; assistant: AssistantRunContext }
  | { ok: false; reason: 'none' | 'not_visible' | 'error' };

/**
 * Load the assistant a chat carries, for a run by `userId`. Never throws: any
 * failure answers `{ ok: false }` and the turn runs as a normal chat.
 */
export async function loadAssistantForRun(assistantId: string | null | undefined, userId: string | null | undefined): Promise<AssistantRunLoad> {
  if (!assistantId || !userId) return { ok: false, reason: 'none' };
  try {
    const scope = await resolveAssistantScope({ id: userId });
    const row = await prisma.assistant.findFirst({
      where: { id: assistantId, ...visibleAssistantWhere(scope) },
      select: {
        id: true, ownerId: true, name: true, emoji: true, instructions: true,
        knowledgeDocumentIds: true, toolGroups: true, model: true, modelSetById: true,
      },
    });
    if (!row) return { ok: false, reason: 'not_visible' };
    const wanted = (row.knowledgeDocumentIds ?? []).slice(0, ASSISTANT_LIMITS.knowledgeMax);
    const docs = wanted.length
      ? await prisma.projectDocument.findMany({
        where: { id: { in: wanted }, userId: row.ownerId, status: 'ready' },
        select: { id: true },
      })
      : [];
    let model: string | null = null;
    if (row.model && row.modelSetById) {
      const setter = await prisma.user.findUnique({ where: { id: row.modelSetById }, select: { role: true, email: true, isChild: true, deletedAt: true } });
      if (setter && !setter.isChild && !setter.deletedAt && isAdminViewer(setter as any)) model = row.model;
    }
    return {
      ok: true,
      assistant: {
        id: row.id,
        name: row.name,
        emoji: row.emoji ?? null,
        instructions: String(row.instructions ?? '').slice(0, ASSISTANT_LIMITS.instructionsMax).trim(),
        knowledgeDocumentIds: docs.map((d) => d.id),
        ownerId: row.ownerId,
        toolGroups: normalizeAssistantToolGroups(row.toolGroups),
        model,
        viewerIsOwner: row.ownerId === userId,
      },
    };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

/** Why an assistant's model was not applied to this run (null = applied). */
export type AssistantModelSkip = 'none' | 'ghost' | 'chat_pick' | 'policy' | 'unservable';

/**
 * The lead model the run should take from the assistant, or why not. Order:
 * a ghost run never takes it (the ghost endpoint / private posture wins); a
 * chat's own lead pick outranks it; then the instance's model policy and the
 * seat's pick set (validateChatLeadPick — sovereign, frontier refusal, not
 * offered) and servability. `deps` are injected so the decision is testable.
 */
export async function resolveAssistantModelForRun(
  a: Pick<AssistantRunContext, 'model'> | null | undefined,
  run: { ghostRun: boolean; chatLeadModel: string | null | undefined; userId: string },
  deps: {
    validate: (spec: string, userId: string) => Promise<{ ok: true; spec: string } | { ok: false; reason: string; message?: string }>;
    unservable: (spec: string, userId: string) => Promise<string | null>;
  },
): Promise<{ model: string | null; skipped: AssistantModelSkip | null; detail?: string }> {
  const spec = typeof a?.model === 'string' ? a.model.trim() : '';
  if (!spec) return { model: null, skipped: 'none' };
  if (run.ghostRun) return { model: null, skipped: 'ghost' };
  if (typeof run.chatLeadModel === 'string' && run.chatLeadModel.trim()) return { model: null, skipped: 'chat_pick' };
  let verdict: Awaited<ReturnType<typeof deps.validate>>;
  try { verdict = await deps.validate(spec, run.userId); } catch { return { model: null, skipped: 'policy', detail: 'validation failed' }; }
  if (!verdict.ok) return { model: null, skipped: 'policy', detail: verdict.message || verdict.reason };
  let problem: string | null;
  try { problem = await deps.unservable(verdict.spec, run.userId); } catch { problem = 'servability probe failed'; }
  if (problem) return { model: null, skipped: 'unservable', detail: problem };
  return { model: verdict.spec, skipped: null };
}

/** The assistant summary a chat read carries (header chip + empty-chat starters). */
export interface ChatAssistantSummary {
  id: string;
  name: string;
  emoji: string | null;
  description: string;
  starters: string[];
}

/**
 * The summary for a chat's assistant, when the viewer may still see it — else
 * null (the chat then reads as a normal chat). Never throws.
 */
export async function chatAssistantSummary(assistantId: string | null | undefined, userId: string): Promise<ChatAssistantSummary | null> {
  if (!assistantId) return null;
  try {
    const scope = await resolveAssistantScope({ id: userId });
    const row = await prisma.assistant.findFirst({
      where: { id: assistantId, ...visibleAssistantWhere(scope) },
      select: { id: true, name: true, emoji: true, description: true, starters: true },
    });
    if (!row) return null;
    return { id: row.id, name: row.name, emoji: row.emoji ?? null, description: row.description ?? '', starters: normalizeStarters(row.starters) };
  } catch {
    return null;
  }
}
