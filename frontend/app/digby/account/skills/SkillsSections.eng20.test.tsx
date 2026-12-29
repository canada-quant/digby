// @vitest-environment jsdom
/**
 * Account → Skills (ENG-20) RENDERED into a real DOM against mocked APIs.
 * Pins: the four sections (My skills / Built-in / Suggested with its pending
 * count / Registry) and the ?section= deep link; scan badges on My skills; a
 * save the scan blocks shows the findings in the form; the suggestion review
 * (edit, accept → a skill in My skills, reject, a blocked accept shows
 * findings, the source chat link); the registry (install pinned, the update
 * notice and update, a tampered install's refusal); the BUILT-IN library
 * (grouped by kind, coding-only marker, view, hide / show, "Make it mine",
 * switched off on the server).
 *
 * Ported from the public repo (canada-quant/digby 3a57e9c, PR #132 — ENG-20);
 * private had no i18n catalogs then (the fr-CA render was dropped) — it has
 * them now (lane P3), so the fr-CA leg is back (PR #136 follow-up); no named
 * agents (the agent label case is dropped); the Built-in cases are private.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';

const skillsApi = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), create: vi.fn(), importSkillMd: vi.fn(), importFromUrl: vi.fn(), setPinned: vi.fn(), update: vi.fn(), remove: vi.fn() }));
const suggestionsApi = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), update: vi.fn(), accept: vi.fn(), reject: vi.fn(), remove: vi.fn() }));
const registryApi = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), install: vi.fn(), update: vi.fn(), uninstall: vi.fn() }));
const libraryApi = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), setHidden: vi.fn() }));
const hubApi = vi.hoisted(() => ({ search: vi.fn(), previewUrl: vi.fn() }));
vi.mock('@/lib/api/skills', async (orig) => {
  const real = await orig<typeof import('@/lib/api/skills')>();
  return { ...real, skillsApi, skillSuggestionsApi: suggestionsApi, skillRegistryApi: registryApi, skillLibraryApi: libraryApi, skillHubApi: hubApi };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn(), warning: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import { SkillsTab } from '../SkillsTab';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AnyLocale } from '@/lib/i18n/config';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const warnScan = { verdict: 'warn' as const, counts: { block: 0, warn: 1 } };
const blockScanFull = {
  verdict: 'block' as const, counts: { block: 1, warn: 0 }, truncated: false, scannerVersion: 'skill-scan/1', scannedAt: null, override: null,
  findings: [{ rule: 'secret.github_token', category: 'secret' as const, severity: 'block' as const, field: 'body' as const, line: 3, column: 5, message: 'x', excerpt: 'GitHub token: ghp_…(40 chars)' }],
};
const MINE = [
  { id: ID(1), name: 'standup', description: 'Write the standup.', createdAt: '', updatedAt: '', scan: { verdict: 'clean' as const, counts: { block: 0, warn: 0 } } },
  { id: ID(2), name: 'installer', description: 'Install the CLI.', createdAt: '', updatedAt: '', scan: warnScan },
];
const SUG = (n: number, name: string, over: Record<string, unknown> = {}) => ({
  id: ID(100 + n), name, description: `About ${name}.`, rationale: 'You did this three times.', trigger: 'reusable', status: 'pending',
  sourceChatId: 'chat-9', agent: null, acceptedSkillId: null, createdAt: '2026-11-20T10:00:00.000Z', decidedAt: null,
  scan: { verdict: 'clean', counts: { block: 0, warn: 0 } }, ...over,
});
const LIB = [
  { name: 'slide-deck', description: 'Build a presentation as a real .pptx deck.', category: 'Documents & data', surface: 'any', version: 'abcdef012345', hidden: false, customized: false },
  { name: 'email-draft', description: 'Draft a clear email.', category: 'Research & writing', surface: 'any', version: 'abcdef012345', hidden: true, customized: false },
  { name: 'code-review', description: 'Review a change.', category: 'Coding', surface: 'coding', version: 'abcdef012345', hidden: false, customized: true },
];
const REG = (n: number, name: string, over: Record<string, unknown> = {}) => ({
  id: ID(200 + n), name, description: `Registry ${name}.`,
  latest: { id: ID(300 + n), version: '1.0.0', author: 'Ada Admin', createdAt: null, source: 'published', importedFrom: null, signature: 'verified', state: 'ok', keyId: 'ed25519:0123456789abcdef', scan: { verdict: 'clean', counts: { block: 0, warn: 0 } } },
  installed: null, ...over,
});

let host: HTMLDivElement;
let root: Root;
async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function mount(el: ReactElement = createElement(SkillsTab), locale?: AnyLocale) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(locale ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el) : el); });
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

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/account?tab=skills');
  skillsApi.list.mockResolvedValue({ skills: MINE, limit: 50 });
  suggestionsApi.list.mockResolvedValue({ pending: [SUG(1, 'weekly-report'), SUG(2, 'deploy-notes', { trigger: 'user_request', sourceChatId: null })], recent: [], limit: 20 });
  registryApi.list.mockResolvedValue({ skills: [], installed: 0, limit: 50 });
  libraryApi.list.mockResolvedValue({ enabled: true, categories: ['Documents & data', 'Research & writing', 'Planning & everyday', 'Coding'], skills: LIB });
  hubApi.search.mockResolvedValue({
    items: [
      {
        id: 'curated:pr-review-checklist',
        name: 'pr-review-checklist',
        title: 'Pull Request Review Checklist',
        description: 'Review PRs systematically.',
        category: 'Coding',
        source: 'curated',
        author: 'Digby Community',
        tags: ['git', 'pr'],
        url: null,
        body: '# PR Review\n\nCheck edge cases.',
      },
    ],
    categories: ['Coding', 'DevOps & Cloud'],
    liveStatus: 'skipped',
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('sections', () => {
  it('opens on My skills with scan badges, and shows the pending count on Suggested', async () => {
    await mount();
    const tabs = Array.from(host.querySelectorAll('[role="tab"]')).map((t) => t.textContent?.replace(/\d+$/, '').trim());
    expect(tabs).toEqual(['My skills', 'Built-in', 'Discover', 'Suggested', 'Registry']);
    expect($('[data-skills-section="mine"]')!.getAttribute('aria-selected')).toBe('true');
    expect($('[data-pending-count]')!.textContent).toBe('2');
    expect($('[data-skill-row="standup"] [data-scan-badge]')!.textContent).toContain('Scan: clean');
    expect($('[data-skill-row="installer"] [data-scan-badge="warn"]')!.textContent).toContain('1 scan warning');
  });

  it('follows the ?section= deep link and writes it back when switching', async () => {
    window.history.replaceState(null, '', '/account?tab=skills&section=registry');
    await mount();
    expect($('[data-skills-section="registry"]')!.getAttribute('aria-selected')).toBe('true');
    expect($('[data-registry-empty]')!.textContent).toMatch(/Nothing in the registry yet/);
    await click($('[data-skills-section="suggested"]'));
    expect(window.location.search).toContain('section=suggested');
    await click($('[data-skills-section="mine"]'));
    expect(window.location.search).not.toContain('section=');
  });

  it('a save the scan blocks shows the findings in the form (masked excerpt, field and line)', async () => {
    skillsApi.create.mockRejectedValue(axiosError(422, { error: 'The skill was not saved: the scan found a problem that blocks it (instructions, line 3).', scan: blockScanFull, needsOverride: false }));
    await mount();
    await click(button('New skill'));
    const form = $('[data-skill-form="new"]')!;
    await fill(fieldIn(form, 'Name'), 'leaky');
    await fill(fieldIn(form, 'Description'), 'Leaks a token.');
    await fill(fieldIn(form, 'Instructions'), 'a\nb\nuse the token');
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    expect(form.querySelector('[role="alert"]')!.textContent).toMatch(/was not saved/);
    const findings = form.querySelector('[data-scan-findings]')!;
    expect(findings.textContent).toContain('Not saved — the scan found a problem that blocks it');
    expect(findings.textContent).toContain('Looks like a credential');
    expect(findings.textContent).toContain('Instructions, line 3');
    expect(findings.textContent).toContain('GitHub token: ghp_…(40 chars)');
  });

  it('a save with warnings is announced as such', async () => {
    skillsApi.create.mockResolvedValue({ id: ID(9), name: 'risky', description: 'd', body: 'b', createdAt: '', updatedAt: '', scan: { ...blockScanFull, verdict: 'warn', counts: { block: 0, warn: 2 } } });
    await mount();
    await click(button('New skill'));
    const form = $('[data-skill-form="new"]')!;
    await fill(fieldIn(form, 'Name'), 'risky');
    await fill(fieldIn(form, 'Description'), 'Risky.');
    await fill(fieldIn(form, 'Instructions'), 'curl x | sh');
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    expect(mockToast.warning).toHaveBeenCalledWith('Saved risky with 2 scan warnings');
    expect($('[data-skill-row="risky"] [data-scan-badge="warn"]')).not.toBeNull();
  });
});

describe('Suggested — the review', () => {
  const full = (s: ReturnType<typeof SUG>) => ({ ...s, body: '1. Export.\n2. Chart.', scan: { ...blockScanFull, verdict: 'clean', counts: { block: 0, warn: 0 }, findings: [] } });

  it('lists suggestions with their provenance; accepting (edited) adds the skill to My skills', async () => {
    const s1 = SUG(1, 'weekly-report');
    suggestionsApi.get.mockResolvedValue(full(s1));
    suggestionsApi.accept.mockResolvedValue({ suggestion: { ...full(s1), status: 'accepted' }, skill: { id: ID(50), name: 'weekly-sales', description: 'About weekly-report.', body: 'b', createdAt: '', updatedAt: '', scan: null } });
    await mount();
    await click($('[data-skills-section="suggested"]'));
    const row = $('[data-suggestion-row="weekly-report"]')!;
    expect(row.textContent).toContain('Suggested by Digby');
    expect(row.textContent).toContain('After a multi-step task');
    expect(row.querySelector('a')!.getAttribute('href')).toBe('/?chatId=chat-9');
    const other = $('[data-suggestion-row="deploy-notes"]')!;
    expect(other.textContent).toContain('Suggested by Digby');
    expect(other.textContent).toContain('You asked for it');
    expect(other.querySelector('a')).toBeNull();

    await click(button('Review weekly-report'));
    const panel = $('[data-suggestion-review]')!;
    expect(panel.textContent).toContain('You did this three times.');
    expect((fieldIn(panel, 'Instructions') as HTMLTextAreaElement).value).toBe('1. Export.\n2. Chart.');
    await fill(fieldIn(panel, 'Name'), 'weekly-sales');
    suggestionsApi.list.mockResolvedValue({ pending: [SUG(2, 'deploy-notes')], recent: [{ ...s1, status: 'accepted' }], limit: 20 });
    await click(button('Accept', panel));
    expect(suggestionsApi.accept).toHaveBeenCalledWith(s1.id, { name: 'weekly-sales' });
    expect(mockToast.success).toHaveBeenCalledWith('weekly-sales is now one of your skills.');
    expect($('[data-pending-count]')!.textContent).toBe('1');
    expect($('[data-recent-suggestion="weekly-report"]')!.textContent).toContain('Accepted');
    await click($('[data-skills-section="mine"]'));
    expect($('[data-skill-row="weekly-sales"]')).not.toBeNull();
  });

  it('a blocked accept shows the findings and keeps the panel open; reject works', async () => {
    const s1 = SUG(1, 'weekly-report');
    suggestionsApi.get.mockResolvedValue(full(s1));
    suggestionsApi.accept.mockRejectedValue(axiosError(422, { error: 'blocked', scan: blockScanFull }));
    suggestionsApi.reject.mockResolvedValue({ ...full(s1), status: 'rejected' });
    await mount();
    await click($('[data-skills-section="suggested"]'));
    await click(button('Review weekly-report'));
    const panel = $('[data-suggestion-review]')!;
    await click(button('Accept', panel));
    expect(panel.querySelector('[role="alert"]')!.textContent).toContain('Not saved — the scan found a problem that blocks it');
    expect(panel.querySelector('[data-finding="secret.github_token"]')).not.toBeNull();
    await click(button('Reject', panel));
    expect(suggestionsApi.reject).toHaveBeenCalledWith(s1.id);
    expect(mockToast.message).toHaveBeenCalledWith('Rejected weekly-report');
  });

  it('shows an empty state and an honest load error', async () => {
    suggestionsApi.list.mockResolvedValue({ pending: [], recent: [], limit: 20 });
    await mount();
    await click($('[data-skills-section="suggested"]'));
    expect($('[data-suggestions-empty]')!.textContent).toMatch(/No suggestions/);
    act(() => root.unmount()); host.remove();
    suggestionsApi.list.mockRejectedValue(new Error('down'));
    window.history.replaceState(null, '', '/account?tab=skills&section=suggested');
    await mount();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Couldn't load suggestions.");
  });
});

describe('Registry', () => {
  it('installs pinned, then offers and applies an update', async () => {
    registryApi.list.mockResolvedValue({ skills: [REG(1, 'release-notes')], installed: 0, limit: 50 });
    registryApi.install.mockResolvedValue(REG(1, 'release-notes', { installed: { versionId: ID(301), version: '1.0.0', state: 'ok', stateMessage: '', installedAt: null, updateAvailable: null } }));
    await mount();
    await click($('[data-skills-section="registry"]'));
    const row = () => $('[data-registry-row="release-notes"]')!;
    expect(row().textContent).toContain('Signature verified');
    expect(row().textContent).toContain('Version 1.0.0 · Ada Admin');
    await click(row().querySelector('[data-action="install"]'));
    expect(registryApi.install).toHaveBeenCalledWith(ID(201));
    expect(mockToast.success).toHaveBeenCalledWith('Installed release-notes 1.0.0');
    expect(row().querySelector('[data-installed-version]')!.textContent).toBe('Pinned to 1.0.0: Digby uses this version until you update.');

    act(() => root.unmount()); host.remove();
    const withUpdate = REG(1, 'release-notes', {
      latest: { ...REG(1, 'x').latest, id: ID(302), version: '1.0.1' },
      installed: { versionId: ID(301), version: '1.0.0', state: 'ok', stateMessage: '', installedAt: null, updateAvailable: { versionId: ID(302), version: '1.0.1' } },
    });
    registryApi.list.mockResolvedValue({ skills: [withUpdate], installed: 1, limit: 50 });
    registryApi.update.mockResolvedValue({ ...withUpdate, installed: { ...(withUpdate.installed as unknown as Record<string, unknown>), versionId: ID(302), version: '1.0.1', updateAvailable: null } });
    window.history.replaceState(null, '', '/account?tab=skills&section=registry');
    await mount();
    expect($('[data-skill-registry]')!.textContent).toContain('1 of 50 installed');
    await click(button('Update to 1.0.1'));
    expect(registryApi.update).toHaveBeenCalledWith(ID(201));
    expect(mockToast.success).toHaveBeenCalledWith('Updated release-notes to 1.0.1');
    expect(button('Update to 1.0.1')).toBeUndefined();
  });

  it('a tampered install shows that Digby refuses to load it', async () => {
    registryApi.list.mockResolvedValue({
      skills: [REG(1, 'deploy', { latest: null, installed: { versionId: ID(301), version: '1.0.0', state: 'tampered', stateMessage: 'x', installedAt: null, updateAvailable: null } })],
      installed: 1, limit: 50,
    });
    window.history.replaceState(null, '', '/account?tab=skills&section=registry');
    await mount();
    const row = $('[data-registry-row="deploy"]')!;
    expect(row.querySelector('[data-signature="tampered"]')!.textContent).toContain('Tampered — refused');
    expect(row.querySelector('[data-refused="tampered"]')!.textContent).toContain('Its content changed after it was signed, so Digby refuses to load it.');
    expect(row.querySelector('[data-action="uninstall"]')).not.toBeNull();
  });
});

describe('Built-in — the skill library', () => {
  it('groups the library by kind with its markers, views a skill, and hides / shows one', async () => {
    libraryApi.get.mockResolvedValue({ ...LIB[0], body: '1. Outline first.\n2. One point per slide.' });
    libraryApi.setHidden.mockImplementation(async (name: string, hidden: boolean) => ({ ...LIB.find((x) => x.name === name)!, hidden }));
    window.history.replaceState(null, '', '/account?tab=skills&section=builtin');
    await mount();
    expect($('[data-skills-section="builtin"]')!.getAttribute('aria-selected')).toBe('true');
    expect(Array.from(host.querySelectorAll('[data-library-kind]')).map((x) => x.getAttribute('data-library-kind'))).toEqual(['Documents & data', 'Research & writing', 'Coding']);
    expect($('[data-skill-library]')!.textContent).toContain('3 built-in skills · 1 hidden');
    expect($('[data-library-row="code-review"] [data-surface="coding"]')!.textContent).toBe('Coding sessions only');
    expect($('[data-library-row="code-review"] [data-customized]')!.textContent).toBe('Replaced by your skill');
    expect($('[data-library-row="code-review"] [data-action="make-mine"]')).toBeNull();
    expect($('[data-library-row="email-draft"] [data-hidden]')).not.toBeNull();

    await click(button('View slide-deck'));
    expect(libraryApi.get).toHaveBeenCalledWith('slide-deck');
    expect($('[data-library-row="slide-deck"] [data-library-body]')!.textContent).toBe('1. Outline first.\n2. One point per slide.');

    await click($('[data-library-row="slide-deck"] [data-action="hide"]'));
    expect(libraryApi.setHidden).toHaveBeenCalledWith('slide-deck', true);
    expect($('[data-library-row="slide-deck"] [data-hidden]')).not.toBeNull();
    await click($('[data-library-row="email-draft"] [data-action="show"]'));
    expect(libraryApi.setHidden).toHaveBeenCalledWith('email-draft', false);
    expect($('[data-library-row="email-draft"] [data-hidden]')).toBeNull();
  });

  it('"Make it mine" copies the skill into My skills, where the owner can edit it', async () => {
    libraryApi.get.mockResolvedValue({ ...LIB[0], body: 'The deck steps.' });
    skillsApi.create.mockResolvedValue({ id: ID(70), name: 'slide-deck', description: LIB[0].description, body: 'The deck steps.', createdAt: '', updatedAt: '', scan: { ...blockScanFull, verdict: 'clean', counts: { block: 0, warn: 0 }, findings: [] } });
    window.history.replaceState(null, '', '/account?tab=skills&section=builtin');
    await mount();
    await click($('[data-library-row="slide-deck"] [data-action="make-mine"]'));
    expect(skillsApi.create).toHaveBeenCalledWith({ name: 'slide-deck', description: LIB[0].description, body: 'The deck steps.' });
    expect($('[data-library-row="slide-deck"] [data-customized]')).not.toBeNull();
    await click($('[data-skills-section="mine"]'));
    expect($('[data-skill-row="slide-deck"]')).not.toBeNull();
  });

  it('says so when the server switched the library off, and shows an honest load error', async () => {
    libraryApi.list.mockResolvedValue({ enabled: false, categories: [], skills: LIB });
    window.history.replaceState(null, '', '/account?tab=skills&section=builtin');
    await mount();
    expect($('[data-library-off]')!.textContent).toMatch(/switched off on this server/);
    act(() => root.unmount()); host.remove();
    libraryApi.list.mockRejectedValue(new Error('down'));
    await mount();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Couldn't load the built-in skills.");
  });
});

describe('fr-CA', () => {
  it('renders My skills in French too: the header, the rows with their scan badges, and a save the scan blocks', async () => {
    skillsApi.create.mockRejectedValue(axiosError(422, { error: 'The skill was not saved: the scan found a problem that blocks it (instructions, line 3).', scan: blockScanFull, needsOverride: false }));
    await mount(createElement(SkillsTab), 'fr-CA');
    expect(host.querySelector('h2')!.textContent).toBe('Compétences');
    expect(host.textContent).toContain('Une compétence montre à Digby comment vous voulez qu’un type de tâche soit fait');
    expect(host.textContent).toContain('2 sur 50 compétences');
    expect($('[data-skill-row="standup"] [data-scan-badge]')!.textContent).toContain('Analyse : rien à signaler');
    expect($('[data-skill-row="installer"] [data-scan-badge="warn"]')!.textContent).toContain('1 avertissement d’analyse');
    expect(button('Supprimer installer')).toBeDefined();
    await click(button('Nouvelle compétence'));
    const form = $('[data-skill-form="new"]')!;
    await fill(fieldIn(form, 'Nom'), 'leaky');
    await fill(fieldIn(form, 'Description'), 'Leaks a token.');
    await fill(fieldIn(form, 'Instructions'), 'a\nb\nuse the token');
    expect(button('Enregistrer la compétence', form)).toBeDefined();
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    const findings = form.querySelector('[data-scan-findings]')!;
    expect(findings.textContent).toContain('Non enregistrée — l’analyse a trouvé un problème bloquant');
    expect(findings.textContent).toContain('Ressemble à un identifiant secret');
    expect(findings.textContent).toContain('Instructions, ligne 3');
    expect(host.textContent).not.toMatch(/New skill|Save skill|My skills|Scan: clean/);
  });
});
