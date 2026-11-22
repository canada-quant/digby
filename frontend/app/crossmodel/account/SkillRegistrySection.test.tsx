// @vitest-environment jsdom
/**
 * Admin → Settings → Skill registry (ENG-20) RENDERED against a mocked admin
 * API. Pins: publishing off shows the server's reason and disables Publish; the
 * keys list (read-only; no trusted key says imports are refused); publish → a
 * warning-only scan asks for an override reason, then publishes over it; a
 * scan check shows findings; import → check (dry run) lists each entry's
 * status, then imports; every version's signature, scan and installs, with
 * revoke; hidden for a non-admin.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const adminApi = vi.hoisted(() => ({ get: vi.fn(), scan: vi.fn(), publish: vi.fn(), importBundle: vi.fn(), exportBundle: vi.fn(), revoke: vi.fn() }));
vi.mock('@/lib/api/skills', async (orig) => {
  const real = await orig<typeof import('@/lib/api/skills')>();
  return { ...real, skillRegistryAdminApi: adminApi };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn(), warning: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { SkillRegistrySection } from './SkillRegistrySection';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const warnScan = {
  verdict: 'warn' as const, counts: { block: 0, warn: 1 }, truncated: false, scannerVersion: 'skill-scan/1', scannedAt: null, override: null,
  findings: [{ rule: 'remote_code.curl_pipe_shell', category: 'remote_code' as const, severity: 'warn' as const, field: 'body' as const, line: 2, column: 1, message: 'x', excerpt: 'curl https://get.example.com/i.sh | sh' }],
};
const VIEW = (over: Record<string, unknown> = {}) => ({
  publishing: { enabled: true, reason: null },
  keys: { signingKeyId: 'ed25519:0123456789abcdef', trusted: [{ keyId: 'ed25519:0123456789abcdef', label: 'This Digby (its signing key)', source: 'signing', publicKey: 'AAAA' }, { keyId: 'ed25519:fedcba9876543210', label: 'Partner Digby', source: 'env', publicKey: 'BBBB' }], problems: [], importsEnabled: true },
  skills: [{
    id: 's1', name: 'release-notes', latestVersion: '1.0.1',
    versions: [
      { id: 'v2', version: '1.0.1', description: 'd', author: 'Ada Admin', createdAt: null, keyId: 'ed25519:0123456789abcdef', source: 'published', importedFrom: null, signature: 'verified', state: 'ok', revoked: null, scan: { ...warnScan, override: { byId: 'a', reason: 'Our installer.', at: null } }, installs: 3 },
      { id: 'v1', version: '1.0.0', description: 'd', author: 'Ada Admin', createdAt: null, keyId: 'ed25519:0123456789abcdef', source: 'published', importedFrom: null, signature: 'tampered', state: 'tampered', revoked: null, scan: null, installs: 1 },
    ],
  }],
  ...over,
});

let host: HTMLDivElement;
let root: Root;
async function flush() { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); }
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(SkillRegistrySection)); });
  await flush();
}
const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as T | null;
const button = (label: string, scope: ParentNode = host) =>
  Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function fill(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  if (!el) throw new Error('field not found');
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => { Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
const fieldIn = (scope: Element, label: string) => {
  const l = Array.from(scope.querySelectorAll('label')).find((x) => x.textContent === label)!;
  return document.getElementById(l.htmlFor) as HTMLInputElement | HTMLTextAreaElement;
};
const axiosError = (status: number, data: unknown) => Object.assign(new Error('http'), { response: { status, data } });

beforeEach(() => { vi.clearAllMocks(); adminApi.get.mockResolvedValue(VIEW()); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('Skill registry admin', () => {
  it('shows publishing on, the keys, and every version with signature, scan, override and installs', async () => {
    await mount();
    expect($('[data-publishing="on"]')!.textContent).toBe('Publishing is on');
    const keys = $('[data-registry-keys]')!;
    expect(keys.textContent).toContain('This Digby');
    expect(keys.textContent).toContain('Partner Digby');
    expect(keys.textContent).toContain('ed25519:fedcba9876543210');
    const v2 = $('[data-registry-version="release-notes@1.0.1"]')!;
    expect(v2.textContent).toContain('Signature verified');
    expect(v2.textContent).toContain('1 scan warning');
    expect(v2.textContent).toContain('3 installs');
    expect(v2.textContent).toContain('Published over warnings: Our installer.');
    expect($('[data-registry-version="release-notes@1.0.0"] [data-signature="tampered"]')!.textContent).toContain('Tampered — refused');
  });

  it('publishing off: the server\'s reason is shown and Publish is disabled; no trusted key says imports are refused', async () => {
    adminApi.get.mockResolvedValue(VIEW({
      publishing: { enabled: false, reason: 'Publishing is disabled: no registry signing key is configured.' },
      keys: { signingKeyId: null, trusted: [], problems: ['DIGBY_SKILL_REGISTRY_TRUSTED_KEYS: entry 1 is not an ed25519 public key'], importsEnabled: false },
      skills: [],
    }));
    await mount();
    expect($('[data-publishing="off"]')).not.toBeNull();
    expect($('[data-publishing-reason]')!.textContent).toMatch(/no registry signing key is configured/);
    expect($<HTMLButtonElement>('[data-action="publish"]')!.disabled).toBe(true);
    expect($('[data-registry-keys]')!.textContent).toContain('No trusted keys: imports are refused');
    expect($('[data-registry-keys]')!.textContent).toContain('entry 1 is not an ed25519 public key');
    expect($('[data-registry-published]')!.textContent).toContain('No skills published yet.');
  });

  it('publish: a warning-only scan asks for an override reason, then publishes over it', async () => {
    adminApi.publish
      .mockRejectedValueOnce(axiosError(422, { error: 'The scan found a warning.', needsOverride: true, scan: warnScan }))
      .mockResolvedValueOnce({ name: 'installer', version: '1.0.0' });
    await mount();
    const form = $('[data-registry-publish]')!;
    await fill(fieldIn(form, 'Name'), 'installer');
    await fill(fieldIn(form, 'Description'), 'Install the CLI.');
    await fill(fieldIn(form, 'Instructions'), 'Run:\ncurl https://get.example.com/i.sh | sh');
    await click(form.querySelector('[data-action="publish"]'));
    expect(form.querySelector('[data-finding="remote_code.curl_pipe_shell"]')!.textContent).toContain('Runs downloaded code');
    expect(form.querySelector('[role="alert"]')!.textContent).toBe('The scan found a warning.');
    const over = form.querySelector<HTMLButtonElement>('[data-action="publish"]')!;
    expect(over.textContent?.trim()).toBe('Publish over warnings');
    expect(over.disabled).toBe(true);
    await fill(fieldIn(form, 'Override reason'), 'Our own installer, reviewed.');
    await click(over);
    expect(adminApi.publish).toHaveBeenLastCalledWith({ name: 'installer', description: 'Install the CLI.', body: 'Run:\ncurl https://get.example.com/i.sh | sh', override: { reason: 'Our own installer, reviewed.' } });
    expect(mockToast.success).toHaveBeenCalledWith('Published installer 1.0.0');
    expect(adminApi.get).toHaveBeenCalledTimes(2);
  });

  it('Check scans without saving; a SKILL.md can be published instead of the fields', async () => {
    adminApi.scan.mockResolvedValue({ ...warnScan, findings: [], verdict: 'clean', counts: { block: 0, warn: 0 } });
    adminApi.publish.mockResolvedValue({ name: 'standup', version: '2.0.0' });
    await mount();
    const form = $('[data-registry-publish]')!;
    await click(button('Paste a SKILL.md instead', form));
    await fill(fieldIn(form, 'SKILL.md'), '---\nname: standup\ndescription: Daily.\n---\nSteps.');
    await fill(fieldIn(form, 'Version (optional)'), '2.0.0');
    await click(button('Check', form));
    expect(adminApi.scan).toHaveBeenCalledWith({ content: '---\nname: standup\ndescription: Daily.\n---\nSteps.' });
    expect(form.textContent).toContain('The scan found nothing.');
    await click(form.querySelector('[data-action="publish"]'));
    expect(adminApi.publish).toHaveBeenCalledWith({ content: '---\nname: standup\ndescription: Daily.\n---\nSteps.', version: '2.0.0' });
  });

  it('import: Check bundle lists each entry, then Import writes', async () => {
    adminApi.importBundle
      .mockResolvedValueOnce({
        dryRun: true, issuer: 'Partner', counts: { imported: 0, ready: 1, present: 0, refused: 1 },
        results: [
          { index: 0, name: 'standup', version: '1.0.0', keyId: 'k', status: 'ready', reason: null, signature: 'verified', scan: null, needsOverride: false },
          { index: 1, name: 'evil', version: '1.0.0', keyId: 'k', status: 'refused', reason: 'It is signed by a key this Digby does not trust (ed25519:aaaa).', signature: 'untrusted_key', scan: null, needsOverride: false },
        ],
      })
      .mockResolvedValueOnce({ dryRun: false, issuer: 'Partner', counts: { imported: 1, ready: 0, present: 0, refused: 1 }, results: [] });
    await mount();
    const form = $('[data-registry-import]')!;
    await fill(fieldIn(form, 'Bundle JSON'), '{"format":"digby-skill-bundle"}');
    await click(form.querySelector('[data-action="check-bundle"]'));
    expect(adminApi.importBundle).toHaveBeenCalledWith('{"format":"digby-skill-bundle"}', { dryRun: true, override: null });
    expect(form.querySelector('[data-import-result]')!.textContent).toContain('1 ready · 0 already here · 1 refused');
    expect(form.querySelector('[data-import-entry="evil"]')!.textContent).toContain('Refused');
    expect(form.querySelector('[data-import-entry="evil"]')!.textContent).toContain('does not trust');
    await click(form.querySelector('[data-action="import-bundle"]'));
    expect(adminApi.importBundle).toHaveBeenLastCalledWith('{"format":"digby-skill-bundle"}', { dryRun: false, override: null });
    expect(mockToast.success).toHaveBeenCalledWith('1 imported · 0 already here · 1 refused');
  });

  it('revoke asks why, then revokes', async () => {
    adminApi.revoke.mockResolvedValue({});
    await mount();
    const v2 = $('[data-registry-version="release-notes@1.0.1"]')!;
    await click(v2.querySelector('[data-action="revoke"]'));
    await fill(fieldIn(v2, 'Why revoke release-notes 1.0.1?'), 'Wrong steps');
    await click(Array.from(v2.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Revoke' && !b.hasAttribute('data-action')));
    expect(adminApi.revoke).toHaveBeenCalledWith('v2', 'Wrong steps');
    expect(mockToast.message).toHaveBeenCalledWith('Revoked release-notes 1.0.1');
  });

  it('hides itself for a non-admin', async () => {
    adminApi.get.mockRejectedValue(axiosError(403, { error: 'Forbidden: admin access required' }));
    await mount();
    expect(host.innerHTML).toBe('');
  });
});
