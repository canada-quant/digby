// @vitest-environment jsdom
/**
 * AGT-4 — the live view's takeover controls, RENDERED into a real DOM against
 * a mocked browser-agent API.
 *
 * Pins: nothing for a run that cannot be taken over (cloud / local / no run)
 * or once the run is no longer live; "Take over" requests it and shows
 * "Pausing Digby…" until the run's own frame says it is active; an offered
 * takeover (a blocked site) is explained and primary; while active an
 * indicator says the user is in control, keys and clicks go to the page, the
 * text box is hidden-by-default and cleared after sending, and "Hand back"
 * gives control back.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const api = vi.hoisted(() => ({ requestTakeover: vi.fn(), handBack: vi.fn(), sendInput: vi.fn(), frame: vi.fn(), takeoverState: vi.fn() }));
vi.mock('@/lib/api/browser-agent', async (orig) => {
  const real = await orig<typeof import('@/lib/api/browser-agent')>();
  return { ...real, browserAgentApi: api };
});

import { BrowserTakeover } from './BrowserTakeover';
import { EMPTY_BROWSER_ACTIVITY, type BrowserActivityState } from '@/lib/browser-activity';

const RUN = 'br_11111111-1111-4111-8111-111111111111';
const withRun = (takeover: 'none' | 'offered' | 'active', capable = true): BrowserActivityState => ({
  ...EMPTY_BROWSER_ACTIVITY, run: { runId: RUN, takeoverCapable: capable, takeover },
});

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
async function render(activity: BrowserActivityState, live = true) {
  await act(async () => { root.render(createElement(BrowserTakeover, { activity, live, fallbackSrc: 'data:image/png;base64,AAAA' })); });
  await flush();
}
const button = (label: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim().endsWith(label) || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.requestTakeover.mockResolvedValue('requested');
  api.handBack.mockResolvedValue('handed_back');
  api.sendInput.mockResolvedValue({ screenshotBase64: 'BBBB', mime: 'image/png' });
  api.frame.mockResolvedValue(null);
  api.takeoverState.mockResolvedValue({ capable: true, state: 'requested', idleMs: 120000 });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('BrowserTakeover', () => {
  it('renders nothing without a takeover-capable live run', async () => {
    await render(EMPTY_BROWSER_ACTIVITY);
    expect(host.innerHTML).toBe('');
    await render(withRun('none', false));
    expect(host.innerHTML).toBe('');
    await render(withRun('none'), false);
    expect(host.innerHTML).toBe('');
    await render({ ...withRun('none', true), currentDriver: 'computer' }, true);
    expect(host.innerHTML).toBe('');
  });

  it('"Take over" requests it and waits for the run to pause', async () => {
    await render(withRun('none'));
    await click(button('Take over'));
    expect(api.requestTakeover).toHaveBeenCalledWith(RUN);
    expect(host.textContent).toContain('Pausing Digby…');
    // The run's own frame flips the view.
    await render(withRun('active'));
    expect(host.querySelector('[role=status]')?.textContent).toContain("You're in control — Digby is paused");
  });

  it('an offered takeover (a blocked site) is explained', async () => {
    await render(withRun('offered'));
    expect(host.querySelector('[data-browser-takeover="offered"]')?.textContent).toContain('This site wants a human check');
  });

  it('while active: keys and clicks reach the page, typed text is hidden and cleared, Hand back returns control', async () => {
    await render(withRun('active'));
    const surface = host.querySelector('[role=application]') as HTMLElement;
    expect(surface).toBeTruthy();
    expect(document.activeElement).toBe(surface);
    await act(async () => { surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })); });
    await flush();
    expect(api.sendInput).toHaveBeenCalledWith(RUN, { type: 'key', key: 'Tab' });

    const text = host.querySelector('form[aria-label="Type into the page"] input') as HTMLInputElement;
    expect(text.type).toBe('password');
    expect(text.autocomplete).toBe('off');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => { setter.call(text, 'hunter2-test'); text.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => { text.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    expect(api.sendInput).toHaveBeenCalledWith(RUN, { type: 'text', text: 'hunter2-test' });
    expect(text.value).toBe('');

    await click(button('Enter'));
    expect(api.sendInput).toHaveBeenCalledWith(RUN, { type: 'key', key: 'Enter' });

    await click(button('Hand back'));
    expect(api.handBack).toHaveBeenCalledWith(RUN);
  });

  it('says so when control was lost (409)', async () => {
    api.sendInput.mockRejectedValueOnce({ response: { status: 409, data: { error: 'x' } } });
    await render(withRun('active'));
    const surface = host.querySelector('[role=application]') as HTMLElement;
    await act(async () => { surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })); });
    await flush();
    expect(host.querySelector('[role=alert]')?.textContent).toContain('no longer in control');
  });
});
