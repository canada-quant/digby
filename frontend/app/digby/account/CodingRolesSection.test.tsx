// @vitest-environment jsdom
/**
 * Admin → Settings → Worker roles (ENG-8) — the panel RENDERED into a real DOM
 * against a mocked API. Pins: the effective roles with their source badge and
 * posture line; Edit opens the role's JSON definition and saves it under the
 * same name; a server 400 (a safety rail) is shown in the editor and nothing
 * closes; a JSON typo never reaches the server; Add custom role starts from a
 * template with a free name; Restore (one override) and Restore built-ins go
 * through a confirm; the panel hides on a backend without the route; it is
 * mounted in Admin → Settings.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), remove: vi.fn(), restoreBuiltins: vi.fn() }));
vi.mock('@/lib/api/coding-roles', async (orig) => {
  const real = await orig<typeof import('@/lib/api/coding-roles')>();
  return { ...real, codingRolesApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { CodingRolesSection } from './CodingRolesSection';
import { postureSummary, parseRoleJson, newRoleTemplate } from '@/lib/coding-roles';
import type { CodingRoleView, CodingRolesView } from '@/lib/api/coding-roles';

const PERMS = { writesWorktree: false, runCommands: false, web: 'none', connectors: 'none', editPlan: false, chatLane: false, publish: false, delegate: false, deviceInput: 'observe' } as const;
function role(name: string, source: CodingRoleView['source'], over: Partial<CodingRoleView> = {}): CodingRoleView {
  const def = { name, label: name.toUpperCase(), description: `the ${name} role`, prompt: `You are ${name}.`, tools: ['@read'], modelRole: 'coding_default', permissions: { ...PERMS }, limits: { maxSteps: 10 }, offloadToMemory: false };
  return { name, source, label: def.label, description: def.description, modelRole: 'coding_default', permissions: { ...PERMS }, maxSteps: 10, offloadToMemory: false, tools: ['read_file', 'grep'], definition: def, ...over };
}
function viewOf(roles: CodingRoleView[]): CodingRolesView {
  return {
    roles, builtins: [], rejected: [], updatedAt: null, updatedBy: null,
    catalog: {
      toolGroups: { read: ['read_file'], write: ['write_file'] }, tools: [], modelRoles: ['coding_default', 'coding_helper'],
      ceiling: { publish: false }, limits: { maxSteps: 80, maxCustomRoles: 12, promptChars: 8000, descriptionChars: 400, labelChars: 40, namePattern: '' },
    },
  };
}
const BASE = viewOf([
  role('explorer', 'builtin', { permissions: { ...PERMS, web: 'read', connectors: 'read' } }),
  role('coder', 'override', { permissions: { ...PERMS, writesWorktree: true, runCommands: true } }),
  role('doc_auditor', 'custom'),
]);

let host: HTMLDivElement;
let root: Root;
async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(CodingRolesSection)); });
  await flush();
}
const rows = () => Array.from(host.querySelectorAll('[data-role-row]')).map((r) => r.getAttribute('data-role-row'));
const byLabel = (label: string) => document.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
const buttonText = (text: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function type(el: HTMLTextAreaElement | null, value: string) {
  if (!el) throw new Error('textarea not found');
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
const editor = () => host.querySelector('[aria-label="Role definition (JSON)"]') as HTMLTextAreaElement | null;

const dialog = () => document.querySelector('[role="alertdialog"]') as HTMLElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  api.get.mockResolvedValue(BASE);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  document.body.innerHTML = '';
});

describe('CodingRolesSection', () => {
  it('lists the effective roles with their source and posture', async () => {
    await mount();
    expect(rows()).toEqual(['explorer', 'coder', 'doc_auditor']);
    expect(host.querySelector('[data-testid="role-source-explorer"]')?.textContent).toBe('Built-in');
    expect(host.querySelector('[data-testid="role-source-coder"]')?.textContent).toBe('Overridden');
    expect(host.querySelector('[data-testid="role-source-doc_auditor"]')?.textContent).toBe('Custom');
    expect(host.textContent).toContain('read-only · web reading · connector reads');
    expect(host.textContent).toContain('writes files · runs commands');
    // Restore only on an override, Delete only on a custom role
    expect(byLabel('Restore coder')).not.toBeNull();
    expect(byLabel('Restore explorer')).toBeNull();
    expect(byLabel('Delete doc_auditor')).not.toBeNull();
    expect(byLabel('Delete explorer')).toBeNull();
  });

  it('Edit opens the JSON definition and saves it under the same name', async () => {
    api.save.mockResolvedValue(BASE);
    await mount();
    await click(byLabel('Edit explorer'));
    expect(JSON.parse(editor()!.value)).toMatchObject({ name: 'explorer', prompt: 'You are explorer.' });
    const next = { ...JSON.parse(editor()!.value), prompt: 'You are the instance explorer.' };
    await type(editor(), JSON.stringify(next));
    await click(host.querySelector('[data-testid="coding-role-save"]'));
    expect(api.save).toHaveBeenCalledWith('explorer', expect.objectContaining({ name: 'explorer', prompt: 'You are the instance explorer.' }));
    expect(editor()).toBeNull();
    expect(mockToast.success).toHaveBeenCalled();
  });

  it('a server 400 (safety rail) is shown in the editor, which stays open', async () => {
    api.save.mockRejectedValue({ response: { status: 400, data: { error: 'Invalid worker role "explorer": tools: "git_push" cannot be granted to a worker' } } });
    await mount();
    await click(byLabel('Edit explorer'));
    await click(host.querySelector('[data-testid="coding-role-save"]'));
    expect(host.querySelector('[data-testid="coding-role-error"]')?.textContent).toContain('"git_push" cannot be granted to a worker');
    expect(editor()).not.toBeNull();
  });

  it('a JSON typo never reaches the server', async () => {
    await mount();
    await click(byLabel('Edit explorer'));
    await type(editor(), '{ "name": "explorer", ');
    await click(host.querySelector('[data-testid="coding-role-save"]'));
    expect(api.save).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="coding-role-error"]')?.textContent).toContain('Not valid JSON');
  });

  it('Add custom role starts from a template with a free name and saves under the name in the JSON', async () => {
    api.save.mockResolvedValue(BASE);
    await mount();
    await click(buttonText('Add custom role', host));
    const draft = JSON.parse(editor()!.value);
    expect(draft).toMatchObject({ name: 'custom_role', tools: ['@read', '@retrieve', '@feedback'], permissions: { publish: false, delegate: false, deviceInput: 'observe' } });
    await type(editor(), JSON.stringify({ ...draft, name: 'release_scribe' }));
    await click(host.querySelector('[data-testid="coding-role-save"]'));
    expect(api.save).toHaveBeenCalledWith('release_scribe', expect.objectContaining({ name: 'release_scribe' }));
  });

  it('Restore one override and Restore built-ins both confirm first', async () => {
    api.remove.mockResolvedValue(viewOf([role('explorer', 'builtin'), role('coder', 'builtin'), role('doc_auditor', 'custom')]));
    api.restoreBuiltins.mockResolvedValue(BASE);
    await mount();
    await click(byLabel('Restore coder'));
    expect(api.remove).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Restore the built-in "coder"?');
    await click(buttonText('Restore', dialog()));
    expect(api.remove).toHaveBeenCalledWith('coder');
    expect(host.querySelector('[data-testid="role-source-coder"]')?.textContent).toBe('Built-in');
    // no override left → the bulk action disappears
    expect(buttonText('Restore built-ins', host)).toBeUndefined();
  });

  it('Restore built-ins drops every override in one confirmed action', async () => {
    api.restoreBuiltins.mockResolvedValue(viewOf([role('explorer', 'builtin'), role('coder', 'builtin'), role('doc_auditor', 'custom')]));
    await mount();
    await click(buttonText('Restore built-ins', host));
    expect(document.body.textContent).toContain('Restore every built-in role?');
    await click(buttonText('Restore all', dialog()));
    expect(api.restoreBuiltins).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['explorer', 'coder', 'doc_auditor']);
  });

  it('hides itself when the route is missing (older backend / not an admin)', async () => {
    api.get.mockRejectedValue(new Error('404'));
    await mount();
    expect(host.querySelector('[data-testid="coding-roles-section"]')).toBeNull();
  });

  it('is mounted in Admin → Settings', () => {
    const adminTab = readFileSync(join(__dirname, 'AdminTab.tsx'), 'utf8');
    expect(adminTab).toContain("import { CodingRolesSection } from './CodingRolesSection';");
    expect(adminTab).toContain('<CodingRolesSection />');
  });
});

describe('coding-roles helpers', () => {
  it('postureSummary names every granted axis', () => {
    expect(postureSummary({ ...PERMS })).toBe('read-only');
    expect(postureSummary({ ...PERMS, writesWorktree: true, runCommands: true, web: 'full', connectors: 'read', editPlan: true, chatLane: false })).toBe('writes files · runs commands · web search + reading · connector reads · edits the plan');
  });
  it('parseRoleJson guards the name and the JSON shape', () => {
    expect(parseRoleJson('[]', null)).toEqual({ ok: false, error: 'The definition must be one JSON object.' });
    expect(parseRoleJson('{"label":"x"}', null)).toEqual({ ok: false, error: 'Give the role a "name".' });
    expect(parseRoleJson('{"name":"other"}', 'coder')).toMatchObject({ ok: false });
    expect(parseRoleJson('{"label":"x"}', 'coder')).toMatchObject({ ok: true, name: 'coder' });
  });
  it('newRoleTemplate picks a free name', () => {
    expect(newRoleTemplate({ roles: [role('custom_role', 'custom')] }).name).toBe('custom_role_2');
  });
});
