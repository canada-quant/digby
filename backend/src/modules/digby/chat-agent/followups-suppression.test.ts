import {
  followUpsForbiddenByInstructions,
  followUpsDirectiveInConversation,
  followUpsDirectiveFromTranscript,
  resolveFollowUpsSuppression,
} from './followups-suppression';

describe('followups-suppression', () => {
  it('detects explicit opt-out directives in standing instructions without matching task prose', () => {
    expect(followUpsForbiddenByInstructions('No suggestion chips after replies.')).toBe(true);
    expect(followUpsForbiddenByInstructions("Don't include follow-up questions.")).toBe(true);
    expect(followUpsForbiddenByInstructions("Don't forget to follow up with the vendor.")).toBe(false);
    expect(followUpsForbiddenByInstructions("Don't stop showing follow-up questions.")).toBe(false);
  });

  it('tracks in-conversation off/on directives newest-first and ignores machine turns and assistant text', () => {
    expect(followUpsDirectiveInConversation(['Stop the suggestion chips please'])).toBe('off');
    expect(followUpsDirectiveInConversation(['Bring back the follow-up questions', 'No suggestion chips'])).toBe('on');
    expect(
      followUpsDirectiveFromTranscript([
        { role: 'user', content: 'No suggestion chips' },
        { role: 'assistant', content: 'Bring back the follow-up questions' },
        { role: 'user', content: 'Show the follow-up questions', origin: 'schedule' },
      ]),
    ).toBe('off');
  });

  it('resolves precedence: explicit chat toggle > in-chat directive > instructions > account default', () => {
    expect(resolveFollowUpsSuppression({ chatEnabled: true, inChatDirective: 'off', instructions: 'No suggestion chips' })).toBe(false);
    expect(resolveFollowUpsSuppression({ chatEnabled: null, inChatDirective: 'off', accountDefaultEnabled: true })).toBe(true);
    expect(resolveFollowUpsSuppression({ chatEnabled: false, inChatDirective: 'on' })).toBe(true);
    expect(resolveFollowUpsSuppression({ chatEnabled: null, inChatDirective: 'on', instructions: 'No suggestion chips' })).toBe(false);
    expect(resolveFollowUpsSuppression({ accountDefaultEnabled: false })).toBe(true);
    expect(resolveFollowUpsSuppression({})).toBe(false);
  });
});
