/**
 * ClarifyingQaCard — SSR, i18n (`en-CA` & `fr-CA`), structured multi-question,
 * recommended defaults, countdown tone, and zero-blur CSS pins.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement, type ReactElement } from 'react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useServerInsertedHTML: vi.fn(),
}));

import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { PendingQuestion } from '@/lib/ask-user-question';
import { ClarifyingQaCard, fmtQuestionCountdown } from './ClarifyingQaCard';

const renderHtml = (el: ReactElement) => renderToStaticMarkup(el);

const renderInLocale = (locale: 'en-CA' | 'fr-CA', el: ReactElement) =>
  renderHtml(
    createElement(LocaleProvider, { locale, messages: localeMessages(locale, ['chat']), children: el }),
  );

describe('ClarifyingQaCard', () => {
  const SRC = readFileSync(new URL('./ClarifyingQaCard.tsx', import.meta.url), 'utf8');

  it('uses zero filter: blur() CSS and locks countdown digits with tabular-nums', () => {
    expect(SRC).not.toMatch(/filter\s*:\s*blur/i);
    expect(SRC).toContain('min-w-[3.2ch]');
    expect(SRC).toContain('tabular-nums');
    expect(SRC).not.toMatch(/amber|red-\d/);
  });

  it('renders a legacy single-question card with markdown, quiet countdown, and localized controls', () => {
    const q: PendingQuestion = {
      questionId: 'q-single',
      question: 'Which **format** should I produce?',
      options: ['PDF', 'Slides'],
      optionDetails: [
        { label: 'PDF', description: 'Print-ready US Letter layout', recommended: true },
        { label: 'Slides', description: '16:9 widescreen deck' },
      ],
    };

    const enHtml = renderInLocale('en-CA', createElement(ClarifyingQaCard, {
      question: q,
      remainMs: 120_000,
      onSubmit: vi.fn(),
    }));
    expect(enHtml).toContain('data-question-card');
    expect(enHtml).toContain('Digby needs your input');
    expect(enHtml).toMatch(/<strong[^>]*>format<\/strong>/);
    expect(enHtml).toContain('Recommended');
    expect(enHtml).toContain('Print-ready US Letter layout');
    expect(enHtml).toContain('Answers close in 2:00');
    expect(enHtml).toContain('text-ink-3');

    const urgentHtml = renderInLocale('en-CA', createElement(ClarifyingQaCard, {
      question: q,
      remainMs: 45_000,
      onSubmit: vi.fn(),
    }));
    expect(urgentHtml).toContain('Closing in 0:45');
    expect(urgentHtml).toContain('text-destructive');

    const frHtml = renderInLocale('fr-CA', createElement(ClarifyingQaCard, {
      question: q,
      remainMs: 120_000,
      onSubmit: vi.fn(),
    }));
    expect(frHtml).toContain('Digby a besoin de votre réponse');
    expect(frHtml).toContain('Recommandé');
    expect(frHtml).toContain('Fermeture des réponses dans 2:00');
    expect(frHtml).not.toContain('Digby needs your input');
  });

  it('renders a multi-question batched card with step pills, headers, recommended defaults, and batch submit', () => {
    const q: PendingQuestion = {
      questionId: 'q-batch',
      question: 'Pick event poster details',
      options: ['Editorial', 'Playful'],
      questions: [
        {
          id: 'style',
          header: 'Style',
          question: 'Which visual style?',
          options: ['Editorial', 'Playful'],
          optionDetails: [
            { label: 'Editorial', description: 'Clean Swiss typography', recommended: true },
            { label: 'Playful', description: 'Bold illustrations' },
          ],
        },
        {
          id: 'channels',
          header: 'Channels',
          question: 'Where will you share it?',
          options: ['Print', 'Instagram', 'Web'],
          multiSelect: true,
          optionDetails: [
            { label: 'Print', recommended: true },
            { label: 'Instagram' },
            { label: 'Web' },
          ],
        },
      ],
    };

    const enHtml = renderInLocale('en-CA', createElement(ClarifyingQaCard, {
      question: q,
      remainMs: 300_000,
      onSubmit: vi.fn(),
    }));
    expect(enHtml).toContain('data-question-batch');
    expect(enHtml).toContain('Question 1 of 2');
    expect(enHtml).toContain('Question 2 of 2');
    expect(enHtml).toContain('Style');
    expect(enHtml).toContain('Channels');
    expect(enHtml).toContain('data-use-defaults');
    expect(enHtml).toContain('Use recommended defaults');
    expect(enHtml).toContain('data-submit-batch');
    expect(enHtml).toContain('Send answers');
    expect(enHtml).not.toContain('Send 1 answer');

    const frHtml = renderInLocale('fr-CA', createElement(ClarifyingQaCard, {
      question: q,
      remainMs: 300_000,
      onSubmit: vi.fn(),
    }));
    expect(frHtml).toContain('Question 1 sur 2');
    expect(frHtml).toContain('Question 2 sur 2');
    expect(frHtml).toContain('Utiliser les choix recommandés');
    expect(frHtml).toContain('Envoyer les réponses');
    expect(frHtml).not.toContain('Envoyer 1 réponse');
  });

  it('omits the defaults shortcut when any batched question lacks a recommended option, and renders expired state', () => {
    const q: PendingQuestion = {
      questionId: 'q-partial-rec',
      question: 'Two quick questions',
      options: ['A', 'B'],
      questions: [
        { id: 'one', question: 'First?', options: ['A', 'B'], optionDetails: [{ label: 'A', recommended: true }, { label: 'B' }] },
        { id: 'two', question: 'Second?', options: ['X', 'Y'] },
      ],
    };
    const html = renderInLocale('en-CA', createElement(ClarifyingQaCard, {
      question: q,
      remainMs: 120_000,
      onSubmit: vi.fn(),
    }));
    expect(html).not.toContain('data-use-defaults');

    const expiredHtml = renderInLocale('en-CA', createElement(ClarifyingQaCard, {
      question: q,
      remainMs: 0,
      onSubmit: vi.fn(),
    }));
    expect(expiredHtml).toContain('This question closed before an answer arrived.');
  });

  it('formats countdowns cleanly across seconds, minutes, and hours', () => {
    expect(fmtQuestionCountdown(45_000)).toBe('0:45');
    expect(fmtQuestionCountdown(125_000)).toBe('2:05');
    expect(fmtQuestionCountdown(3_840_000)).toBe('1h 04m');
  });

  it('keys state-reset useEffect strictly on question.questionId and uses max-h-[45vh] scrollbar-stable', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(new URL('./ClarifyingQaCard.tsx', import.meta.url), 'utf8');
    expect(src).toContain('}, [question.questionId]);');
    expect(src).not.toContain('[question.questionId, batchItems]');
    expect(src).toContain('max-h-[45vh] divide-y divide-line/60 overflow-y-auto scrollbar-stable');
    expect(src).toContain('max-h-[45vh] overflow-y-auto scrollbar-stable px-4 pb-1');
  });
});
