// @vitest-environment jsdom
/**
 * Step card hooks (ticket 9f94d009) — mounted behaviour.
 *
 * Owner reactivity (reviewer finding 1): the card store is keyed by the draft
 * store's owner, so a mounted <StepCard> and the resume pill must clear the
 * outgoing account's card at the owner transition and read the new one.
 * Dismissal (finding 5): the newest answer with steps is authoritative — once
 * dismissed, an older answer is not re-pinned.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { StepCard } from '@/app/digby/components/StepCard';
import { StepCardResumePill, isStepCardPillHiddenPath } from '@/app/digby/components/StepCardResumePill';
import { __resetDraftsForTests, setDraftOwner } from './draft-store';
import { dismissStepCard, readStepCard, writeStepCard } from './step-card-store';
import { useLatestStepCard } from './use-step-card';
import type { CodingMessage } from './api/coding';

let mockPathname = '/account';
vi.mock('next/navigation', () => ({ usePathname: () => mockPathname }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => createElement('a', { href }, children) }));

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const card = (messageId: string, title: string) => ({
  title, messageId, createdAt: 1, steps: [{ text: 'Open settings', done: false }, { text: 'Paste token', done: false }],
});
const msg = (id: string, content: string): CodingMessage => ({ id, role: 'assistant', content } as unknown as CodingMessage);
const WITH_STEPS = 'Open the settings, then:\n1. Open settings\n2. Paste token';

let roots: Root[];
function mount(el: React.ReactElement): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => { root.render(el); });
  return host;
}

beforeEach(() => {
  mockPathname = '/account';
  __resetDraftsForTests();
  localStorage.clear();
  roots = [];
});

afterEach(() => {
  for (const root of roots) act(() => { root.unmount(); });
  localStorage.clear();
  __resetDraftsForTests();
});

describe('StepCard owner reactivity', () => {
  it('clears the previous account\'s card when the owner changes and shows the new account\'s', () => {
    setDraftOwner('user-a');
    writeStepCard('c1', card(ID_A, 'Account A steps'));
    const host = mount(createElement(StepCard, { chatId: 'c1' }));
    expect(host.textContent).toContain('Account A steps');

    act(() => { setDraftOwner('user-b'); });
    expect(host.textContent).toBe('');

    act(() => { writeStepCard('c1', card(ID_B, 'Account B steps')); });
    expect(host.textContent).toContain('Account B steps');
    expect(host.textContent).not.toContain('Account A steps');
  });

  it('the resume pill also clears at the owner transition and re-reads under the new owner', () => {
    setDraftOwner('user-a');
    writeStepCard('c1', card(ID_A, 'Account A steps'));
    const host = mount(createElement(StepCardResumePill));
    expect(host.textContent).toContain('Account A steps');

    act(() => { setDraftOwner('user-b'); });
    expect(host.textContent).toBe('');

    act(() => { writeStepCard('c2', card(ID_B, 'Account B steps')); });
    expect(host.textContent).toContain('Account B steps');
  });
});

describe('StepCardResumePill route visibility, label cleanup, and dismiss (ticket c87e9d37)', () => {
  it('hides on `/` (public chat workspace) and internal/auth/shared routes, shows on non-chat app routes', () => {
    for (const hidden of ['/', '/digby', '/digby/account', '/crossmodel', '/crossmodel/account', '/shared/chat/tok', '/login', '/forgot-password', '/reset-password', '/verify-email', null, '']) {
      expect(isStepCardPillHiddenPath(hidden), `expected hidden for ${String(hidden)}`).toBe(true);
    }
    for (const shown of ['/account', '/projects/p1', '/management', '/notes', '/files', '/help/chat-capabilities']) {
      expect(isStepCardPillHiddenPath(shown), `expected shown for ${shown}`).toBe(false);
    }
  });

  it('never renders on `/` even when a chat has an active step card (prevents blocking sidebar username & composer)', () => {
    mockPathname = '/';
    setDraftOwner('user-a');
    writeStepCard('c1', card(ID_A, '## What are the most recent System updates'));
    const host = mount(createElement(StepCardResumePill));
    expect(host.textContent).toBe('');
    expect(host.querySelector('[data-step-card-resume]')).toBeNull();
  });

  it('strips raw markdown heading markers on non-chat routes and dismisses directly from the pill × button', () => {
    mockPathname = '/account';
    setDraftOwner('user-a');
    writeStepCard('c1', card(ID_A, '## What are the most recent System updates'));
    const host = mount(createElement(StepCardResumePill));
    expect(host.textContent).toContain('What are the most recent System updates');
    expect(host.textContent).not.toContain('## ');

    const dismissBtn = host.querySelector('[data-step-card-resume-dismiss]') as HTMLButtonElement | null;
    expect(dismissBtn).not.toBeNull();
    act(() => { dismissBtn!.click(); });

    expect(host.textContent).toBe('');
    expect(readStepCard('c1')).toBeNull();
  });
});

describe('useLatestStepCard dismissal and gating', () => {
  function Probe({ messages, enabled, complete }: { messages: CodingMessage[]; enabled?: boolean; complete?: boolean }) {
    const card = useLatestStepCard(messages, 'c1', false, enabled, complete);
    return createElement('span', null, card ? card.messageId : 'none');
  }

  it('a dismissed newest answer is authoritative: the older answer with steps is not re-pinned', () => {
    const messages = [msg(ID_A, WITH_STEPS), msg(ID_B, WITH_STEPS)];
    const host = mount(createElement(Probe, { messages }));
    expect(host.textContent).toBe(ID_B);

    act(() => { dismissStepCard('c1'); });
    expect(host.textContent).toBe('none');
    act(() => { roots[0].unmount(); roots = []; });
    mount(createElement(Probe, { messages }));
    expect(readStepCard('c1')).toBeNull();
    expect(document.body.textContent).not.toContain(ID_A);
  });

  it('writes nothing when not eligible (enabled=false)', () => {
    mount(createElement(Probe, { messages: [msg(ID_A, WITH_STEPS)], enabled: false }));
    expect(readStepCard('c1')).toBeNull();
  });

  it('clears a stored card whose backing message is loaded but no longer qualifies (ticket 9c9de74c)', () => {
    // A card was pinned by an earlier detector; the same message is still in
    // the transcript but no longer yields steps (diagnostic list, edited row).
    writeStepCard('c1', { ...card(ID_A, 'The indexer itself is fine'), createdAt: 1 });
    const host = mount(createElement(Probe, { messages: [msg(ID_A, 'Most likely causes, in order:\n1. Open System Settings → Keyboard\n2. Quit SpotlightAgent')] }));
    expect(readStepCard('c1')).toBeNull();
    expect(host.textContent).toBe('none');
  });

  it('keeps a stored card whose backing message is not in the loaded window (older page)', () => {
    writeStepCard('c1', { ...card(ID_A, 'Older steps'), createdAt: 1 });
    const host = mount(createElement(Probe, { messages: [msg(ID_B, 'Plain answer with no list.')] }));
    expect(readStepCard('c1')?.messageId).toBe(ID_A);
    expect(host.textContent).toBe(ID_A);
  });

  it('expires a stored card whose backing message is gone once the whole transcript is loaded', () => {
    writeStepCard('c1', { ...card(ID_A, 'Older steps'), createdAt: 1 });
    const host = mount(createElement(Probe, { messages: [msg(ID_B, 'Plain answer with no list.')], complete: true }));
    expect(readStepCard('c1')).toBeNull();
    expect(host.textContent).toBe('none');
  });
});
