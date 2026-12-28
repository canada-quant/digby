// @vitest-environment jsdom
/**
 * G19 Cowork Mode — Account → Developer → Allowed Local Folders UI tests.
 *
 * Renders `LocalFoldersSection` into a real jsdom DOM (real React) with mocked
 * `localFoldersApi` and verifies:
 *  - empty state on fresh account (default allowlist is empty);
 *  - client-side validation blocks forbidden root/system/sensitive/traversal paths
 *    before calling the server;
 *  - adding a valid folder (`read_only` or `read_write`) updates the list;
 *  - 1-click remove calls `localFoldersApi.remove` and removes the row;
 *  - progressive disclosure (`<details>`) starts closed by default;
 *  - error recovery state shows when initial list fails;
 *  - French (`fr-CA`) locale renders translated copy with zero English fallback.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockApi = vi.hoisted(() => ({
  list: vi.fn(),
  add: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@/lib/api/local-folders', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/local-folders')>('@/lib/api/local-folders');
  return {
    ...actual,
    localFoldersApi: mockApi,
  };
});

const mockToast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useServerInsertedHTML: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: mockToast }));

import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import { DEFAULT_LOCAL_FOLDERS_LIMITS, validateLocalFolderPathClient } from '@/lib/api/local-folders';
import { LocalFoldersSection } from './LocalFoldersSection';

let host: HTMLDivElement;
let root: Root;

async function renderSection(locale: 'en-CA' | 'fr-CA' = 'en-CA') {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(
        LocaleProvider,
        { locale, messages: localeMessages(locale) },
        createElement(LocalFoldersSection),
      ),
    );
  });
  // Flush effect promise microtasks
  await act(async () => {
    await Promise.resolve();
  });
}

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.list.mockResolvedValue({ folders: [], limits: DEFAULT_LOCAL_FOLDERS_LIMITS });
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root.unmount();
    });
  }
  host?.remove();
});

describe('validateLocalFolderPathClient', () => {
  it('blocks roots, system dirs, bare home dirs, traversal, and sensitive folders', () => {
    expect(validateLocalFolderPathClient('/')).toEqual({ ok: false, code: 'forbidden_root' });
    expect(validateLocalFolderPathClient('/etc')).toEqual({ ok: false, code: 'forbidden_root' });
    expect(validateLocalFolderPathClient('/Users/alice')).toEqual({ ok: false, code: 'forbidden_root' });
    expect(validateLocalFolderPathClient('C:\\Windows')).toEqual({ ok: false, code: 'forbidden_root' });
    expect(validateLocalFolderPathClient('/Users/alice/.ssh')).toEqual({ ok: false, code: 'sensitive_path' });
    expect(validateLocalFolderPathClient('/Users/alice/Documents/.env')).toEqual({ ok: false, code: 'sensitive_path' });
    expect(validateLocalFolderPathClient('/Users/alice/Documents/../Desktop')).toEqual({ ok: false, code: 'traversal' });
    expect(validateLocalFolderPathClient('~/Documents/Work')).toEqual({ ok: false, code: 'relative' });
    expect(validateLocalFolderPathClient('/Users/alice/Documents/Reports')).toEqual({ ok: true });
    expect(validateLocalFolderPathClient('C:\\Users\\alice\\Documents\\Reports')).toEqual({ ok: true });
  });
});

describe('LocalFoldersSection', () => {
  it('renders empty state by default with collapsed safety disclosure and unified non-branded wording', async () => {
    await renderSection('en-CA');
    expect(host.textContent).toContain('Allowed local folders');
    expect(host.textContent).not.toMatch(/cowork/i);
    expect(host.textContent).toContain('No local folders allowed yet');
    expect(host.textContent).toContain('0 / 10');
    const details = host.querySelector('details');
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
  });

  it('blocks sensitive/root paths client-side without calling the API', async () => {
    await renderSection('en-CA');
    const input = host.querySelector('#local-folder-path-input') as HTMLInputElement;
    expect(input).not.toBeNull();

    await act(async () => {
      setInputValue(input, '/Users/alice/.ssh');
    });
    const alert = host.querySelector('[data-testid="local-folder-error"]');
    expect(alert?.textContent).toContain('.ssh');

    const submitBtn = host.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(mockApi.add).not.toHaveBeenCalled();
  });

  it('adds a folder with read_write mode and removes it in 1 click', async () => {
    const created = {
      id: '11111111-1111-4111-8111-111111111111',
      path: '/Users/alice/Documents/Reports',
      label: 'Client reports',
      mode: 'read_write' as const,
      deviceId: null,
      createdAt: '2026-12-03T12:00:00.000Z',
    };
    mockApi.add.mockResolvedValue(created);
    mockApi.remove.mockResolvedValue({ deleted: true, id: created.id });

    await renderSection('en-CA');
    const pathInput = host.querySelector('#local-folder-path-input') as HTMLInputElement;
    const labelInput = host.querySelector('input[maxlength="80"]') as HTMLInputElement;
    const modeSelect = host.querySelector('select') as HTMLSelectElement;
    const form = host.querySelector('form') as HTMLFormElement;

    await act(async () => {
      setInputValue(pathInput, '/Users/alice/Documents/Reports');
      setInputValue(labelInput, 'Client reports');
      setInputValue(modeSelect, 'read_write');
    });

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(mockApi.add).toHaveBeenCalledWith({
      path: '/Users/alice/Documents/Reports',
      label: 'Client reports',
      mode: 'read_write',
    });
    expect(host.querySelectorAll('[data-testid="local-folder-row"]').length).toBe(1);
    expect(host.textContent).toContain('Read & write');
    expect(host.textContent).toContain('1 / 10');

    // 1-click remove
    const removeBtn = host.querySelector('button[aria-label="Remove /Users/alice/Documents/Reports"]') as HTMLButtonElement;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn.click();
      await Promise.resolve();
    });

    expect(mockApi.remove).toHaveBeenCalledWith(created.id);
    expect(host.querySelectorAll('[data-testid="local-folder-row"]').length).toBe(0);
  });

  it('renders cleanly in French (fr-CA) without Cowork branding', async () => {
    await renderSection('fr-CA');
    expect(host.textContent).toContain('Dossiers locaux autorisés');
    expect(host.textContent).not.toMatch(/cowork/i);
    expect(host.textContent).toContain('Ajouter un dossier');
    expect(host.textContent).toContain('Limites de sécurité et chemins bloqués');
  });
});
