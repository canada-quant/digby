// @vitest-environment jsdom
/**
 * Account → Skills (ENG-6) — the manage UI RENDERED into a real DOM against a
 * mocked skills API. Pins: the list (names + descriptions, no bodies fetched),
 * create, import a SKILL.md (with the ignored-keys note), edit (the body is
 * fetched on open) / rename, delete behind a confirm, client-side bounds and
 * duplicate checks, the server's 409 on the name field, the 50 cap, an honest
 * load error, and that a skill's text is shown as text. i18n follow-up: the
 * section's loading state, focus order (a form takes focus and gives it back,
 * a delete confirm focuses Cancel), and an fr-CA render.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  importSkillMd: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  listRevisions: vi.fn(),
  listAllRevisions: vi.fn(),
  listReferences: vi.fn(),
  rollbackRevision: vi.fn(),
}));
vi.mock('@/lib/api/skills', async (orig) => {
  const real = await orig<typeof import('@/lib/api/skills')>();
  // ENG-20: the Suggested badge reads the suggestion list at mount — an empty one here.
  return { ...real, skillsApi: api, skillSuggestionsApi: { ...real.skillSuggestionsApi, list: async () => ({ pending: [], recent: [], limit: 20 }) } };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import { SkillsTab, validateSkillDraft } from './SkillsTab';
import { enCA } from '@/lib/i18n/catalogs/en-CA';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AnyLocale } from '@/lib/i18n/config';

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
async function mount(locale?: AnyLocale) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const el: ReactElement = createElement(SkillsTab);
  await act(async () => { root.render(locale ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el) : el); });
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
  api.listRevisions.mockResolvedValue({ skillId: REVIEW.id, skillName: REVIEW.name, revisions: [] });
  api.listReferences.mockResolvedValue({ skillId: REVIEW.id, skillName: REVIEW.name, references: [] });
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

describe('states and focus order (i18n follow-up)', () => {
  it('while My skills loads, the header and the section tabs are already there, with a status spinner', async () => {
    api.list.mockReturnValue(new Promise(() => {}));
    await mount();
    expect(host.querySelector('h2')!.textContent).toBe('Skills');
    expect(host.querySelector('[role="tablist"]')).not.toBeNull();
    expect($('[role="status"]')!.getAttribute('aria-label')).toBe('Loading your skills');
    expect($('#skills-panel-mine')!.getAttribute('aria-busy')).toBe('true');
    expect($('[data-skills-empty]')).toBeNull();
  });

  it('a form takes focus on its first field and gives it back to the button that opened it', async () => {
    api.get.mockResolvedValue({ ...REVIEW, body: 'Check tests.' });
    await mount();
    await click(button('New skill'));
    let form = $('[data-skill-form="new"]')!;
    expect(document.activeElement).toBe(field(form, 'Name'));
    await click(Array.from(form.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel'));
    expect(document.activeElement).toBe(button('New skill'));
    await click(button('Edit review'));
    form = $('[data-skill-form="edit"]')!;
    expect(document.activeElement).toBe(field(form, 'Name'));
    await click(Array.from(form.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel'));
    expect(document.activeElement).toBe(button('Edit review'));
  });

  it('a delete confirm focuses Cancel; Cancel and Escape give focus back to the delete button', async () => {
    await mount();
    await click(button('Delete review'));
    expect(button('Delete review')!.getAttribute('aria-expanded')).toBe('true');
    const confirm = $('[role="group"]')!;
    expect(confirm.contains(document.activeElement)).toBe(true);
    expect(document.activeElement!.textContent).toBe('Cancel');
    await click(document.activeElement);
    expect($('[role="group"]')).toBeNull();
    expect(document.activeElement).toBe(button('Delete review'));
    await click(button('Delete review'));
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await flush();
    expect($('[role="group"]')).toBeNull();
    expect(document.activeElement).toBe(button('Delete review'));
    expect(api.remove).not.toHaveBeenCalled();
  });
});

describe('fr-CA', () => {
  const NBSP = ' ';

  it('renders My skills, the add form with its errors, the import form and the delete confirm in French', async () => {
    await mount('fr-CA');
    expect(host.querySelector('h2')!.textContent).toBe('Compétences');
    expect(host.textContent).toContain('celle du dépôt l’emporte');
    expect(host.textContent).toContain('.digby/skills');
    expect(host.textContent).toContain('2 sur 50 compétences');
    expect(host.querySelector('ul')!.getAttribute('aria-label')).toBe('Vos compétences');
    expect(button('Modifier review')!.getAttribute('title')).toBe('Modifier');

    await click(button('Nouvelle compétence'));
    const form = $('[data-skill-form="new"]')!;
    expect(form.getAttribute('aria-label')).toBe('Nouvelle compétence');
    expect(field(form, 'Nom').placeholder).toBe('notes-de-version');
    expect(form.textContent).toContain('0,0 / 64 Ko');
    await submit(form);
    expect(api.create).not.toHaveBeenCalled();
    expect(form.textContent).toContain('Utilisez de 1 à 64 lettres minuscules');
    expect(form.textContent).toContain('Ajoutez une description d’une ligne');
    expect(form.textContent).toContain('Ajoutez les instructions que Digby doit suivre.');
    await click(Array.from(form.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Annuler'));

    await click(button('Importer un SKILL.md'));
    const imp = $('[data-skill-import]')!;
    expect(imp.getAttribute('aria-label')).toBe('Importer un SKILL.md');
    expect(field(imp, 'SKILL.md').placeholder).toContain('name: notes-de-version\ndescription: Rédiger les notes de version');
    expect(imp.textContent).toContain('Les autres clés, comme allowed-tools, sont ignorées.');
    await submit(imp);
    expect(imp.textContent).toContain('Collez le contenu d’un SKILL.md ou choisissez le fichier.');
    await click(Array.from(imp.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Annuler'));

    await click(button('Supprimer review'));
    expect($('[role="group"]')!.getAttribute('aria-label')).toBe('Confirmer la suppression de review');
    expect($('[role="group"]')!.textContent).toContain(`Supprimer review${NBSP}? Cette action est irréversible.`);
    expect(host.textContent).not.toMatch(/New skill|of 50 skills|Delete review|can't be undone/);
  });
});

describe('Revision history & attached references (Account → Skills)', () => {
  const REV_1 = {
    revId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sha256: 'deadbeef1234567890abcdef1234567890abcdef1234567890abcdef12345678',
    skillName: 'review',
    skillId: REVIEW.id,
    previousDescription: 'Old desc',
    nextDescription: REVIEW.description,
    previousBody: 'Old body',
    nextBody: 'New body',
    references: { 'references/checklist.md': '# Checklist\n<img src=x onerror=alert(1)>' },
    previousReferences: null,
    reason: 'Added regression checklist after code review turn',
    createdAt: '2026-12-20T14:30:00.000Z',
    source: 'background_review' as const,
    rollbackOfRevId: null,
  };
  const REV_2 = {
    ...REV_1,
    revId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    sha256: 'cafebabe1234567890abcdef1234567890abcdef1234567890abcdef12345678',
    reason: 'Manual edit by owner',
    createdAt: '2026-12-19T10:15:00.000Z',
    source: 'user_edit' as const,
  };
  const REF_1 = {
    path: 'references/checklist.md',
    content: '# Checklist\n<img src=x onerror=alert(1)>',
    updatedAt: '2026-12-20T14:30:00.000Z',
  };

  it('starts collapsed by default, loads revisions and references on demand, previews Markdown safely as text, and restores on click', async () => {
    api.listRevisions.mockResolvedValue({ skillId: REVIEW.id, skillName: 'review', revisions: [REV_1, REV_2] });
    api.listReferences.mockResolvedValue({ skillId: REVIEW.id, skillName: 'review', references: [REF_1] });
    api.rollbackRevision.mockResolvedValue({
      restored: { id: REVIEW.id, name: 'review' },
      preRollbackRevId: 'pre-1',
      rollbackRevId: 'rb-1',
    });

    await mount();
    expect(api.listRevisions).not.toHaveBeenCalled();
    expect(api.listReferences).not.toHaveBeenCalled();

    const toggle = $('[data-skill-history-toggle="review"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect($('[data-skill-history-panel="review"]')).toBeNull();

    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(api.listRevisions).toHaveBeenCalledWith(REVIEW.id);
    expect(api.listReferences).toHaveBeenCalledWith(REVIEW.id);

    const panel = $('[data-skill-history-panel="review"]')!;
    expect(panel.textContent).toContain('Attached references');
    expect(panel.textContent).toContain('references/checklist.md');
    expect(panel.textContent).toContain('Auto-review');
    expect(panel.textContent).toContain('Edited');
    expect(panel.textContent).toContain('Added regression checklist after code review turn');
    // Never leaks raw revId or SHA-256 hash into visible text
    expect(panel.textContent).not.toContain(REV_1.revId);
    expect(panel.textContent).not.toContain(REV_1.sha256);

    // Click reference chip → renders Markdown as safe React text (no injected <img>)
    await click($('[data-skill-reference-chip="references/checklist.md"]'));
    const preview = $('[data-skill-reference-preview="references/checklist.md"]')!;
    expect(preview.querySelector('img')).toBeNull();
    expect(preview.textContent).toContain('<img src=x onerror=alert(1)>');

    // Click 1-click Restore → calls rollbackRevision and refreshes skill list
    const restoreBtn = panel.querySelector<HTMLButtonElement>('[data-skill-restore]')!;
    await click(restoreBtn);
    expect(api.rollbackRevision).toHaveBeenCalledWith(REV_1.revId);
    expect(mockToast.success).toHaveBeenCalledWith('Restored review');
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('renders revision history and references labels in fr-CA', async () => {
    api.listRevisions.mockResolvedValue({ skillId: REVIEW.id, skillName: 'review', revisions: [REV_1] });
    api.listReferences.mockResolvedValue({ skillId: REVIEW.id, skillName: 'review', references: [REF_1] });

    await mount('fr-CA');
    const toggle = $('[data-skill-history-toggle="review"]')!;
    expect(toggle.getAttribute('title')).toBe('Historique');

    await click(toggle);
    const panel = $('[data-skill-history-panel="review"]')!;
    expect(panel.textContent).toContain('Références jointes');
    expect(panel.textContent).toContain('Révisions récentes');
    expect(panel.textContent).toContain('Révision auto');
    expect(panel.textContent).toContain('Restaurer');
  });
});
