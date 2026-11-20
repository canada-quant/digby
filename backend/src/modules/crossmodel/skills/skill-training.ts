/**
 * ENG-20 follow-up — skill drafts stay out of the ENG-17 training export.
 *
 * propose_skill's arguments carry a skill the model drafted from the owner's
 * own procedure: the description, the Markdown instructions and the reason
 * for keeping it. Like note text (notes/note-training.ts, CHAT-15), that is
 * the owner's content that only the MODEL saw, so the export keeps the call
 * but not the draft:
 *   - the ARGUMENTS keep the skill name (when it is a valid skill name) and
 *     the trigger (when it is one of the two allowed values); description,
 *     instructions, reason and anything else are dropped;
 *   - the RESULT (suggestion id, scan verdict, messages that may quote the
 *     draft) is replaced by a marker.
 * What reached the chat itself — the owner's messages and the answers — is
 * exported like any turn.
 *
 * Pure: imports only the skills leaves. trajectory-builder.ts applies it to a
 * run's steps before anything else reads them.
 */

import { SKILL_NAME_RE } from './skill-md';
import { PROPOSE_SKILL_TOOL } from './skill-tool-names';

export const SKILL_PROPOSAL_EXPORT_MARKER = '[skill draft omitted: skill proposals are excluded from the training export]';

/** propose_skill's trigger values (run-skills.ts PROPOSE_SKILL_SCHEMA). */
const TRIGGERS: ReadonlySet<string> = new Set(['user_request', 'reusable']);

function redactArgs(args: unknown): Record<string, unknown> {
  if (typeof args === 'string') {
    try { return redactArgs(JSON.parse(args)); } catch { return { omitted: SKILL_PROPOSAL_EXPORT_MARKER }; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out: Record<string, unknown> = {};
  let dropped = false;
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (k === 'name' && typeof v === 'string' && SKILL_NAME_RE.test(v)) out.name = v;
    else if (k === 'trigger' && typeof v === 'string' && TRIGGERS.has(v)) out.trigger = v;
    else dropped = true;
  }
  if (dropped) out.omitted = SKILL_PROPOSAL_EXPORT_MARKER;
  return out;
}

interface StepLike {
  type: string;
  name?: string;
  content?: string;
  toolCalls?: Array<{ name: string; args: unknown }>;
}

/** Redact propose_skill's draft in place. Returns how many texts were replaced. */
export function redactSkillProposalSteps(steps: StepLike[]): number {
  let n = 0;
  for (const s of steps) {
    if (s.type === 'tool_result' && s.name === PROPOSE_SKILL_TOOL) {
      if (s.content !== SKILL_PROPOSAL_EXPORT_MARKER) { s.content = SKILL_PROPOSAL_EXPORT_MARKER; n += 1; }
    }
    if (s.type === 'assistant' && Array.isArray(s.toolCalls)) {
      for (const tc of s.toolCalls) {
        if (tc && tc.name === PROPOSE_SKILL_TOOL) { tc.args = redactArgs(tc.args); n += 1; }
      }
    }
  }
  return n;
}
