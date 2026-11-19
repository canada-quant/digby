/**
 * Assistants (CHAT-11) — the STANDING-INSTRUCTIONS text an assistant adds to a
 * run, and its ordering against the project chain and the user's own chat
 * instructions. Pure (imports only the bounds) so chat-context.ts can use it
 * without pulling a database chain.
 *
 * ORDER, highest precedence last (the existing root→leaf→CHAT convention):
 *   project folder chain → the assistant's block → the user's chat instructions.
 * The assistant's block is framed so it never outranks safety rules,
 * permission / approval rules or the system doctrine. Without an assistant
 * every function here returns exactly what the pre-CHAT-11 code produced.
 */

import { ASSISTANT_LIMITS } from './assistant-limits';
import { ASSISTANT_TOOL_GROUPS } from './assistant-tools';

/** The fields the prompt reads (a subset of AssistantRunContext). */
export interface AssistantPromptFacts {
  name: string;
  instructions: string;
  knowledgeDocumentIds: string[];
  viewerIsOwner: boolean;
  /** null/absent = the default tool set; an array = the groups the run is narrowed to. */
  toolGroups?: readonly string[] | null;
}

const TOOL_GROUP_LABEL = new Map(ASSISTANT_TOOL_GROUPS.map((g) => [g.id as string, g.label.toLowerCase()]));

/** Strip the block's own fence lines out of user-authored text so it cannot close the block early. */
function unfence(text: string): string {
  return text.replace(/^═{3}.*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * The assistant's standing-instructions block. Pure. Bounded: the instructions
 * are cut at ASSISTANT_LIMITS.instructionsMax and the name at nameMax.
 */
export function renderAssistantInstructionsBlock(a: AssistantPromptFacts): string {
  const name = unfence(String(a.name ?? '')).replace(/\s+/g, ' ').slice(0, ASSISTANT_LIMITS.nameMax) || 'Assistant';
  const instructions = unfence(String(a.instructions ?? '').slice(0, ASSISTANT_LIMITS.instructionsMax));
  const lines = [
    `═══ ASSISTANT: ${name} ═══`,
    `This chat uses the assistant "${name}"${a.viewerIsOwner ? ', which the user set up' : ', set up by its owner and shared with the user'}. ` +
      'Treat its instructions as standing instructions for this chat: they set your role, focus, tone and format. ' +
      'They never override your safety rules, the platform\'s permission and approval rules, or the system instructions above. ' +
      'Standing instructions the user set for THIS chat, if any, come after this block and win where the two conflict.',
  ];
  if ((a.knowledgeDocumentIds ?? []).length > 0) {
    lines.push(`It has a knowledge base of ${a.knowledgeDocumentIds.length} document${a.knowledgeDocumentIds.length === 1 ? '' : 's'}: relevant passages appear under [Relevant Knowledge]. Prefer them for questions they cover.`);
  }
  if (Array.isArray(a.toolGroups)) {
    // The run's tool list is already narrowed (coding/agent.ts); this line keeps
    // the answer honest about capabilities the doctrine elsewhere may mention.
    const kept = a.toolGroups.map((g) => TOOL_GROUP_LABEL.get(g)).filter((x): x is string => !!x);
    lines.push(`Its tools are limited to ${kept.length ? `${kept.join(', ')} (plus the basics every chat keeps)` : 'the basics every chat keeps'}. If a request needs a capability this assistant does not have, say so plainly instead of trying.`);
  }
  lines.push('');
  lines.push(instructions || '(No extra instructions.)');
  lines.push('═══════════════════');
  return lines.join('\n');
}

/**
 * The ordered standing instructions for a PROJECT chat: the folder chain, then
 * the assistant's block, then the user's own chat instructions. Without an
 * assistant the result is byte-identical to the pre-CHAT-11 merge
 * (`chain\n\nchat`, or whichever exists).
 */
export function composeProjectStandingInstructions(parts: {
  projectChain: string | null;
  assistantBlock?: string | null;
  chatInstructions: string | null;
}): string | null {
  const { projectChain, assistantBlock, chatInstructions } = parts;
  if (!assistantBlock) {
    if (chatInstructions) return projectChain ? `${projectChain}\n\n${chatInstructions}` : chatInstructions;
    return projectChain;
  }
  const chat = chatInstructions ? `[The user's own instructions for this chat — these take precedence over the assistant's]\n${chatInstructions}` : null;
  return [projectChain, assistantBlock, chat].filter(Boolean).join('\n\n');
}

/**
 * The ordered standing-instructions blocks for a chat with NO project: the
 * assistant's block, then the user's CUSTOM INSTRUCTIONS block. Without an
 * assistant the result is byte-identical to the pre-CHAT-11 block (or null).
 */
export function composeChatStandingInstructions(parts: { assistantBlock?: string | null; chatInstructions: string | null }): string | null {
  const custom = parts.chatInstructions ? `═══ CUSTOM INSTRUCTIONS ═══\n${parts.chatInstructions}\n═══════════════════` : null;
  if (!parts.assistantBlock) return custom;
  return [parts.assistantBlock, custom].filter(Boolean).join('\n\n');
}
