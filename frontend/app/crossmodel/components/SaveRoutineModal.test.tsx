// @vitest-environment jsdom
/**
 * SaveRoutineModal & "Do this again" action button tests (Phase 2C / G12):
 *  - Prefills name and prompt from the triggering user turn + assistant reply.
 *  - Switches across friendly cadence presets + custom time / raw cron.
 *  - Calls live dry-run preview (`POST /jobs/preview`) and falls back locally if offline.
 *  - Rejects < 15m cron expressions and disables save until valid.
 *  - Submits to `POST /jobs`, renders post-save confirmation, and copies shareable link.
 *  - PlainMessageActions shows "Do this again" for signed-in adults and hides it for kids.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { SaveRoutineForm } from './SaveRoutineModal';
import { PlainMessageActions } from './code-transcript';
import {
  buildLocalFallbackPreview,
  buildRoutinePrompt,
  buildShareableRoutineUrl,
  suggestRoutineName,
  type RoutineJob,
  type RoutinePreviewResult,
} from '@/lib/api/routines';

const SAMPLE_JOB: RoutineJob = {
  id: 'job-1',
  sessionId: 'chat-1',
  kind: 'recurring',
  name: 'Weekday Morning Brief',
  prompt: 'Summarize my calendar and urgent emails.',
  intervalSec: null,
  cronExpr: '0 8 * * 1-5',
  timezone: 'America/Edmonton',
  cronHuman: 'Every weekday at 8:00 AM (America/Edmonton)',
  nextRunAt: '2026-12-03T15:00:00.000Z',
  enabled: true,
  runsCount: 0,
  maxRuns: null,
  expiresAt: null,
  lastFiredAt: null,
  lastStatus: null,
  cancelledBy: null,
  disabledAt: null,
  consecFailures: 0,
};

let host: HTMLDivElement | null = null;
let root: Root | null = null;

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
};

function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(el);
  });
  return host;
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
  vi.useRealTimers();
});

describe('routine pure helpers', () => {
  it('suggestRoutineName strips polite prefixes and caps at 60 chars', () => {
    expect(suggestRoutineName('Can you please summarize my inbox every morning?')).toBe('Summarize my inbox every morning');
    expect(suggestRoutineName('a'.repeat(80)).length).toBeLessThanOrEqual(60);
  });

  it('buildRoutinePrompt preserves multi-heading structure cues from the reply', () => {
    const out = buildRoutinePrompt(
      'Give me my daily brief',
      '## Calendar\n- 9am sync\n## Inbox\n- 2 urgent\n## Top Priorities\n- Ship PR',
    );
    expect(out).toContain('Give me my daily brief');
    expect(out).toContain('Calendar · Inbox · Top Priorities');
    expect(out).toContain('draft-only');
  });

  it('buildLocalFallbackPreview projects 3 ascending runs and rejects <15m cadences', () => {
    const ok = buildLocalFallbackPreview('0 8 * * 1-5', 'America/Edmonton', 'Send summary email');
    expect(ok.valid).toBe(true);
    expect(ok.nextRuns).toHaveLength(3);
    expect(ok.cronHuman).toContain('Every weekday at 8:00 AM');
    expect(ok.safetySummary).toContain('draft-only');

    const bad = buildLocalFallbackPreview('*/5 * * * *', 'UTC', 'Poll fast');
    expect(bad.valid).toBe(false);
    expect(bad.error).toMatch(/15 minutes/);
    expect(bad.nextRuns).toEqual([]);
  });

  it('buildShareableRoutineUrl produces /try/<slug> for starters and /try?... for custom routines', () => {
    expect(buildShareableRoutineUrl('https://digby.ai', { slug: 'morning-brief' })).toBe('https://digby.ai/try/morning-brief');
    const custom = buildShareableRoutineUrl('https://digby.ai', {
      name: 'Ops Check',
      cronExpr: '0 9 * * 1',
      prompt: 'Check status',
    });
    expect(custom).toContain('https://digby.ai/try?');
    expect(custom).toContain('name=Ops+Check');
    expect(custom).toContain('cron=0+9+*+*+1');
  });
});

describe('SaveRoutineForm (DOM)', () => {
  it('prefills from source turn, calls live preview, saves via POST /jobs, and supports Copy shareable link', async () => {
    const previewRes: RoutinePreviewResult = {
      valid: true,
      cronHuman: 'Every weekday at 8:00 AM (America/Edmonton)',
      timezone: 'America/Edmonton',
      nextRuns: [
        '2026-12-03T15:00:00.000Z',
        '2026-12-04T15:00:00.000Z',
        '2026-12-07T15:00:00.000Z',
      ],
      safetySummary: 'Unattended runs stay draft-only and honor your Approvals rules.',
    };
    const fetchPreview = vi.fn(async () => previewRes);
    const createJob = vi.fn(async () => SAMPLE_JOB);
    const onSaved = vi.fn();

    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const el = mount(
      createElement(SaveRoutineForm, {
        chatId: 'chat-1',
        initialTimezone: 'America/Edmonton',
        sourceUserPrompt: 'Please summarize my calendar and urgent emails',
        sourceAssistantReply: '## Schedule\n- 9 AM standup\n## Urgent\n- Client note',
        fetchPreview,
        createJob,
        onSaved,
      }),
    );

    const nameInput = el.querySelector('input[type="text"]') as HTMLInputElement;
    const promptInput = el.querySelector('textarea') as HTMLTextAreaElement;
    expect(nameInput.value).toBe('Summarize my calendar and urgent emails');
    expect(promptInput.value).toContain('Schedule · Urgent');

    // Advance debounce to trigger server preview
    await act(async () => {
      vi.advanceTimersByTime(260);
    });
    await flush();

    expect(fetchPreview).toHaveBeenCalledWith({
      cronExpr: '0 8 * * 1-5',
      timezone: 'America/Edmonton',
      prompt: promptInput.value,
    });
    expect(el.querySelector('[data-testid="preview-cron-human"]')?.textContent).toContain('Every weekday at 8:00 AM');
    expect(el.querySelectorAll('[data-testid="preview-next-runs"] li')).toHaveLength(3);
    expect(el.querySelector('[data-testid="preview-safety-summary"]')?.textContent).toContain('draft-only');

    // Submit form
    const form = el.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(createJob).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'chat-1',
      name: 'Summarize my calendar and urgent emails',
      cronExpr: '0 8 * * 1-5',
      timezone: 'America/Edmonton',
      kind: 'recurring',
    }));
    expect(onSaved).toHaveBeenCalledWith(SAMPLE_JOB);
    expect(el.querySelector('[data-testid="save-routine-success"]')).not.toBeNull();

    // Copy shareable link from success state
    const copyBtn = el.querySelector('[data-testid="copy-share-link-btn"]') as HTMLButtonElement;
    await act(async () => {
      copyBtn.click();
    });
    await flush();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain('/try?');
  });

  it('switches to custom cron, surfaces <15m error, and disables submit', async () => {
    const fetchPreview = vi.fn(async () => ({
      valid: false,
      error: 'Cron expression "*/5 * * * *" fires as often as every 5 minute(s) — minimum cadence is 15 minutes.',
      cronHuman: null,
      timezone: 'UTC',
      nextRuns: [],
      safetySummary: 'Unattended runs stay draft-only and honor your Approvals rules.',
    }));

    const el = mount(
      createElement(SaveRoutineForm, {
        initialName: 'Too frequent',
        initialPrompt: 'Check something',
        initialTimezone: 'UTC',
        fetchPreview,
        createJob: vi.fn(),
      }),
    );

    const customPreset = el.querySelector('[data-cadence-preset="custom"]') as HTMLButtonElement;
    await act(async () => {
      customPreset.click();
    });

    const cronInput = el.querySelector('[data-testid="custom-cadence-panel"] input[type="text"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(cronInput, '*/5 * * * *');
      vi.advanceTimersByTime(260);
    });
    await flush();

    expect(el.querySelector('[data-testid="preview-error"]')?.textContent).toMatch(/15 minutes/);
    const submitBtn = el.querySelector('[data-testid="save-routine-submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it('falls back to local preview cleanly when server preview rejects', async () => {
    const fetchPreview = vi.fn(async () => {
      throw new Error('offline');
    });

    const el = mount(
      createElement(SaveRoutineForm, {
        initialName: 'Weekly Digest',
        initialPrompt: 'Summarize news',
        initialCronExpr: '0 9 * * 1',
        initialTimezone: 'UTC',
        fetchPreview,
        createJob: vi.fn(),
      }),
    );

    await act(async () => {
      vi.advanceTimersByTime(260);
    });
    await flush();

    expect(el.querySelector('[data-testid="preview-cron-human"]')?.textContent).toContain('Every Monday at 9:00 AM');
    expect(el.querySelectorAll('[data-testid="preview-next-runs"] li')).toHaveLength(3);
  });
});

describe('PlainMessageActions — "Do this again" kid/adult gate', () => {
  it('renders "Do this again" when onSaveRoutine is supplied for adult users', () => {
    const html = renderToStaticMarkup(
      createElement(PlainMessageActions, {
        content: 'Here is your brief.',
        chatId: 'chat-1',
        onSaveRoutine: () => {},
      }),
    );
    expect(html).toContain('data-msg-action="save-routine"');
    expect(html).toContain('aria-label="Do this again"');
  });

  it('never renders "Do this again" for kid accounts even if a handler is passed', () => {
    const html = renderToStaticMarkup(
      createElement(PlainMessageActions, {
        content: 'Here is your brief.',
        chatId: 'chat-1',
        isKid: true,
        onSaveRoutine: () => {},
      }),
    );
    expect(html).not.toContain('data-msg-action="save-routine"');
    expect(html).not.toContain('Do this again');
  });
});
