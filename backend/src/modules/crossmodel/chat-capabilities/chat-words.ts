/**
 * F1 chat capabilities — say it in CHAT words. LEAF, pure.
 *
 * The capability service delegates to the existing assistants / named-agents /
 * channel / meetings / proactive / team services, whose refusals were written
 * for the old Agents and Assistants screens ("Agent not found", "You can have
 * up to 50 assistants …"). Users of the folded surface only ever see chats and
 * templates (owner 2026-11-22), so every message the service passes through is
 * rewritten here: the few sentences that need real rewording are mapped whole,
 * the rest get a word-level pass (agent → chat, assistant → template).
 */

import { NAMED_AGENTS_DISABLED_MESSAGE, NAMED_AGENT_LIMITS } from '../named-agents/named-agent-limits';
import type { ChatCapabilityBlock } from './chat-capabilities.types';

/** Whole-sentence rewrites (exact match on the original). */
const WHOLE: ReadonlyMap<string, string> = new Map([
  [NAMED_AGENTS_DISABLED_MESSAGE, 'Background work for chats is switched off on this Digby right now. You can still turn things off, but nothing new can start.'],
  [`You can have up to ${NAMED_AGENT_LIMITS.maxPerUser} agents. Delete one to add another.`, `Up to ${NAMED_AGENT_LIMITS.maxPerUser} chats can be reachable by others, watch your inbox or be shared with a team at once. Turn these off in another chat first.`],
  ['Agent not found', 'Chat not found'],
  ['Assistant not found', 'Template not found'],
  ['Only an admin can choose an agent\'s model.', 'Only an admin can choose the model.'],
  ['Only an admin can choose an assistant\'s model.', 'Only an admin can choose the model.'],
]);

/** Word-level rewrites, applied in order (articles first, so "an agent" never becomes "an chat"). */
const WORDS: ReadonlyArray<[RegExp, string]> = [
  [/\bAn agent\b/g, 'A chat'],
  [/\ban agent\b/g, 'a chat'],
  [/\bAn assistant\b/g, 'A template'],
  [/\ban assistant\b/g, 'a template'],
  [/\bAgents\b/g, 'Chats'],
  [/\bagents\b/g, 'chats'],
  [/\bAgent\b/g, 'Chat'],
  [/\bagent\b/g, 'chat'],
  [/\bAssistants\b/g, 'Templates'],
  [/\bassistants\b/g, 'templates'],
  [/\bAssistant\b/g, 'Template'],
  [/\bassistant\b/g, 'template'],
];

/** The user-facing sentence in chat words (pure; '' stays ''). */
export function chatWords(message: string): string {
  const text = String(message ?? '');
  const whole = WHOLE.get(text);
  if (whole !== undefined) return whole;
  let out = text;
  for (const [re, to] of WORDS) out = out.replace(re, to);
  return out;
}

/** True when a sentence still names the retired nouns (the tests' guard). */
export function mentionsRetiredNouns(message: string): boolean {
  return /\b(agents?|assistants?)\b/i.test(String(message ?? ''));
}

/** The refusal sentence per block (API copy; the UI has its own catalog strings). */
export const BLOCK_SENTENCE: Readonly<Record<ChatCapabilityBlock, string>> = Object.freeze({
  supervisor: 'Supervisor chats keep their own settings.',
  coding: 'Coding sessions keep their own settings.',
  archived: 'Restore this chat first.',
  linked_chat: 'This chat is part of another chat. Change its settings in that chat.',
  kid: 'This feature is not available on a child account.',
  ghost: 'Ghost chats stay private: nobody else can reach them. Turn ghost mode off first.',
  shared: 'People were invited into this chat. Stop sharing it first, or start a new chat for this.',
  switched_off: 'Background work for chats is switched off on this Digby right now.',
  not_set_up: 'This is not set up on this Digby yet.',
  no_team: 'You are not in a team yet.',
  not_connected: 'Connect your mail or calendar in Account → Integrations first.',
});

