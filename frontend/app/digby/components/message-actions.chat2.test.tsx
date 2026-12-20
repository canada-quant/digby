// @vitest-environment jsdom
/**
 * CHAT-2 message actions, RENDERED into a real DOM (jsdom, real React):
 *  - the reply action row draws Regenerate / Branch only when the view passes
 *    their handlers (the view passes them per lib/message-actions.ts), and a
 *    click calls exactly that handler;
 *  - the user-message actions draw Edit / Branch the same way, and nothing at
 *    all when neither is offered;
 *  - the inline editor: Send (and ⌘/Ctrl+Enter) submits the TRIMMED text,
 *    Cancel (and Escape) closes without submitting, an empty text or an
 *    in-flight request disables Send;
 *  - source pins: the transcript wires the actions through messageActionsFor
 *    with the streaming/queued/in-flight latch, offers Retry only where
 *    Regenerate is not offered, and re-runs through the composer's stream.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act, type ReactElement } from 'react';
import { readFileSync } from 'fs';
import path from 'path';
import { PlainMessageActions, UserMessageActions, UserMessageEditor } from './code-transcript';

// Under jsdom, fileURLToPath(import.meta.url) throws (not a file: URL) — resolve from this file's directory.
const VIEW = readFileSync(path.resolve(__dirname, 'CodeSessionView.tsx'), 'utf8');

let host: HTMLDivElement;
let root: Root;

async function mount(el: ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
}
const q = (sel: string) => host.querySelector(sel) as HTMLElement | null;
async function click(el: HTMLElement | null) {
  await act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}
async function key(el: HTMLElement, k: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) {
  await act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...mods })); });
}
async function type(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe('reply action row (PlainMessageActions)', () => {
  it('draws Regenerate and Branch when offered, and each click calls its own handler', async () => {
    const onRegenerate = vi.fn();
    const onBranch = vi.fn();
    await mount(createElement(PlainMessageActions, { content: 'Answer', chatId: 'chat-1', onRegenerate, onBranch }));
    expect(q('[aria-label="Regenerate"]')).not.toBeNull();
    expect(q('[aria-label="Branch from here"]')).not.toBeNull();
    await click(q('[data-msg-action="regenerate"]'));
    expect(onRegenerate).toHaveBeenCalledTimes(1);
    expect(onBranch).not.toHaveBeenCalled();
    await click(q('[data-msg-action="branch"]'));
    expect(onBranch).toHaveBeenCalledTimes(1);
  });

  it('draws neither when the view does not offer them (older reply / member / streaming): Copy, Read aloud and Report issue remain', async () => {
    await mount(createElement(PlainMessageActions, { content: 'Answer', chatId: 'chat-1' }));
    expect(q('[aria-label="Regenerate"]')).toBeNull();
    expect(q('[aria-label="Branch from here"]')).toBeNull();
    expect(q('[aria-label="Copy"]')).not.toBeNull();
    expect(q('[aria-label="Read aloud"]')).not.toBeNull();
    expect(q('[aria-label="Report issue"]')).not.toBeNull();
  });

  it('a kid row can still carry no actions beyond Copy + Read aloud (the view never offers them to kids)', async () => {
    await mount(createElement(PlainMessageActions, { content: 'Answer', chatId: 'chat-1', isKid: true }));
    expect(q('[data-msg-action]')).toBeNull();
  });
});

describe('user-message actions (UserMessageActions)', () => {
  it('Edit and Branch render when offered and call their handlers', async () => {
    const onEdit = vi.fn();
    const onBranch = vi.fn();
    await mount(createElement(UserMessageActions, { onEdit, onBranch }));
    await click(q('[data-msg-action="edit"]'));
    await click(q('[data-msg-action="branch"]'));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onBranch).toHaveBeenCalledTimes(1);
  });

  it('Branch alone for a non-owner viewer', async () => {
    await mount(createElement(UserMessageActions, { onBranch: vi.fn() }));
    expect(q('[data-msg-action="edit"]')).toBeNull();
    expect(q('[data-msg-action="branch"]')).not.toBeNull();
  });

  it('renders nothing when no action is offered (e.g. while streaming)', async () => {
    await mount(createElement(UserMessageActions, {}));
    expect(q('[data-user-msg-actions]')).toBeNull();
    expect(host.innerHTML).toBe('');
  });

  it('is touch-visible and pointer hover-revealed (the audit 2026-09-15 idiom)', async () => {
    await mount(createElement(UserMessageActions, { onEdit: vi.fn() }));
    expect(q('[data-user-msg-actions]')!.className).toContain('md:opacity-0 md:group-hover/msg:opacity-100 md:focus-within:opacity-100');
  });
});

describe('inline editor (UserMessageEditor)', () => {
  const editor = () => q('textarea[aria-label="Edit your message"]') as HTMLTextAreaElement;
  const sendBtn = () => q('[data-editor-action="submit"]') as HTMLButtonElement;

  it('opens prefilled with the message; Send submits the TRIMMED text', async () => {
    const onSubmit = vi.fn();
    await mount(createElement(UserMessageEditor, { initialContent: 'Add a day in Sintra', onSubmit, onCancel: vi.fn() }));
    expect(editor().value).toBe('Add a day in Sintra');
    await type(editor(), '  Add two days in Sintra \n');
    await click(sendBtn());
    expect(onSubmit).toHaveBeenCalledWith('Add two days in Sintra');
  });

  it('Ctrl/⌘+Enter submits; a bare Enter inserts a newline (does not submit)', async () => {
    const onSubmit = vi.fn();
    await mount(createElement(UserMessageEditor, { initialContent: 'hello', onSubmit, onCancel: vi.fn() }));
    await key(editor(), 'Enter');
    expect(onSubmit).not.toHaveBeenCalled();
    await key(editor(), 'Enter', { ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledWith('hello');
    await key(editor(), 'Enter', { metaKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it('Cancel and Escape close without submitting', async () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    await mount(createElement(UserMessageEditor, { initialContent: 'hello', onSubmit, onCancel }));
    await click(q('[data-editor-action="cancel"]'));
    await key(editor(), 'Escape');
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('Send is disabled for an empty text and while the request is in flight', async () => {
    const onSubmit = vi.fn();
    await mount(createElement(UserMessageEditor, { initialContent: 'hello', onSubmit, onCancel: vi.fn() }));
    await type(editor(), '   ');
    expect(sendBtn().disabled).toBe(true);
    await key(editor(), 'Enter', { ctrlKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => { root.render(createElement(UserMessageEditor, { initialContent: 'hello', onSubmit, onCancel: vi.fn(), busy: true })); });
    expect(sendBtn().disabled).toBe(true);
    expect(sendBtn().textContent).toBe('Sending…');
  });
});

describe('source pins — the transcript wiring (CodeSessionView)', () => {
  it('actions go through messageActionsFor with the streaming / queued / in-flight latch', () => {
    expect(VIEW).toContain('busy: live.running || queuedEchoes.length > 0 || messageActionBusy,');
    expect(VIEW).toContain('supportedChat: !!plain && plainLoaded && !supervisorChat,');
    expect(VIEW).toContain('owner: !!plain && !plain.guest && !isKid && !!chatId && plain.ownChatId === chatId,');
    expect(VIEW).toContain("messageActionsFor({ id: m.id, role: 'assistant', isLastRow: m.id === lastRowId, human: !!retryText }, actionScope)");
    expect(VIEW).toContain("{ id: m.id, role: 'user', isLastRow: m.id === lastRowId, human: !isPlainTeammateMessage(m.plainMeta, plain?.viewerId) }");
  });

  it('Retry ("ask again") is offered only where Regenerate is not', () => {
    expect(VIEW).toContain('onRetry={!acts.regenerate && retryText && !live.running && !memberViewOnly ? () => void send(retryText) : undefined}');
    expect(VIEW).toContain("onRegenerate={acts.regenerate ? () => void startRerun('regenerate', m.id) : undefined}");
  });

  it('a rerun opens the composer\'s own stream with the minted token, and an error frame re-reads the transcript', () => {
    expect(VIEW).toContain('const url = await buildPlainTokenStreamUrl(token.streamToken);');
    expect(VIEW).toContain("if (!opts?.attach && sid && rerunInFlightRef.current === sid) { rerunInFlightRef.current = null; void reloadPlain(sid); }");
  });

  it('the edit UI replaces the bubble and submits through startRerun(\'edit\')', () => {
    expect(VIEW).toContain("onSubmit={(text) => void startRerun('edit', m.id, text)}");
    expect(VIEW).toContain('onCancel={() => setEditingMessageId(null)}');
  });
});
