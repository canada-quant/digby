/**
 * CHAT-2 visibility rules (lib/message-actions.ts) — which transcript rows
 * offer Regenerate / Edit and resend / Branch from here:
 *  - Regenerate: ONLY the last row, an assistant reply to a human message, owner only;
 *  - Edit and resend: ONLY user messages (human, the viewer's own), owner only;
 *  - Branch from here: ANY persisted row, for any viewer who may branch;
 *  - nothing while a turn streams / a message is queued / an action is in
 *    flight, nothing in an unsupported chat (supervisor / coding), nothing on an
 *    unpersisted echo row.
 */

import { describe, expect, it } from 'vitest';
import {
  isPersistedMessageId,
  messageActionsFor,
  messageActionError,
  precedingUserMessageId,
  truncateAfterMessage,
  type MessageActionScope,
} from './message-actions';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER_SCOPE: MessageActionScope = { owner: true, canBranch: true, supportedChat: true, busy: false };
const row = (over: Partial<{ id: string; role: string; isLastRow: boolean; human: boolean }> = {}) => ({
  id: id(1), role: 'assistant', isLastRow: true, human: true, ...over,
});

describe('messageActionsFor — the visibility rules', () => {
  it('the LAST assistant reply offers Regenerate and Branch (never Edit)', () => {
    expect(messageActionsFor(row(), OWNER_SCOPE)).toEqual({ regenerate: true, edit: false, branch: true });
  });

  it('an OLDER assistant reply offers Branch only — Regenerate is the latest reply\'s alone', () => {
    expect(messageActionsFor(row({ isLastRow: false }), OWNER_SCOPE)).toEqual({ regenerate: false, edit: false, branch: true });
  });

  it('a reply to a machine wake (no human message behind it) is not regenerable', () => {
    expect(messageActionsFor(row({ human: false }), OWNER_SCOPE).regenerate).toBe(false);
  });

  it('user messages offer Edit and Branch (never Regenerate), even when they are the last row', () => {
    expect(messageActionsFor(row({ role: 'user', isLastRow: false }), OWNER_SCOPE)).toEqual({ regenerate: false, edit: true, branch: true });
    expect(messageActionsFor(row({ role: 'user', isLastRow: true }), OWNER_SCOPE)).toEqual({ regenerate: false, edit: true, branch: true });
  });

  it('a teammate\'s message (human: false) is never editable by the owner', () => {
    expect(messageActionsFor(row({ role: 'user', human: false }), OWNER_SCOPE).edit).toBe(false);
  });

  it('a non-owner viewer gets Branch only; a viewer who may not branch gets nothing extra', () => {
    const member = { ...OWNER_SCOPE, owner: false };
    expect(messageActionsFor(row(), member)).toEqual({ regenerate: false, edit: false, branch: true });
    expect(messageActionsFor(row({ role: 'user' }), member)).toEqual({ regenerate: false, edit: false, branch: true });
    expect(messageActionsFor(row(), { ...OWNER_SCOPE, canBranch: false })).toEqual({ regenerate: true, edit: false, branch: false });
  });

  it('hidden while streaming / queued / an action is in flight', () => {
    const busy = { ...OWNER_SCOPE, busy: true };
    expect(messageActionsFor(row(), busy)).toEqual({ regenerate: false, edit: false, branch: false });
    expect(messageActionsFor(row({ role: 'user' }), busy)).toEqual({ regenerate: false, edit: false, branch: false });
  });

  it('hidden in unsupported chats (supervisor chats, coding sessions)', () => {
    expect(messageActionsFor(row(), { ...OWNER_SCOPE, supportedChat: false })).toEqual({ regenerate: false, edit: false, branch: false });
  });

  it('hidden on rows with no server id (live / queued echoes)', () => {
    for (const echo of ['tmp-123', 'a-1700000000000', 'pending-abc', 'steer-1', 'm-3-x']) {
      expect(messageActionsFor(row({ id: echo }), OWNER_SCOPE)).toEqual({ regenerate: false, edit: false, branch: false });
    }
  });
});

describe('isPersistedMessageId', () => {
  it('accepts uuid row ids only', () => {
    expect(isPersistedMessageId(id(7))).toBe(true);
    expect(isPersistedMessageId('tmp-1')).toBe(false);
    expect(isPersistedMessageId(undefined)).toBe(false);
  });
});

describe('truncateAfterMessage — the transcript a rerun leaves', () => {
  const msgs = [
    { id: id(1), role: 'user', content: 'Plan a trip' },
    { id: id(2), role: 'assistant', content: 'Day 1' },
    { id: id(3), role: 'user', content: 'Add Sintra' },
    { id: id(4), role: 'assistant', content: 'Day 2' },
  ];

  it('keeps everything up to AND including the kept message, drops the rest', () => {
    expect(truncateAfterMessage(msgs, id(3))?.map((m) => m.id)).toEqual([id(1), id(2), id(3)]);
    expect(truncateAfterMessage(msgs, id(1))?.map((m) => m.id)).toEqual([id(1)]);
  });

  it('an edit replaces the kept message\'s text without mutating the input', () => {
    const out = truncateAfterMessage(msgs, id(3), 'Add two days in Sintra')!;
    expect(out[2]).toEqual({ id: id(3), role: 'user', content: 'Add two days in Sintra' });
    expect(msgs[2].content).toBe('Add Sintra');
  });

  it('null when the kept message is not loaded', () => {
    expect(truncateAfterMessage(msgs, id(9))).toBeNull();
  });
});

describe('precedingUserMessageId', () => {
  it('is the nearest user row before the reply', () => {
    const msgs = [{ id: 'u1', role: 'user' }, { id: 'a1', role: 'assistant' }, { id: 'a2', role: 'assistant' }];
    expect(precedingUserMessageId(msgs, 'a2')).toBe('u1');
    expect(precedingUserMessageId(msgs, 'u1')).toBeNull();
  });
});

describe('messageActionError', () => {
  it('shows the server\'s own sentence, else the fallback', () => {
    expect(messageActionError({ response: { data: { error: 'Only the latest reply can be regenerated' } } }, 'x')).toBe('Only the latest reply can be regenerated');
    expect(messageActionError(new Error('Network'), 'Could not regenerate that reply.')).toBe('Could not regenerate that reply.');
  });
});
