// @vitest-environment jsdom
/**
 * B4 (G16) — LocalMeetingCaptureControl component & desktop bridge tests.
 *
 * Verifies:
 *  - Completely inert on web browsers and older desktop shells without `canLocalMeetingCapture`.
 *  - Dispatches `startLocalMeetingCapture` / `stopLocalMeetingCapture` via WKWebView bridge.
 *  - Tracks `idle | recording | finalizing` states via BOTH `digby:local-meeting-state` and
 *    `digby:local-meeting-status` events.
 *  - Renders live Commitment Whispers concisely with formatted due dates and ZERO raw UUIDs.
 *  - Localizes cleanly in fr-CA with zero retired nouns.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useServerInsertedHTML: vi.fn(),
}));

import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import LocalMeetingCaptureControl, {
  LOCAL_MEETING_BRIDGE_TIMEOUT_MS,
  LOCAL_MEETING_STATE_EVENT,
  LOCAL_MEETING_STATUS_EVENT,
  LOCAL_MEETING_WHISPERS_EVENT,
  desktopShellCanLocalMeetingCapture,
} from './LocalMeetingCaptureControl';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function mount(
  props: { chatId?: string; defaultTitle?: string } = {},
  locale?: 'fr-CA',
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const el = createElement(LocalMeetingCaptureControl, props);
  await act(async () => {
    root.render(
      locale
        ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el)
        : el,
    );
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  delete (window as any).__digbyDesktop;
  delete (window as any).webkit;
});

afterEach(async () => {
  if (root) {
    await act(async () => { root.unmount(); });
  }
  host?.remove();
  delete (window as any).__digbyDesktop;
  delete (window as any).webkit;
});

describe('LocalMeetingCaptureControl (B4 / G16)', () => {
  it('renders nothing on web browsers and older desktop shells without canLocalMeetingCapture', async () => {
    expect(desktopShellCanLocalMeetingCapture()).toBe(false);
    await mount({ chatId: 'chat-1' });
    expect(host.querySelector('[data-testid="local-meeting-capture-control"]')).toBeNull();

    await act(async () => { root.unmount(); });
    host.remove();

    (window as any).__digbyDesktop = { version: '0.2.4', platform: 'mac', canSidebarBrowser: true };
    (window as any).webkit = { messageHandlers: { digby: { postMessage: vi.fn() } } };
    expect(desktopShellCanLocalMeetingCapture()).toBe(false);
    await mount({ chatId: 'chat-1' });
    expect(host.querySelector('[data-testid="local-meeting-capture-control"]')).toBeNull();
  });

  it('starts and stops local capture via webkit.messageHandlers.digby and tracks idle -> recording -> finalizing -> idle', async () => {
    const postMessage = vi.fn();
    (window as any).__digbyDesktop = { version: '0.2.5', platform: 'mac', canLocalMeetingCapture: true };
    (window as any).webkit = { messageHandlers: { digby: { postMessage } } };

    await mount({ chatId: 'chat-42' });

    const control = host.querySelector('[data-testid="local-meeting-capture-control"]');
    expect(control?.getAttribute('data-local-meeting-state')).toBe('idle');
    expect(host.textContent).toContain('Record locally (no bot)');

    const titleInput = host.querySelector('[data-testid="local-meeting-title-input"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(titleInput, 'Q4 Architecture Sync');
    });

    const startBtn = host.querySelector('[data-testid="local-meeting-start-button"]') as HTMLButtonElement;
    await act(async () => { startBtn.click(); });

    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'startLocalMeetingCapture',
      chatId: 'chat-42',
      title: 'Q4 Architecture Sync',
      openSettingsIfDenied: true,
    }));
    expect(control?.getAttribute('data-local-meeting-state')).toBe('recording');

    // Native state update with transcript line count
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LOCAL_MEETING_STATE_EVENT, {
        detail: { state: 'capturing', transcriptLineCount: 4 },
      }));
    });
    expect(host.querySelector('[data-testid="local-meeting-line-count"]')?.textContent).toContain('4 transcript lines captured');

    // Click stop
    const stopBtn = host.querySelector('[data-testid="local-meeting-stop-button"]') as HTMLButtonElement;
    await act(async () => { stopBtn.click(); });
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'stopLocalMeetingCapture' });
    expect(control?.getAttribute('data-local-meeting-state')).toBe('finalizing');
    expect(host.querySelector('[data-testid="local-meeting-finalizing"]')).not.toBeNull();

    // Native ended event via status alias returns to idle + shows saved notice
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LOCAL_MEETING_STATUS_EVENT, {
        detail: { status: 'ended', transcriptLineCount: 6 },
      }));
    });
    expect(control?.getAttribute('data-local-meeting-state')).toBe('idle');
    expect(host.querySelector('[data-testid="local-meeting-saved"]')?.textContent).toContain('Meeting notes saved');
  });

  it('renders live Commitment Whispers concisely with ZERO raw UUIDs in visible text', async () => {
    const rawUuid = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    (window as any).__digbyDesktop = { version: '0.2.5', platform: 'mac', canLocalMeetingCapture: true };
    (window as any).webkit = { messageHandlers: { digby: { postMessage: vi.fn() } } };

    await mount({ chatId: 'chat-42' });

    await act(async () => {
      window.dispatchEvent(new CustomEvent(LOCAL_MEETING_STATE_EVENT, {
        detail: { state: 'capturing' },
      }));
      window.dispatchEvent(new CustomEvent(LOCAL_MEETING_WHISPERS_EVENT, {
        detail: {
          meetingId: rawUuid,
          whispers: [
            { id: rawUuid, title: 'Send updated API migration timeline to Marcus', dueAt: '2026-12-10T17:00:00Z' },
            { id: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', title: 'Confirm staging cutover window with Dana', dueAt: null },
          ],
        },
      }));
    });

    const whispersBox = host.querySelector('[data-testid="local-meeting-whispers"]');
    expect(whispersBox).not.toBeNull();
    const items = host.querySelectorAll('[data-testid="local-meeting-whisper-item"]');
    expect(items).toHaveLength(2);
    expect(whispersBox?.textContent).toContain('Send updated API migration timeline to Marcus');
    expect(whispersBox?.textContent).toContain('Confirm staging cutover window with Dana');
    expect(whispersBox?.textContent).toContain('Due');
    // Zero raw 36-char UUIDs rendered anywhere in visible DOM text.
    expect(host.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  });

  it('surfaces permission_denied errors cleanly and returns to idle', async () => {
    (window as any).__digbyDesktop = { version: '0.2.5', platform: 'mac', canLocalMeetingCapture: true };
    (window as any).webkit = { messageHandlers: { digby: { postMessage: vi.fn() } } };

    await mount({ chatId: 'chat-1' });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LOCAL_MEETING_STATE_EVENT, {
        detail: {
          state: 'permission_denied',
          error: 'Enable Screen & System Audio Recording in System Settings.',
        },
      }));
    });

    expect(host.querySelector('[data-testid="local-meeting-capture-control"]')?.getAttribute('data-local-meeting-state')).toBe('idle');
    expect(host.querySelector('[data-testid="local-meeting-error"]')?.textContent).toContain('Screen & System Audio Recording');
  });

  it('renders localized fr-CA copy without retired nouns', async () => {
    (window as any).__digbyDesktop = { version: '0.2.5', platform: 'mac', canLocalMeetingCapture: true };
    (window as any).webkit = { messageHandlers: { digby: { postMessage: vi.fn() } } };

    await mount({ chatId: 'chat-1' }, 'fr-CA');
    expect(host.textContent).toContain('Enregistrer localement (sans robot)');
    expect(host.textContent).not.toMatch(/\b(agents?|assistants?)\b/i);
  });

  it('recovers from a silent native bridge via timeout on start and stop, and does not show saved notice when finalization fails', async () => {
    vi.useFakeTimers();
    try {
      const postMessage = vi.fn();
      (window as any).__digbyDesktop = { version: '0.2.5', platform: 'mac', canLocalMeetingCapture: true };
      (window as any).webkit = { messageHandlers: { digby: { postMessage } } };

      await mount({ chatId: 'chat-9' });
      const control = host.querySelector('[data-testid="local-meeting-capture-control"]');

      // Start hangs without any native status event → times out back to idle with error
      await act(async () => {
        (host.querySelector('[data-testid="local-meeting-start-button"]') as HTMLButtonElement).click();
      });
      expect(control?.getAttribute('data-local-meeting-state')).toBe('recording');
      await act(async () => {
        vi.advanceTimersByTime(LOCAL_MEETING_BRIDGE_TIMEOUT_MS + 50);
      });
      expect(control?.getAttribute('data-local-meeting-state')).toBe('idle');
      expect(host.querySelector('[data-testid="local-meeting-error"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="local-meeting-saved"]')).toBeNull();

      // Server finalization failure on ended does NOT display savedNotice
      await act(async () => {
        window.dispatchEvent(new CustomEvent(LOCAL_MEETING_STATE_EVENT, { detail: { state: 'capturing' } }));
      });
      await act(async () => {
        window.dispatchEvent(new CustomEvent(LOCAL_MEETING_STATUS_EVENT, {
          detail: { status: 'ended', finalized: 'failed' },
        }));
      });
      expect(control?.getAttribute('data-local-meeting-state')).toBe('idle');
      expect(host.querySelector('[data-testid="local-meeting-saved"]')).toBeNull();
      expect(host.querySelector('[data-testid="local-meeting-error"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
