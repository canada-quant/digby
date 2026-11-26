// @vitest-environment jsdom
/**
 * CHAT-11 — a chat started with an assistant: the EMPTY CHAT greets with the
 * assistant's avatar, name, description and starters (one click sends one;
 * disabled for a member watching someone else's chat), and the CHAT HEADER
 * shows the assistant as a quiet chip. The chat read's `assistant` summary is
 * validated before use (absent or malformed ⇒ a normal chat).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';
import { AssistantEmptyState, chatAssistantFrom } from './assistant-empty-state';
import FloatingChrome from './FloatingChrome';
import { enCA } from '@/lib/i18n/catalogs/en-CA';

let host: HTMLDivElement;
let root: Root;
async function render(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

const A = { id: 'a1', name: 'Tax helper', emoji: '🧾', description: 'Answers tax questions', starters: ['What can I deduct?', 'Explain my bracket'] };

describe('chatAssistantFrom', () => {
  it('reads the access-checked summary a chat read carries; anything else is a normal chat', () => {
    expect(chatAssistantFrom({ assistant: A })).toEqual(A);
    expect(chatAssistantFrom({ assistant: null })).toBeNull();
    expect(chatAssistantFrom({})).toBeNull();
    expect(chatAssistantFrom(null)).toBeNull();
    expect(chatAssistantFrom({ assistant: { id: 'a1', name: '   ' } })).toBeNull();
    expect(chatAssistantFrom({ assistant: { id: 'a1', name: 'X', emoji: '', starters: ['ok', 3, '', 'two', 'three', 'four', 'five'] } }))
      .toEqual({ id: 'a1', name: 'X', emoji: null, description: '', starters: ['ok', 'two', 'three', 'four'] });
  });
});

describe('AssistantEmptyState', () => {
  it('shows the avatar, name, description and the starters; a click sends that starter', async () => {
    const onStarter = vi.fn();
    await render(createElement(AssistantEmptyState, { assistant: A, onStarter }));
    expect(host.textContent).toContain('🧾');
    expect(host.textContent).toContain('Tax helper');
    expect(host.textContent).toContain('Answers tax questions');
    const list = host.querySelector('ul[aria-label="Conversation starters for Tax helper"]')!;
    const buttons = Array.from(list.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual(['What can I deduct?', 'Explain my bracket']);
    await act(async () => { buttons[1].dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onStarter).toHaveBeenCalledWith('Explain my bracket');
  });

  it('starters are disabled for a member watching someone else\'s chat; no starters ⇒ no list', async () => {
    await render(createElement(AssistantEmptyState, { assistant: A, onStarter: vi.fn(), disabled: true }));
    expect(Array.from(host.querySelectorAll('button')).every((b) => b.disabled)).toBe(true);
    act(() => root.unmount());
    host.remove();
    await render(createElement(AssistantEmptyState, { assistant: { ...A, starters: [] }, onStarter: vi.fn() }));
    expect(host.querySelector('ul')).toBeNull();
  });
});

describe('the chat header', () => {
  const base = { isLoggedIn: true, sidebarOpen: true, onToggleSidebar: () => {}, onNewChat: () => {} };

  it('shows the assistant chip beside the title in a chat — never on the home screen', async () => {
    await render(createElement(FloatingChrome, { ...base, chatTitle: 'Deductions', assistant: { name: 'Tax helper', emoji: '🧾' } }));
    const chip = host.querySelector('[data-testid="chat-assistant-badge"]')!;
    expect(chip.textContent).toContain('Tax helper');
    expect(chip.textContent).toContain('🧾');
    expect(chip.getAttribute('title')).toBe('Template: Tax helper'); // F1: users see templates, never assistants
    act(() => root.unmount());
    host.remove();
    await render(createElement(FloatingChrome, { ...base, chatTitle: null, assistant: { name: 'Tax helper', emoji: '🧾' } }));
    expect(host.querySelector('[data-testid="chat-assistant-badge"]')).toBeNull();
  });

  it('no assistant ⇒ no chip', async () => {
    await render(createElement(FloatingChrome, { ...base, chatTitle: 'Deductions' }));
    expect(host.querySelector('[data-testid="chat-assistant-badge"]')).toBeNull();
  });
});

describe('wiring (source-level)', () => {
  const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
  it('the chat view renders the assistant empty state from its chat read and reports the chip to the host', () => {
    const view = read('./CodeSessionView.tsx');
    expect(view).toContain("import { AssistantEmptyState, chatAssistantFrom, type ChatAssistantInfo } from './assistant-empty-state';");
    expect(view).toMatch(/plain && chatAssistant \? \(/);
    expect(view).toContain('onStarter={(text) => { void send(text); }}');
    expect(view).toContain('onAssistantChangeRef.current?.(chatId, a ? { name: a.name, emoji: a.emoji } : null);');
    const page = read('../page.tsx');
    expect(page).toContain('onAssistantChange={handleChatAssistant}');
    expect(page).toContain('assistant={codeChatId ? chatAssistants[codeChatId] ?? null : null}');
    // F1 (owner 2026-11-22, "everything is a chat"): no Assistants rail entry — templates start from the new-chat flow.
    expect(page).not.toContain("router.push('/assistants')");
    expect((enCA.nav as Record<string, unknown>).assistants).toBeUndefined();
  });
});
