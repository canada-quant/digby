/**
 * F1 chat capabilities — the delegates' refusals in chat words (owner
 * 2026-11-22: users only ever see chats and templates).
 */
import { BLOCK_SENTENCE, chatWords, mentionsRetiredNouns } from './chat-words';
import { NAMED_AGENTS_DISABLED_MESSAGE, NAMED_AGENT_LIMITS } from '../named-agents/named-agent-limits';

describe('chatWords', () => {
  it.each([
    ['Agent not found', 'Chat not found'],
    ['Assistant not found', 'Template not found'],
    ['An agent can be in up to 10 channels. Remove one to add another.', 'A chat can be in up to 10 channels. Remove one to add another.'],
    ['Another agent already watches #billing. Only one agent can watch a channel — this one can still answer when it is mentioned there.', 'Another chat already watches #billing. Only one chat can watch a channel — this one can still answer when it is mentioned there.'],
    ['You can have up to 50 assistants. Delete one to add another.', 'You can have up to 50 templates. Delete one to add another.'],
    ['Only the owner or an admin can change this assistant.', 'Only the owner or an admin can change this template.'],
    ['This agent\'s conversation is in ghost mode. Turn ghost mode off before publishing it to a team.', 'This chat\'s conversation is in ghost mode. Turn ghost mode off before publishing it to a team.'],
  ])('%s', (from, to) => {
    expect(chatWords(from)).toBe(to);
    expect(mentionsRetiredNouns(chatWords(from))).toBe(false);
  });

  it('rewords the ops-lever and the cap sentences whole', () => {
    expect(mentionsRetiredNouns(chatWords(NAMED_AGENTS_DISABLED_MESSAGE))).toBe(false);
    expect(chatWords(`You can have up to ${NAMED_AGENT_LIMITS.maxPerUser} agents. Delete one to add another.`)).toMatch(/^Up to 10 chats can be reachable by others/);
  });

  it('leaves other words alone (no partial-word rewrites)', () => {
    expect(chatWords('The management page')).toBe('The management page');
    expect(chatWords('')).toBe('');
  });

  it('every block sentence of the capability service is already in chat words', () => {
    for (const s of Object.values(BLOCK_SENTENCE)) expect(mentionsRetiredNouns(s)).toBe(false);
  });
});
