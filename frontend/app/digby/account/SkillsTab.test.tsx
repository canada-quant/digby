// @vitest-environment jsdom
/**
 * Account → Skills (ENG-6) — the manage UI RENDERED into a real DOM against a
 * mocked skills API. Pins: the list (names + descriptions, no bodies fetched),
 * create, import a SKILL.md (with the ignored-keys note), edit (the body is
 * fetched on open) / rename, delete behind a confirm, client-side bounds and
 * duplicate checks, the server's 409 on the name field, the 50 cap, an honest
 * load error, and that a skill's text is shown as text.
 *
 * Ported from the public repo (canada-quant/digby b9dda22, PR #90 — ENG-6).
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
  importFromUrl: vi.fn(),
  setPinned: vi.fn(),
}));
const roiApi = vi.hoisted(() => ({
  getRoi: vi.fn(),
  getCurator: vi.fn(),
  learn: vi.fn(),
  curatorAction: vi.fn(),
  mergeOverlap: vi.fn(),
  dismissOverlap: vi.fn(),
}));
const hubApi = vi.hoisted(() => ({
  search: vi.fn(),
  previewUrl: vi.fn(),
}));
vi.mock('@/lib/api/skills', async (orig) => {
  const real = await orig<typeof import('@/lib/api/skills')>();
  // ENG-20: the Suggested badge reads the suggestion list at mount — an empty one here.
  return {
    ...real,
    skillsApi: api,
    skillRoiApi: roiApi,
    skillHubApi: hubApi,
    skillSuggestionsApi: { ...real.skillSuggestionsApi, list: async () => ({ pending: [], recent: [], limit: 20 }) },
  };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
// The fr-CA leg mounts the LocaleProvider, which reads the app router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: () => {} }));

import { SkillsTab, validateSkillDraft } from './SkillsTab';
import type { SkillCurationReport } from '@/lib/api/skills';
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

const EMPTY_CURATOR_REPORT = {
  generatedAt: '2026-12-01T12:00:00.000Z',
  windowDays: 90,
  nonDestructive: true as const,
  summary: { totalTracked: 0, keepCount: 0, proposeEditCount: 0, proposeRetireCount: 0, highRoiCount: 0 },
  skills: [],
  keep: [],
  proposeEdit: [],
  proposeRetire: [],
};

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const fn of Object.values(api)) fn.mockReset();
  for (const fn of Object.values(roiApi)) fn.mockReset();
  for (const fn of Object.values(hubApi)) fn.mockReset();
  for (const fn of Object.values(mockToast)) fn.mockReset();
  api.list.mockResolvedValue({ skills: [REVIEW, STANDUP], limit: 50 });
  api.listRevisions.mockResolvedValue({ skillId: REVIEW.id, skillName: REVIEW.name, revisions: [] });
  api.listReferences.mockResolvedValue({ skillId: REVIEW.id, skillName: REVIEW.name, references: [] });
  roiApi.getRoi.mockResolvedValue(EMPTY_CURATOR_REPORT);
  roiApi.getCurator.mockResolvedValue(EMPTY_CURATOR_REPORT);
  hubApi.search.mockResolvedValue({
    items: [],
    categories: ['coding', 'research'],
    total: 0,
    liveStatus: 'skipped',
  });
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

// Lane P3 (2026-11-22): every string comes from the `skills` catalog (public 8ad9e0c, PR #136).
describe('Canadian French', () => {
  it('the tab, its sections, the list and the validation messages render from fr-CA', async () => {
    const { LocaleProvider } = await import('@/lib/i18n/client');
    const { localeMessages } = await import('@/lib/i18n/messages');
    const { frCA } = await import('@/lib/i18n/catalogs/fr-CA');
    const { createTranslator } = await import('@/lib/i18n/translate');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, createElement(SkillsTab))); });
    await flush();
    expect(host.querySelector('h2')!.textContent).toBe('Compétences');
    expect(host.textContent).toContain('celle du dépôt l’emporte');
    expect(host.querySelector('code')!.textContent).toBe('.digby/skills'); // paths are code, never translated
    expect(Array.from(host.querySelectorAll('[role="tab"]')).map((x) => x.textContent)).toEqual(['Mes compétences', 'Intégrées', 'Découvrir', 'Suggérées', 'Registre']);
    expect(host.textContent).toContain('2 sur 50 compétences');
    expect(host.textContent).not.toMatch(/My skills|New skill|of 50 skills/);
    const fr = createTranslator('skills', 'fr-CA', frCA);
    expect(validateSkillDraft({ name: 'a', description: 'one\ntwo', body: 'b' }, fr).description).toBe(frCA.skills.descriptionOneLine);
  });
});

describe('states and focus order (i18n follow-up)', () => {
  const field = (form: Element, label: string) => {
    const l = Array.from(form.querySelectorAll('label')).find((x) => x.textContent === label)!;
    return document.getElementById(l.htmlFor) as HTMLInputElement | HTMLTextAreaElement;
  };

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

describe('fr-CA (i18n follow-up)', () => {
  const NBSP = ' ';
  const field = (form: Element, label: string) => {
    const l = Array.from(form.querySelectorAll('label')).find((x) => x.textContent === label)!;
    return document.getElementById(l.htmlFor) as HTMLInputElement | HTMLTextAreaElement;
  };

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

describe('Skill ROI badges, 90-Day Curator & Teach / Capture form (Wave 1B · B5c)', () => {
  const SAMPLE_REPORT: SkillCurationReport = {
    generatedAt: '2026-12-01T12:00:00.000Z',
    windowDays: 90,
    nonDestructive: true as const,
    summary: { totalTracked: 2, keepCount: 1, proposeEditCount: 0, proposeRetireCount: 1, highRoiCount: 1 },
    skills: [
      {
        skillKey: 'review',
        title: 'review',
        source: 'user_skill' as const,
        skillId: REVIEW.id,
        learningId: null,
        stats: {
          skillKey: 'review', verifiedCompletions: 6, ownerEdits: 0, rejections: 0, errors: 0,
          avgLatencyMs: 900, firstUsedAt: '2026-11-01T00:00:00Z', lastUsedAt: '2026-11-30T00:00:00Z',
          lastNote: null, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-30T00:00:00Z',
        },
        roi: { score: 88, tier: 'high' as const, totalOutcomes: 6, verifiedCompletionRate: 1, negativeRate: 0, daysSinceLastUse: 1, reason: 'High ROI' },
        action: 'keep' as const,
        recommendation: 'High verified ROI (score 88/100 across 6 runs). Keep active.',
      },
      {
        skillKey: 'standup',
        title: 'standup',
        source: 'user_skill' as const,
        skillId: STANDUP.id,
        learningId: null,
        stats: {
          skillKey: 'standup', verifiedCompletions: 1, ownerEdits: 0, rejections: 0, errors: 0,
          avgLatencyMs: 500, firstUsedAt: '2026-08-01T00:00:00Z', lastUsedAt: '2026-08-15T00:00:00Z',
          lastNote: null, createdAt: '2026-08-01T00:00:00Z', updatedAt: '2026-08-15T00:00:00Z',
        },
        roi: { score: 42, tier: 'stale' as const, totalOutcomes: 1, verifiedCompletionRate: 1, negativeRate: 0, daysSinceLastUse: 108, reason: 'Unused for 108 days' },
        action: 'propose_retire' as const,
        recommendation: 'Unused for 108 days. Review whether to retire or refresh "standup" — nothing has been deleted automatically.',
      },
    ],
    keep: [],
    proposeEdit: [],
    proposeRetire: [],
  };
  SAMPLE_REPORT.keep = [SAMPLE_REPORT.skills[0]];
  SAMPLE_REPORT.proposeRetire = [SAMPLE_REPORT.skills[1]];

  it('renders compact ROI score & tier badges on skill rows and keeps the 90-Day Curator collapsed by default', async () => {
    roiApi.getRoi.mockResolvedValue(SAMPLE_REPORT);
    roiApi.getCurator.mockResolvedValue(SAMPLE_REPORT);
    await mount();

    const reviewRow = $('[data-skill-row="review"]')!;
    expect(reviewRow.querySelector('[data-roi-badge="high"]')!.textContent).toContain('ROI 88 · High ROI');
    const standupRow = $('[data-skill-row="standup"]')!;
    expect(standupRow.querySelector('[data-roi-badge="stale"]')!.textContent).toContain('ROI 42 · Stale');

    // Progressive disclosure: Curator card starts collapsed
    const toggle = $('[data-curator-toggle]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('90-Day Skill Curator');
    expect(toggle.textContent).toContain('1 skill needs attention');
    expect(toggle.textContent).toContain('1 high ROI');
    expect($('[data-curator-panel]')).toBeNull();

    // Expanding fetches fresh curator report and shows 1-click Keep / Archive controls
    await click(toggle);
    expect(roiApi.getCurator).toHaveBeenCalledTimes(1);
    expect($('[data-curator-panel]')).not.toBeNull();
    expect($('[data-curator-row="standup"]')!.textContent).toContain('Unused for 108 days');
  });

  it('1-click Keep and 1-click Archive call curatorAction and sync My skills list', async () => {
    roiApi.getRoi.mockResolvedValue(SAMPLE_REPORT);
    roiApi.getCurator.mockResolvedValue(SAMPLE_REPORT);
    roiApi.curatorAction.mockResolvedValueOnce({
      skillKey: 'standup', action: 'keep', archived: false, deletedSkillId: null,
      stats: SAMPLE_REPORT.skills[1].stats,
      roi: { ...SAMPLE_REPORT.skills[1].roi, tier: 'neutral', daysSinceLastUse: 0 },
    });

    await mount();
    await click($('[data-curator-toggle]'));
    await click($('[data-curator-keep="standup"]'));
    expect(roiApi.curatorAction).toHaveBeenCalledWith('standup', 'keep');
    expect(mockToast.success).toHaveBeenCalledWith('Kept standup active for another 90 days');

    // Archive requires inline confirmation before removing an owned UserSkill
    roiApi.curatorAction.mockResolvedValueOnce({
      skillKey: 'standup', action: 'archive', archived: true, deletedSkillId: STANDUP.id,
      stats: SAMPLE_REPORT.skills[1].stats,
      roi: SAMPLE_REPORT.skills[1].roi,
    });
    roiApi.getCurator.mockResolvedValueOnce(EMPTY_CURATOR_REPORT);
    await click($('[data-curator-archive="standup"]'));
    expect(roiApi.curatorAction).not.toHaveBeenCalledWith('standup', 'archive');
    await click($('[data-curator-archive-confirm="standup"]'));
    expect(roiApi.curatorAction).toHaveBeenCalledWith('standup', 'archive');
    expect(mockToast.success).toHaveBeenCalledWith('Archived standup');
    expect(rows()).toEqual(['review']);
  });

  it('Teach / Capture skill form validates locally and posts to skillRoiApi.learn', async () => {
    roiApi.learn.mockResolvedValue({
      id: 'lrn_123',
      key: 'release_notes_style',
      title: 'Release notes style',
      instruction: 'Group PRs by user impact and omit internal refactors.',
      triggerHint: 'drafting release notes',
      status: 'proposed',
      secretsRedacted: true,
      roi: { score: 50, tier: 'neutral', totalOutcomes: 0, verifiedCompletionRate: null, negativeRate: null, daysSinceLastUse: 0, reason: '' },
    });

    await mount();
    await click(button('Teach / Capture skill'));
    const form = $('[data-skill-learn]')!;
    await submit(form);
    expect(roiApi.learn).not.toHaveBeenCalled();
    expect(form.textContent).toContain('Give this skill a short title.');

    await fill(field(form, 'Skill title'), 'Release notes style');
    await fill(field(form, 'When to use (optional)'), 'drafting release notes');
    await fill(field(form, 'Workflow or rule'), 'Group PRs by user impact and omit internal refactors.');
    await submit(form);

    expect(roiApi.learn).toHaveBeenCalledWith({
      title: 'Release notes style',
      triggerHint: 'drafting release notes',
      instruction: 'Group PRs by user impact and omit internal refactors.',
    });
    expect($('[data-skill-learn]')).toBeNull();
    expect(mockToast.success).toHaveBeenCalledWith('Captured skill draft Release notes style (credentials scrubbed)');
  });

  it('renders ROI badges, 90-Day Curator, and Teach / Capture form in fr-CA', async () => {
    roiApi.getRoi.mockResolvedValue(SAMPLE_REPORT);
    roiApi.getCurator.mockResolvedValue(SAMPLE_REPORT);
    await mount('fr-CA');

    expect($('[data-skill-row="review"]')!.textContent).toContain('Rendement élevé');
    expect($('[data-curator-toggle]')!.textContent).toContain('Conservateur de compétences (90 jours)');
    await click($('[data-curator-toggle]'));
    expect($('[data-curator-panel]')!.textContent).toContain('Inutilisées depuis 90 jours et plus');
    expect($('[data-curator-keep="standup"]')!.textContent).toContain('Conserver');
    expect($('[data-curator-archive="standup"]')!.textContent).toContain('Archiver');

    await click(button('Enseigner / Capturer une compétence'));
    expect($('[data-skill-learn]')!.textContent).toContain('Capturer la compétence');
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

describe('Skill Curator Pinning, Overlap Merge & Discover Hub', () => {
  it('toggles Pin/Unpin on a skill row and merges or dismisses overlapping skills in Curator', async () => {
    const OVERLAP_PAIR = {
      pairKey: 'review|standup',
      primaryId: REVIEW.id,
      primaryName: 'review',
      primaryDescription: REVIEW.description,
      secondaryId: STANDUP.id,
      secondaryName: 'standup',
      secondaryDescription: STANDUP.description,
      similarity: 0.62,
      sharedTopics: ['review', 'standup'],
      reason: 'High overlap (62%) between "review" and "standup".',
    };
    const OVERLAP_REPORT: SkillCurationReport = {
      ...EMPTY_CURATOR_REPORT,
      proposeMerge: [OVERLAP_PAIR],
      pinnedNames: [],
    };
    const PINNED_REPORT: SkillCurationReport = {
      ...OVERLAP_REPORT,
      pinnedNames: ['review'],
    };
    roiApi.getRoi.mockResolvedValueOnce(OVERLAP_REPORT).mockResolvedValue(PINNED_REPORT);
    roiApi.getCurator.mockResolvedValueOnce(PINNED_REPORT).mockResolvedValue({
      ...EMPTY_CURATOR_REPORT,
      proposeMerge: [],
      pinnedNames: ['review'],
    });
    api.setPinned.mockResolvedValueOnce({ skillId: REVIEW.id, skillName: 'review', pinned: true });
    roiApi.mergeOverlap.mockResolvedValueOnce({
      mergedSkill: { ...REVIEW, body: 'Combined body.' },
      removedSkillId: STANDUP.id,
      removedSkillName: 'standup',
      secretsRedacted: false,
      scan: { verdict: 'clean', counts: { block: 0, warn: 0 }, findings: [], truncated: false, scannerVersion: '1', scannedAt: null, override: null },
    });

    await mount();
    expect($('[data-skill-pinned="review"]')).toBeNull();
    await click($('[data-skill-pin="review"]'));
    expect(api.setPinned).toHaveBeenCalledWith(REVIEW.id, true);
    expect($('[data-skill-pinned="review"]')).not.toBeNull();

    // Expand curator and click Merge
    await click($('[data-curator-toggle]'));
    expect($('[data-curator-merge-row="review|standup"]')).not.toBeNull();
    await click($('[data-curator-merge="review|standup"]'));
    expect(roiApi.mergeOverlap).toHaveBeenCalledWith(REVIEW.id, STANDUP.id);
    expect(rows()).toEqual(['review']);
  });

  it('opens Discover tab, installs a curated catalog skill, and previews + imports a SKILL.md URL', async () => {
    const CURATED_ITEM = {
      id: 'curated:incident-triage',
      name: 'incident-triage',
      title: 'Incident Triage',
      description: 'Structured incident triage checklist.',
      category: 'DevOps & Cloud' as const,
      author: 'Digby Curated',
      tags: ['ops', 'incident'],
      source: 'curated' as const,
      url: null,
      body: '1. Assess blast radius.\n2. Mitigate.',
    };
    hubApi.search.mockResolvedValue({
      items: [CURATED_ITEM],
      categories: ['Coding', 'DevOps & Cloud'],
      liveStatus: 'skipped',
    });
    api.create.mockResolvedValueOnce({
      id: '00000000-0000-4000-8000-000000000099',
      name: 'incident-triage',
      description: CURATED_ITEM.description,
      body: CURATED_ITEM.body,
      createdAt: '',
      updatedAt: '',
    });
    hubApi.previewUrl.mockResolvedValueOnce({
      sourceUrl: 'https://raw.githubusercontent.com/example/repo/main/SKILL.md',
      resolvedUrl: 'https://raw.githubusercontent.com/example/repo/main/SKILL.md',
      name: 'release-check',
      description: 'Check release artifacts.',
      body: 'Verify checksums before publishing.',
      ignoredKeys: [],
      secretsRedacted: false,
      scan: { verdict: 'clean', counts: { block: 0, warn: 0 }, findings: [], truncated: false, scannerVersion: '1', scannedAt: null, override: null },
    });
    api.importFromUrl.mockResolvedValueOnce({
      id: '00000000-0000-4000-8000-000000000100',
      name: 'release-check',
      description: 'Check release artifacts.',
      body: 'Verify checksums before publishing.',
      ignoredKeys: [],
      sourceUrl: 'https://raw.githubusercontent.com/example/repo/main/SKILL.md',
      resolvedUrl: 'https://raw.githubusercontent.com/example/repo/main/SKILL.md',
      createdAt: '',
      updatedAt: '',
    });

    await mount();
    await click($('#skills-tab-hub'));
    expect($('[data-skill-hub]')).not.toBeNull();
    expect($('[data-hub-row="incident-triage"]')).not.toBeNull();

    // 1-click install curated skill
    await click($('[data-hub-install="incident-triage"]'));
    expect(api.create).toHaveBeenCalledWith({
      name: 'incident-triage',
      description: CURATED_ITEM.description,
      body: CURATED_ITEM.body,
    });

    // URL security preview + install
    const urlInput = $('[data-hub-url-form] input[type="url"]') as HTMLInputElement;
    await fill(urlInput, 'https://raw.githubusercontent.com/example/repo/main/SKILL.md');
    await submit($('[data-hub-url-form]')!);
    expect(hubApi.previewUrl).toHaveBeenCalledWith('https://raw.githubusercontent.com/example/repo/main/SKILL.md');
    expect($('[data-hub-preview]')!.textContent).toContain('release-check');
    await click($('[data-hub-install-preview]'));
    expect(api.importFromUrl).toHaveBeenCalledWith('https://raw.githubusercontent.com/example/repo/main/SKILL.md');
  });

  it('surfaces backups for merged/removed skills via listAllRevisions and restores them in one click', async () => {
    window.history.replaceState({}, '', '/account?tab=skills');
    api.listAllRevisions.mockResolvedValue({
      revisions: [
        {
          revId: 'rev-removed-1',
          sha256: 'abc123',
          skillName: 'merged-secondary',
          skillId: '00000000-0000-4000-8000-000000000055',
          previousDescription: 'Secondary skill',
          nextDescription: 'Secondary skill',
          previousBody: '# Secondary',
          nextBody: '# Secondary',
          references: null,
          previousReferences: null,
          reason: 'Safety backup before merging into "review" via Skill Curator',
          createdAt: '2026-12-29T00:00:00.000Z',
          source: 'pre_rollback',
          rollbackOfRevId: null,
        },
      ],
    });
    api.rollbackRevision.mockResolvedValueOnce({
      rolledBackRevId: 'rev-removed-1',
      mode: 'restore',
      safetyRevId: 'rev-restore-2',
      rollbackRevId: 'rev-restore-2',
      skill: {
        id: '00000000-0000-4000-8000-000000000056',
        name: 'merged-secondary',
        description: 'Secondary skill',
        body: '# Secondary',
        createdAt: '',
        updatedAt: '',
        scan: null,
      },
      revision: { revId: 'rev-restore-2' },
    });

    await mount();
    expect($('[data-removed-skill-backups]')).not.toBeNull();
    expect($('[data-removed-backup-row="merged-secondary"]')).not.toBeNull();
    await click($('[data-restore-removed-skill="merged-secondary"]'));
    expect(api.rollbackRevision).toHaveBeenCalledWith('rev-removed-1', 'restore_next');
    expect(rows()).toContain('merged-secondary');
  });
});
