/**
 * Per-conversation composer drafts (audit 2026-11-10, frontend-chat-ux #1).
 *
 * The bug: the composer's text lived only in ChatComposerTextarea's local
 * state, and the chat view is remounted on every chat switch (page.tsx's
 * `key={chatId…}`) and every route change — so "type a long message, click
 * another chat, come back" lost the text. The store is the module-level Map
 * the composer restores from on mount and writes to on unmount.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  HOME_DRAFT_KEY,
  __resetDraftsForTests,
  chatDraftKey,
  clearDraft,
  readDraft,
  writeDraft,
} from './draft-store';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

beforeEach(() => { __resetDraftsForTests(); });

describe('draft-store — store/restore per conversation', () => {
  it('restores what was written for the SAME chat', () => {
    writeDraft(chatDraftKey('chat-a'), 'half a thought');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('half a thought');
  });

  it('keeps chats isolated: switching to B and back restores A, not B', () => {
    writeDraft(chatDraftKey('chat-a'), 'draft A');
    writeDraft(chatDraftKey('chat-b'), 'draft B');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('draft A');
    expect(readDraft(chatDraftKey('chat-b'))).toBe('draft B');
    expect(readDraft(chatDraftKey('chat-c'))).toBe('');
  });

  it('keys the home composer separately from every chat', () => {
    writeDraft(HOME_DRAFT_KEY, 'home draft');
    writeDraft(chatDraftKey('chat-a'), 'chat draft');
    expect(readDraft(HOME_DRAFT_KEY)).toBe('home draft');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('chat draft');
    expect(HOME_DRAFT_KEY).not.toBe(chatDraftKey('chat-a'));
  });

  it('a guest session gets its own slot; a chatless fallback with no id gets none', () => {
    expect(chatDraftKey(null, 'guest-session-1')).toBe('guest:guest-session-1');
    expect(chatDraftKey('chat-a', 'guest-session-1')).toBe('chat:chat-a');
    expect(chatDraftKey(null, null)).toBeNull();
    writeDraft(chatDraftKey(null, null), 'unreachable');
    expect(readDraft(chatDraftKey(null, null))).toBe('');
  });

  it('empty / whitespace-only text clears the slot (nothing worth restoring)', () => {
    writeDraft(chatDraftKey('chat-a'), 'text');
    writeDraft(chatDraftKey('chat-a'), '   \n\t ');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('');
    writeDraft(chatDraftKey('chat-a'), 'again');
    writeDraft(chatDraftKey('chat-a'), '');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('');
  });

  it('clearDraft drops the slot — a sent message must not come back', () => {
    writeDraft(chatDraftKey('chat-a'), 'sent text');
    clearDraft(chatDraftKey('chat-a'));
    expect(readDraft(chatDraftKey('chat-a'))).toBe('');
  });
});

describe('draft-store — composer + page wiring (source pins)', () => {
  const TEXTAREA = read('../app/crossmodel/components/ChatComposerTextarea.tsx');
  const COMPOSER = read('../app/crossmodel/components/ChatComposer.tsx');
  const VIEW = read('../app/crossmodel/components/CodeSessionView.tsx');
  const PAGE = read('../app/crossmodel/page.tsx');

  it('the textarea restores on mount, persists on unmount, and clears on send', () => {
    expect(TEXTAREA).toContain("import { clearDraft, readDraft, writeDraft } from '@/lib/draft-store';");
    expect(TEXTAREA).toContain('const stored = readDraft(draftKey);');
    expect(TEXTAREA).toContain('writeDraft(draftKey, textRef.current);');
    expect(TEXTAREA).toContain('clear: () => { apply(\'\'); clearDraft(draftKeyRef.current); }');
  });

  it('the key is threaded page → view → composer → textarea', () => {
    expect(COMPOSER).toContain('draftKey?: string;');
    expect(COMPOSER).toContain('draftKey={draftKey}');
    expect(VIEW).toContain('draftKey?: string;');
    expect(VIEW).toContain('draftKey={draftKey}');
    // The chat view is keyed by chatId in page.tsx; its draft slot must be
    // keyed by the SAME conversation, not by the shared pathname.
    expect(PAGE).toContain('draftKey={chatDraftKey(codeChatId, chatlessActive?.guest ? activeGuestId : null) ?? undefined}');
    expect(PAGE).toContain('draftKey={HOME_DRAFT_KEY}');
  });
});
