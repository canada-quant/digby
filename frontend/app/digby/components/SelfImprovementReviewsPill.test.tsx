// @vitest-environment jsdom
/**
 * SelfImprovementReviewsPill + parseSelfImprovementReviews tests.
 * Pins: empty/kid suppression, single-review inline disclosure, multi-review
 * collapsed-by-default ("2 self-improvement reviews") rhythm, expanded skill
 * links (`/account?tab=skills`), 1-click Undo spinner → Reverted + toast,
 * readOnly gating, zero raw UUID/hash leaks, Frontier semantic tokens only,
 * CodeSessionView wiring, and fr-CA locale parity.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({
  rollbackRevision: vi.fn(),
  patchLearning: vi.fn(),
}));
vi.mock('@/lib/api/skills', async (orig) => {
  const real = await orig<typeof import('@/lib/api/skills')>();
  return {
    ...real,
    skillsApi: {
      ...real.skillsApi,
      rollbackRevision: api.rollbackRevision,
    },
  };
});
vi.mock('@/lib/api/memory-studio', async (orig) => {
  const real = await orig<typeof import('@/lib/api/memory-studio')>();
  return {
    ...real,
    memoryStudioApi: {
      ...real.memoryStudioApi,
      patchLearning: api.patchLearning,
    },
  };
});

const mockToast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useServerInsertedHTML: () => {},
}));

import {
  parseSelfImprovementReviews,
  type SelfImprovementReviewEntry,
} from '@/lib/api/skills';
import { SelfImprovementReviewsPill } from './SelfImprovementReviewsPill';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AnyLocale } from '@/lib/i18n/config';

const REV_ID_1 = '11111111-1111-4111-8111-111111111111';
const REV_ID_2 = '22222222-2222-4222-8222-222222222222';
const SKILL_ID = '33333333-3333-4333-8333-333333333333';
const REVIEW_UUID_1 = '44444444-4444-4444-8444-444444444444';
const REVIEW_UUID_2 = '55555555-5555-4555-8555-555555555555';

const REVIEW_1: SelfImprovementReviewEntry = {
  id: REVIEW_UUID_1,
  at: '2026-12-20T12:00:00.000Z',
  actions: [
    { kind: 'user_profile', label: 'User profile updated' },
    { kind: 'memory', label: 'Memory updated' },
  ],
};

const REVIEW_2: SelfImprovementReviewEntry = {
  id: REVIEW_UUID_2,
  at: '2026-12-20T12:05:00.000Z',
  actions: [
    {
      kind: 'skill_patched',
      label: "Skill 'search-arbitrage' patched",
      skillName: 'search-arbitrage',
      skillId: SKILL_ID,
      revId: REV_ID_1,
      reason: 'Added launch guardrails from campaign findings',
    },
    {
      kind: 'skill_reference_patched',
      label: "Skill 'search-arbitrage' patched (references/new-campaign-launch.md)",
      skillName: 'search-arbitrage',
      skillId: SKILL_ID,
      referencePath: 'references/new-campaign-launch.md',
      revId: REV_ID_2,
    },
  ],
};

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(
  props: Parameters<typeof SelfImprovementReviewsPill>[0],
  locale?: AnyLocale,
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const el: ReactElement = createElement(SelfImprovementReviewsPill, props);
  await act(async () => {
    root.render(
      locale
        ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el)
        : el,
    );
  });
  await flush();
}

const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as T | null;

async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => {
    (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.rollbackRevision.mockReset();
  api.patchLearning.mockReset();
  mockToast.success.mockReset();
  mockToast.error.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe('parseSelfImprovementReviews', () => {
  it('parses valid entries from metadata or raw arrays and drops malformed items', () => {
    expect(parseSelfImprovementReviews(null)).toEqual([]);
    expect(parseSelfImprovementReviews(undefined)).toEqual([]);
    expect(parseSelfImprovementReviews({})).toEqual([]);
    expect(parseSelfImprovementReviews({ selfImprovementReviews: 'bad' })).toEqual([]);

    const parsed = parseSelfImprovementReviews({
      selfImprovementReviews: [
        null,
        { id: '', at: '2026-12-20T00:00:00Z', actions: [{ kind: 'memory', label: 'x' }] },
        { id: 'r-no-valid-actions', at: '2026-12-20T00:00:00Z', actions: [{ kind: 'bogus_kind', label: 'x' }] },
        {
          id: '  r-ok  ',
          at: '2026-12-20T12:00:00Z',
          actions: [
            { kind: 'invalid', label: 'ignored' },
            { kind: 'memory', label: '  ' },
            {
              kind: 'skill_patched',
              label: "  Skill 'search-arbitrage' patched  ",
              skillName: ' search-arbitrage ',
              skillId: SKILL_ID,
              revId: REV_ID_1,
              reason: ' Tightened steps ',
            },
          ],
        },
      ],
    });

    expect(parsed).toEqual([
      {
        id: 'r-ok',
        at: '2026-12-20T12:00:00Z',
        actions: [
          {
            kind: 'skill_patched',
            label: "Skill 'search-arbitrage' patched",
            skillName: 'search-arbitrage',
            skillId: SKILL_ID,
            revId: REV_ID_1,
            reason: 'Tightened steps',
          },
        ],
      },
    ]);
  });
});

describe('SelfImprovementReviewsPill', () => {
  it('renders nothing for empty reviews or kid accounts', async () => {
    await mount({ reviews: [] });
    expect(host.innerHTML).toBe('');
    act(() => root.unmount());
    host.remove();

    await mount({ reviews: [REVIEW_1], isKid: true });
    expect(host.innerHTML).toBe('');
  });

  it('single review shows understated inline summary and expands to details, links, and Undo', async () => {
    await mount({ reviews: [REVIEW_2] });

    const toggle = $('[data-self-improvement-toggle]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Self-improvement review');
    expect(toggle.textContent).toContain("Skill 'search-arbitrage' patched");
    expect(toggle.textContent).toContain('references/new-campaign-launch.md');
    expect($('[data-self-improvement-details]')).toBeNull();

    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const details = $('[data-self-improvement-details]')!;
    expect(details.textContent).toContain('Added launch guardrails from campaign findings');
    expect($('[data-self-improvement-skill-link="search-arbitrage"]')?.getAttribute('href')).toBe('/account?tab=skills');
    expect($('[data-self-improvement-manage-skills]')?.getAttribute('href')).toBe('/account?tab=skills');
    expect(host.querySelectorAll('[data-self-improvement-undo]').length).toBe(2);

    // Zero raw UUIDs leaked into visible text
    expect(host.textContent).not.toContain(REV_ID_1);
    expect(host.textContent).not.toContain(SKILL_ID);
    expect(host.textContent).not.toContain(REVIEW_UUID_2);
  });

  it('multiple reviews start collapsed as "N self-improvement reviews" and expand cleanly', async () => {
    await mount({ reviews: [REVIEW_1, REVIEW_2] });

    const toggle = $('[data-self-improvement-toggle]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('2 self-improvement reviews');
    expect($('[data-self-improvement-details]')).toBeNull();

    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const rows = host.querySelectorAll('[data-self-improvement-review-row]');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('Self-improvement review');
    expect(rows[0].textContent).toContain('User profile updated');
    expect(rows[0].textContent).toContain('Memory updated');
    expect(rows[1].textContent).toContain("Skill 'search-arbitrage' patched");
    expect(rows[1].textContent).toContain('references/new-campaign-launch.md');
    expect(host.textContent).not.toContain(REVIEW_UUID_1);
    expect(host.textContent).not.toContain(REVIEW_UUID_2);
  });

  it('1-click Undo shows pending state, calls rollbackRevision, switches to Reverted, and fires toast', async () => {
    let resolveRollback!: (v: unknown) => void;
    api.rollbackRevision.mockReturnValue(
      new Promise((resolve) => {
        resolveRollback = resolve;
      }),
    );

    await mount({ reviews: [REVIEW_1, REVIEW_2] });
    await click($('[data-self-improvement-toggle]'));

    const undoBtns = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-self-improvement-undo]'));
    expect(undoBtns.length).toBe(2);

    await act(async () => {
      undoBtns[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(api.rollbackRevision).toHaveBeenCalledWith(REV_ID_1);
    expect(undoBtns[0].disabled).toBe(true);
    expect(undoBtns[0].textContent).toContain('Reverting…');

    await act(async () => {
      resolveRollback({ restored: {}, preRollbackRevId: 'pre-1', rollbackRevId: 'rb-1' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect($('[data-self-improvement-reverted]')?.textContent).toContain('Reverted');
    expect(mockToast.success).toHaveBeenCalledWith('Reverted skill change');
  });

  it('Undo failure surfaces an error toast and keeps the button retryable', async () => {
    api.rollbackRevision.mockRejectedValueOnce({
      response: { status: 409, data: { error: 'Revision integrity check failed' } },
    });

    await mount({ reviews: [REVIEW_2] });
    await click($('[data-self-improvement-toggle]'));
    await click($('[data-self-improvement-undo]'));

    expect(mockToast.error).toHaveBeenCalledWith('Revision integrity check failed');
    const retryBtn = $('[data-self-improvement-undo]') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn!.disabled).toBe(false);
  });

  it('readOnly hides Undo buttons and account skill links while preserving expanded details', async () => {
    await mount({ reviews: [REVIEW_1, REVIEW_2], readOnly: true });
    await click($('[data-self-improvement-toggle]'));

    expect($('[data-self-improvement-details]')).not.toBeNull();
    expect($('[data-self-improvement-undo]')).toBeNull();
    expect($('[data-self-improvement-skill-link="search-arbitrage"]')).toBeNull();
    expect($('[data-self-improvement-manage-skills]')).toBeNull();
  });

  it('renders Canadian French labels from the chat catalog', async () => {
    await mount({ reviews: [REVIEW_1, REVIEW_2] }, 'fr-CA');

    const toggle = $('[data-self-improvement-toggle]')!;
    expect(toggle.textContent).toContain('2 révisions d’amélioration continue');
    await click(toggle);
    expect(host.textContent).toContain('Révision d’amélioration continue');
    expect(host.textContent).toContain('Annuler');
    expect(host.textContent).toContain('Gérer les compétences');
  });

  it('1-click Undo on an auto-approved procedural learning archives it via memoryStudioApi and links to Memory', async () => {
    api.patchLearning.mockResolvedValueOnce({ learning: { id: 'lrn_auto_1', status: 'archived' } });
    const learningReview: SelfImprovementReviewEntry = {
      id: '66666666-6666-4666-8666-666666666666',
      at: '2026-12-29T05:00:00.000Z',
      actions: [
        {
          kind: 'procedural_learning',
          label: 'Procedural rule updated',
          learningId: 'lrn_auto_1',
          learningScopeType: 'project',
          learningScopeId: 'proj-123',
          reason: 'Verify live URLs before claiming a deploy is done',
        },
      ],
    };

    await mount({ reviews: [learningReview] });
    await click($('[data-self-improvement-toggle]'));

    expect($('[data-self-improvement-learning-link]')?.getAttribute('href')).toBe('/account?tab=memory');
    const undoBtn = $('[data-self-improvement-undo]') as HTMLButtonElement | null;
    expect(undoBtn).not.toBeNull();

    await click(undoBtn);
    expect(api.patchLearning).toHaveBeenCalledWith('lrn_auto_1', {
      status: 'archived',
      scopeType: 'project',
      scopeId: 'proj-123',
    });
    expect($('[data-self-improvement-reverted]')?.textContent).toContain('Reverted');
    expect(mockToast.success).toHaveBeenCalledWith('Removed learned rule');
    // Zero internal IDs leaked into visible text
    expect(host.textContent).not.toContain('lrn_auto_1');
    expect(host.textContent).not.toContain('proj-123');
  });

  it('uses Frontier semantic tokens only and is wired into CodeSessionView', () => {
    const pillSrc = readFileSync(join(__dirname, 'SelfImprovementReviewsPill.tsx'), 'utf8');
    expect(pillSrc).not.toMatch(/\b(?:text|bg|border)-(?:amber|yellow|orange|zinc|slate|gray|neutral|emerald|green|red|blue|violet|purple)-\d{2,3}\b/);

    const viewSrc = readFileSync(join(__dirname, 'CodeSessionView.tsx'), 'utf8');
    expect(viewSrc).toContain('SelfImprovementReviewsPill');
    expect(viewSrc).toContain('parseSelfImprovementReviews');
  });
});
