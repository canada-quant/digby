/**
 * StepCard render pins (ticket 9f94d009) — same react-dom/server idiom as
 * TaskCard.test.tsx (node-environment vitest, a localStorage shim for the store).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

import { StepCard } from './StepCard';
import { writeStepCard } from '@/lib/step-card-store';

const CARD = {
  title: 'Connect Slack', messageId: '11111111-1111-4111-8111-111111111111', createdAt: 1,
  steps: [{ text: 'Open settings', done: true }, { text: 'Paste the token', done: false }, { text: 'Return here', done: false }],
};

beforeEach(() => {
  const memory = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      get length() { return memory.size; },
      key: (i: number) => [...memory.keys()][i] ?? null,
      getItem: (k: string) => memory.get(k) ?? null,
      setItem: (k: string, v: string) => { memory.set(k, String(v)); },
      removeItem: (k: string) => { memory.delete(k); },
    },
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('StepCard', () => {
  it('renders the title, the steps with a checkbox each, "1 of 3 done" and the dismiss button', () => {
    writeStepCard('chat-1', CARD);
    const out = renderToStaticMarkup(createElement(StepCard, { chatId: 'chat-1' }));
    expect(out).toContain('data-step-card="11111111-1111-4111-8111-111111111111"');
    expect(out).toContain('Connect Slack');
    expect(out).toContain('1 of 3 done');
    expect(out).toContain('Open settings');
    expect(out).toContain('Paste the token');
    expect(out).toContain('type="checkbox"');
    expect(out.match(/type="checkbox"/g)).toHaveLength(3);
    expect(out).toContain('aria-label="Dismiss steps"');
    expect(out).toContain('aria-label="Steps Digby asked you to follow"');
  });

  it('renders nothing when the chat has no card', () => {
    expect(renderToStaticMarkup(createElement(StepCard, { chatId: 'chat-none' }))).toBe('');
  });
});
