// @vitest-environment jsdom
/**
 * Account → Skills (ENG-6) — the manage UI RENDERED into a real DOM against a
 * mocked skills API. Pins: the list (names + descriptions, no bodies fetched),
 * create, import a SKILL.md (with the ignored-keys note), edit (the body is
 * fetched on open) / rename, delete behind a confirm, client-side bounds and
 * duplicate checks, the server's 409 on the name field, the 50 cap, an honest
 * load error, and that a skill's text is shown as text.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), create: vi.fn(), importSkillMd: vi.fn(), update: vi.fn(), remove: vi.fn() }));
vi.mock('@/lib/api/skills', async (orig) => {
  const real = await orig<typeof import('@/lib/api/skills')>();
  // ENG-20: the Suggested badge reads the suggestion list at mount — an empty one here.
  return { ...real, skillsApi: api, skillSuggestionsApi: { ...real.skillSuggestionsApi, list: async () => ({ pending: [], recent: [], limit: 20 }) } };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { SkillsTab, validateSkillDraft } from './SkillsTab';
import { enCA } from '@/lib/i18n/catalogs/en-CA';

const S = (name: string, description: string) => ({
  id: `00000000-0000-4000-8000-${name.padStart(12, '0').slice(-12)}`, name, description, createdAt: '', updatedAt: '',
});
const STANDUP = S('standup', 'Write the daily standup.');
const REVIEW = S('review', 'Review a diff with my checklist.');

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(SkillsTab)); });
  await flush();
}

const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as T | null;
const rows = () => Array.from(host.querySelectorAll('[data-skill-row]')).map((r) => r.getAttribute('data-skill-row'));
const button = (label: string) =>
  Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function fill(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  if (!el) throw new Error('field not found');
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const field = (form: Element, label: string) => {
  const l = Array.from(form.querySelectorAll('label')).find((x) => x.textContent === label)!;
  return document.getElementById(l.htmlFor) as HTMLInputElement | HTMLTextAreaElement;
};
async function submit(form: Element) {
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const fn of Object.values(api)) fn.mockReset();
  for (const fn of Object.values(mockToast)) fn.mockReset();
  api.list.mockResolvedValue({ skills: [REVIEW, STANDUP], limit: 50 });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe('the list', () => {
  it('loads on open and lists name + description, without fetching any body', async () => {
    await mount();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.get).not.toHaveBeenCalled();
    expect(rows()).toEqual(['review', 'standup']);
    expect(host.textContent).toContain('2 of 50 skills');
    expect($('[data-skill-row="standup"]')!.textContent).toContain('Write the daily standup.');
    expect(host.textContent).toContain("the repository's wins there");
  });

  it('an empty library says how to start; a failed load is an error with Retry', async () => {
    api.list.mockResolvedValue({ skills: [], limit: 50 });
    await mount();
    expect(host.textContent).toContain('No skills yet. Create one, or import a SKILL.md.');
    act(() => root.unmount());
    host.remove();
    api.list.mockRejectedValueOnce(new Error('down'));
    await mount();
    expect($('[role="alert"]')!.textContent).toContain("Couldn't load your skills.");
    expect(host.textContent).not.toContain('No skills yet');
    api.list.mockResolvedValue({ skills: [REVIEW], limit: 50 });
    await click(button('Retry'));
    expect(rows()).toEqual(['review']);
  });

  it('markup in a description is shown as text', async () => {
    api.list.mockResolvedValue({ skills: [S('x', '<img src=x onerror=alert(1)>')], limit: 50 });
    await mount();
    expect(host.querySelector('img')).toBeNull();
    expect($('[data-skill-row="x"]')!.textContent).toContain('<img src=x');
  });
});

describe('create', () => {
  it('New skill → fill → Save creates it and lists it alphabetically', async () => {
    api.create.mockResolvedValue({ ...S('release-notes', 'Write release notes.'), body: '1. List PRs' });
    await mount();
    await click(button('New skill'));
    const form = $('[data-skill-form="new"]')!;
    await fill(field(form, 'Name'), 'Release Notes');
    expect(field(form, 'Name').value).toBe('release-notes');
    await fill(field(form, 'Description'), 'Write release notes.');
    await fill(field(form, 'Instructions'), '1. List PRs');
    await submit(form);
    expect(api.create).toHaveBeenCalledWith({ name: 'release-notes', description: 'Write release notes.', body: '1. List PRs' });
    expect($('[data-skill-form]')).toBeNull();
    expect(rows()).toEqual(['release-notes', 'review', 'standup']);
    expect(mockToast.success).toHaveBeenCalledWith('Added release-notes');
  });

  it('empty fields and a name you already use are refused client-side; nothing is sent', async () => {
    await mount();
    await click(button('New skill'));
    const form = $('[data-skill-form="new"]')!;
    await submit(form);
    expect(api.create).not.toHaveBeenCalled();
    for (const label of ['Name', 'Description', 'Instructions']) expect(field(form, label).getAttribute('aria-invalid')).toBe('true');
    await fill(field(form, 'Name'), 'standup');
    await fill(field(form, 'Description'), 'd');
    await fill(field(form, 'Instructions'), 'b');
    await submit(form);
    expect(api.create).not.toHaveBeenCalled();
    expect(form.textContent).toContain('You already have a skill named standup.');
  });

  it('the server\'s 409 lands on the name field and keeps the form open', async () => {
    api.create.mockRejectedValue({ response: { status: 409, data: { error: 'You already have a skill named fresh. Pick another name, or edit that skill.' } } });
    await mount();
    await click(button('New skill'));
    const form = $('[data-skill-form="new"]')!;
    await fill(field(form, 'Name'), 'fresh');
    await fill(field(form, 'Description'), 'd');
    await fill(field(form, 'Instructions'), 'b');
    await submit(form);
    expect(field(form, 'Name').getAttribute('aria-invalid')).toBe('true');
    expect(form.textContent).toContain('Pick another name');
  });

  it('at the 50 cap, New skill and Import are disabled and it says why', async () => {
    api.list.mockResolvedValue({ skills: Array.from({ length: 50 }, (_, i) => S(`s${i}`, 'd')), limit: 50 });
    await mount();
    expect(button('New skill')!.disabled).toBe(true);
    expect(button('Import SKILL.md')!.disabled).toBe(true);
    expect(host.textContent).toContain('You have 50 skills, the most you can keep.');
  });
});

describe('import a SKILL.md', () => {
  const MD = '---\nname: pdf-forms\ndescription: Fill PDF forms.\nallowed-tools: Bash\n---\nUse fill_pdf_form.\n';

  it('posts the pasted file, lists the result and names the ignored keys', async () => {
    api.importSkillMd.mockResolvedValue({ ...S('pdf-forms', 'Fill PDF forms.'), body: 'Use fill_pdf_form.', ignoredKeys: ['allowed-tools'] });
    await mount();
    await click(button('Import SKILL.md'));
    const form = $('[data-skill-import]')!;
    await fill(field(form, 'SKILL.md'), MD);
    await submit(form);
    expect(api.importSkillMd).toHaveBeenCalledWith(MD);
    expect(rows()).toEqual(['pdf-forms', 'review', 'standup']);
    expect(mockToast.success).toHaveBeenCalledWith('Imported pdf-forms (ignored: allowed-tools)');
  });

  it('shows the server\'s parse error and keeps the text; an empty paste is refused locally', async () => {
    api.importSkillMd.mockRejectedValue({ response: { status: 400, data: { error: 'SKILL.md must start with a YAML front-matter block' } } });
    await mount();
    await click(button('Import SKILL.md'));
    const form = $('[data-skill-import]')!;
    await submit(form);
    expect(api.importSkillMd).not.toHaveBeenCalled();
    expect(form.textContent).toContain('Paste the contents of a SKILL.md');
    await fill(field(form, 'SKILL.md'), '# no front-matter');
    await submit(form);
    expect(form.textContent).toContain('must start with a YAML front-matter block');
    expect(field(form, 'SKILL.md').value).toBe('# no front-matter');
  });
});

describe('edit / delete', () => {
  it('Edit fetches the body, opens the form pre-filled and PATCHes that skill', async () => {
    api.get.mockResolvedValue({ ...REVIEW, body: 'Check tests.' });
    api.update.mockResolvedValue({ ...REVIEW, name: 'code-review', body: 'Check tests.' });
    await mount();
    await click(button('Edit review'));
    expect(api.get).toHaveBeenCalledWith(REVIEW.id);
    const form = $('[data-skill-form="edit"]')!;
    expect(field(form, 'Instructions').value).toBe('Check tests.');
    await fill(field(form, 'Name'), 'code-review');
    await submit(form);
    expect(api.update).toHaveBeenCalledWith(REVIEW.id, { name: 'code-review', description: REVIEW.description, body: 'Check tests.' });
    expect(rows()).toEqual(['code-review', 'standup']);
  });

  it('delete asks first; confirming deletes it', async () => {
    api.remove.mockResolvedValue(undefined);
    await mount();
    await click(button('Delete review'));
    expect(api.remove).not.toHaveBeenCalled();
    const confirm = $('[role="group"]')!;
    expect(confirm.textContent).toContain('Delete review?');
    await click(Array.from(confirm.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Delete'));
    expect(api.remove).toHaveBeenCalledWith(REVIEW.id);
    expect(rows()).toEqual(['standup']);
  });
});

describe('validateSkillDraft + placement', () => {
  it('mirrors the server bounds', () => {
    expect(validateSkillDraft({ name: 'ok-name', description: 'd', body: 'b' })).toEqual({});
    expect(validateSkillDraft({ name: 'Bad Name', description: 'd', body: 'b' }).name).toBeTruthy();
    expect(validateSkillDraft({ name: 'a', description: 'one\ntwo', body: 'b' }).description).toMatch(/one line/);
    expect(validateSkillDraft({ name: 'a', description: 'd'.repeat(1025), body: 'b' }).description).toBeTruthy();
    expect(validateSkillDraft({ name: 'a', description: 'd', body: 'é'.repeat(33 * 1024) }).body).toMatch(/64 KB/);
  });

  it('is an Account tab (deep-linkable as ?tab=skills) rendering SkillsTab', () => {
    const PAGE = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
    // SEC-8: tab names are catalog keys (same English text).
    expect(PAGE).toContain("{ id: 'skills',       label: 'tabSkills',       icon: Puzzle            }");
    expect(enCA.account.tabSkills).toBe('Skills');
    expect(PAGE).toContain("{activeTab === 'skills'       && <SkillsTab />}");
  });
});
