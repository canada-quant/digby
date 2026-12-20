// @vitest-environment jsdom
/**
 * SUP-5 — an agent's Proactive tab rendered into a real DOM against a mocked
 * API. Pins: the opt-in switch (and its toast), the sources (only connected
 * ones can be switched on; a missing one says so and links to Integrations),
 * the cadence, the next pass, "Run a pass now", the findings list (a
 * checklist, a prep brief, a saved draft with its link, a decision with its
 * options and recommendation) and its actions (mark done, snooze, dismiss,
 * reopen, the status filter), the empty / off / error states, and a French
 * (fr-CA) render that carries no English.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ proactive: vi.fn(), updateProactive: vi.fn(), runProactive: vi.fn(), findings: vi.fn(), updateFinding: vi.fn() }));
vi.mock('@/lib/api/named-agents', async (orig) => {
  const real = await orig<typeof import('@/lib/api/named-agents')>();
  return { ...real, namedAgentsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { AgentProactive, withProactiveTab } from './AgentProactive';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { Finding, FindingsPage, ProactiveView } from '@/lib/api/named-agents';

const agent = { id: 'ag1', name: 'Ops buddy', status: 'active' as const };
const HOUR = 3_600_000;

const view = (over: Partial<ProactiveView> = {}): ProactiveView => ({
  agentId: 'ag1', enabled: true,
  settings: { sources: { mail: true, calendar: true, documents: false }, cadenceHours: 4, morningPass: true, workStartHour: 8, workEndHour: 18, weekdaysOnly: true, quietStartHour: 21, quietEndHour: 7 },
  available: { mail: ['google'], calendar: ['google', 'microsoft'], documents: [] },
  timezone: 'America/Toronto', timezoneKnown: true, agentStatus: 'active',
  nextPassAt: new Date(Date.now() + 3 * HOUR).toISOString(), running: false,
  lastPass: { at: new Date(Date.now() - HOUR).toISOString(), status: 'ok', stats: { trigger: 'schedule', read: { mail: 5, events: 1, docs: 0, bodies: 2 }, readErrors: 0, found: 3, new: 3, seen: 0, drafted: 1, approvals: 0, escalated: 1, held: 0, quiet: false } },
  counts: { open: 4, done: 1, dismissed: 0, snoozed: 0 },
  limits: { cadenceHours: [2, 4, 8], newPerPassMax: 6, draftsPerPassMax: 3, escalationsPerDayMax: 3, waitingThresholdDays: 3, snoozeMaxHours: 336 },
  ...over,
});

const finding = (id: string, over: Partial<Finding>): Finding => ({
  id, kind: 'deadline', status: 'open', snoozedUntil: null, source: 'gmail', title: `Finding ${id}`, summary: '', dueAt: null, action: null,
  seenCount: 1, lastSeenAt: '', resolvedAt: null, createdAt: '', ...over,
});

const FINDINGS: Finding[] = [
  finding('f1', { kind: 'deadline', title: 'Sign the vendor contract renewal', dueAt: new Date(Date.now() + 48 * HOUR).toISOString(), action: { checklist: ['Read the terms', 'Sign and send back'] } }),
  finding('f2', { kind: 'meeting', source: 'google_calendar', title: 'Prepare for the Q4 review', action: { prep: { attendees: ['Dana Lee', 'Sam'], related: [{ ref: 'D1', source: 'google_drive', id: 'doc1', title: 'Q4 numbers', link: 'https://docs.google.com/document/d/doc1' }], openQuestions: ['Is the renewal in the plan?'] } } }),
  finding('f3', { kind: 'open_loop', title: 'Lee has not answered your proposal', action: { loop: 'waiting', draft: { state: 'saved', provider: 'google', to: ['lee@partner.test'], subject: 'Re: Proposal', body: 'Hi Lee, any news?', draftId: 'r-1', link: 'https://mail.google.com/mail/u/0/#drafts' } } }),
  finding('f4', { kind: 'decision', title: 'Approve the offsite budget?', action: { escalation: { state: 'filed', questionId: 'oq_1', options: ['Approve 12k', 'Approve 8k', 'Decline'], recommendation: 'Approve 8k: it stays inside the plan.' } } }),
];
const page = (findings: Finding[], over: Partial<FindingsPage> = {}): FindingsPage => ({ findings, nextCursor: null, counts: { open: findings.length, done: 1, dismissed: 0, snoozed: 0 }, ...over });

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}
async function mount(el: ReactElement = createElement(AgentProactive, { agent })) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
  await flush();
}
const q = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const btn = (label: string | RegExp, scope: ParentNode = document) => Array.from(scope.querySelectorAll('button')).find((b) => {
  const name = b.getAttribute('aria-label') ?? b.textContent?.trim() ?? '';
  return typeof label === 'string' ? name === label : label.test(name);
}) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function choose(el: HTMLSelectElement | null, value: string) {
  if (!el) throw new Error('select not found');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}
const sourceBox = (src: string) => q(`[data-source="${src}"] input[type="checkbox"]`) as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  api.proactive.mockResolvedValue(view());
  api.findings.mockResolvedValue(page(FINDINGS));
  api.updateProactive.mockImplementation(async (_id: string, patch: any) => view({ ...patch, settings: { ...view().settings, ...(patch.sources ? { sources: { ...view().settings.sources, ...patch.sources } } : {}), ...(patch.cadenceHours ? { cadenceHours: patch.cadenceHours } : {}) } }));
  api.runProactive.mockResolvedValue({ started: true, startedAt: new Date().toISOString() });
  api.updateFinding.mockImplementation(async (_id: string, fid: string, body: any) => ({ ...FINDINGS.find((f) => f.id === fid)!, status: body.status, snoozedUntil: body.snoozeHours ? new Date(Date.now() + body.snoozeHours * HOUR).toISOString() : null }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

describe('the Proactive tab', () => {
  it('shows the switch, the next and last pass, and only connected sources as choosable', async () => {
    await mount();
    expect(api.proactive).toHaveBeenCalledWith('ag1');
    expect(api.findings).toHaveBeenCalledWith('ag1', { status: 'open', limit: 30 });
    expect(q('[data-proactive-toggle]')!.getAttribute('aria-checked')).toBe('true');
    expect(host.textContent).toContain('It never sends anything: drafts and your inbox only.');
    expect(q('[data-next-pass]')!.textContent).toMatch(/^Next pass in (about )?3 hours/);
    expect(host.textContent).toMatch(/Last pass .* ago: 3 new findings/);
    expect(sourceBox('mail')).toMatchObject({ checked: true, disabled: false });
    expect(q('[data-source="calendar"]')!.textContent).toContain('Connected: Google, Microsoft 365');
    expect(sourceBox('documents')).toMatchObject({ checked: false, disabled: true });
    expect(q('[data-source="documents"]')!.textContent).toContain('Not connected.');
    expect(q('[data-source="documents"] a')!.getAttribute('href')).toBe('/account?tab=integrations');
    expect(q('[data-timezone-note]')!.textContent).toBe('Times are in your timezone, America/Toronto.');
  });

  it('turns proactive work on, changes a source and the cadence (each saved at once)', async () => {
    api.proactive.mockResolvedValue(view({ enabled: false, nextPassAt: null, lastPass: null }));
    api.findings.mockResolvedValue(page([], { counts: { open: 0, done: 0, dismissed: 0, snoozed: 0 } }));
    await mount();
    expect(q('[data-agents-empty]')!.textContent).toContain('Proactive work is off');
    await click(q('[data-proactive-toggle]'));
    expect(api.updateProactive).toHaveBeenCalledWith('ag1', { enabled: true });
    expect(mockToast.success).toHaveBeenCalledWith('Proactive work is on.');
    await click(sourceBox('calendar'));
    expect(api.updateProactive).toHaveBeenLastCalledWith('ag1', { sources: { calendar: false } });
    await choose(host.querySelector('select') as HTMLSelectElement, '2');
    expect(api.updateProactive).toHaveBeenLastCalledWith('ag1', { cadenceHours: 2 });
    await choose(host.querySelector('select[aria-label="Quiet hours start"]') as HTMLSelectElement, '22');
    expect(api.updateProactive).toHaveBeenLastCalledWith('ag1', { quietStartHour: 22 });
  });

  it('a refused save shows the server’s reason', async () => {
    api.updateProactive.mockRejectedValue({ response: { data: { error: 'Connect mail (Gmail or Outlook) in Account → Integrations first.' } } });
    await mount();
    await click(sourceBox('mail'));
    expect(mockToast.error).toHaveBeenCalledWith('Connect mail (Gmail or Outlook) in Account → Integrations first.');
  });

  it('runs a pass now and shows it running', async () => {
    await mount();
    await click(q('[data-run-now]'));
    expect(api.runProactive).toHaveBeenCalledWith('ag1');
    expect(mockToast.success).toHaveBeenCalledWith('Pass started. Findings appear here in a minute or two.');
    expect(q('[data-run-now]')!.textContent).toContain('Running a pass…');
    expect((q('[data-run-now]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a paused agent: no run, and it says why', async () => {
    api.proactive.mockResolvedValue(view({ agentStatus: 'paused' }));
    await mount(createElement(AgentProactive, { agent: { ...agent, status: 'paused' } }));
    expect(q('[data-proactive-status]')!.textContent).toContain('Paused: no passes run until you resume Ops buddy.');
    expect((q('[data-run-now]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('lists each kind of finding with what the agent prepared or did', async () => {
    await mount();
    expect(host.querySelectorAll('[data-finding]')).toHaveLength(4);
    const deadline = q('[data-finding="f1"]')!;
    expect(deadline.textContent).toContain('Deadline');
    expect(deadline.textContent).toMatch(/Due in (about )?2 days/);
    expect(deadline.querySelector('[data-finding-checklist]')!.textContent).toContain('Sign and send back');
    const meeting = q('[data-finding="f2"] [data-finding-prep]')!;
    expect(meeting.textContent).toContain('Dana Lee, Sam');
    expect(meeting.querySelector('a')!.getAttribute('href')).toBe('https://docs.google.com/document/d/doc1');
    expect(meeting.textContent).toContain('Is the renewal in the plan?');
    const draft = q('[data-finding="f3"] [data-finding-draft="saved"]')!;
    expect(draft.textContent).toContain('Draft saved in your mail. Nothing was sent.');
    expect(draft.querySelector('[data-open-draft]')!.getAttribute('href')).toBe('https://mail.google.com/mail/u/0/#drafts');
    expect(draft.textContent).toContain('To: lee@partner.test');
    const decision = q('[data-finding="f4"] [data-finding-escalation="filed"]')!;
    expect(decision.textContent).toContain('Approve 8k');
    expect(decision.textContent).toContain('Recommendation: Approve 8k: it stays inside the plan.');
    expect(decision.querySelector('[data-answer-link]')!.getAttribute('href')).toBe('/management?tab=inbox');
  });

  it('acts on a finding: done, snooze (a day), dismiss — each leaves the open list', async () => {
    await mount();
    await click(q('[data-finding="f1"] [data-finding-action="done"]'));
    expect(api.updateFinding).toHaveBeenCalledWith('ag1', 'f1', { status: 'done' });
    expect(q('[data-finding="f1"]')).toBeNull();
    await click(q('[data-finding="f2"] [data-finding-action="snooze"]'));
    await click(q('[data-finding="f2"] [data-snooze-hours="24"]'));
    expect(api.updateFinding).toHaveBeenLastCalledWith('ag1', 'f2', { status: 'snoozed', snoozeHours: 24 });
    expect(q('[data-finding="f2"]')).toBeNull();
    await click(q('[data-finding="f4"] [data-finding-action="dismissed"]'));
    expect(api.updateFinding).toHaveBeenLastCalledWith('ag1', 'f4', { status: 'dismissed' });
    expect(host.querySelectorAll('[data-finding]')).toHaveLength(1);
    expect(q('[data-filter="done"]')!.textContent).toContain('2');
  });

  it('filters by status and reopens a dismissed finding', async () => {
    await mount();
    api.findings.mockResolvedValue(page([finding('f9', { status: 'dismissed', title: 'Old ask' })], { counts: { open: 4, done: 1, dismissed: 1, snoozed: 0 } }));
    await click(q('[data-filter="dismissed"]'));
    expect(api.findings).toHaveBeenLastCalledWith('ag1', { status: 'dismissed', limit: 30 });
    expect(q('[data-filter="dismissed"]')!.getAttribute('aria-pressed')).toBe('true');
    await click(q('[data-finding="f9"] [data-finding-action="open"]'));
    expect(api.updateFinding).toHaveBeenLastCalledWith('ag1', 'f9', { status: 'open' });
  });

  it('an empty open list while on, and an error state with Retry', async () => {
    api.findings.mockResolvedValue(page([], { counts: { open: 0, done: 0, dismissed: 0, snoozed: 0 } }));
    await mount();
    expect(q('[data-agents-empty]')!.textContent).toContain('Nothing needs you right now');
    act(() => root.unmount());
    host.remove();
    api.proactive.mockRejectedValueOnce(new Error('down'));
    await mount();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('Couldn’t load proactive work.');
    await click(btn(/Retry|Try again/i, host));
    expect(api.proactive).toHaveBeenCalledTimes(3);
    expect(q('[data-agent-proactive]')).not.toBeNull();
  });

  it('the agent page gets the Proactive tab before Settings', () => {
    const tabs = withProactiveTab([{ id: 'activity', label: 'Activity' }, { id: 'settings', label: 'Settings' }], 'Proactive');
    expect(tabs.map((x) => x.id)).toEqual(['activity', 'proactive', 'settings']);
  });
});

describe('in French (fr-CA)', () => {
  it('renders from the fr-CA catalog — no English copy left', async () => {
    await mount(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, createElement(AgentProactive, { agent })));
    const text = host.textContent ?? '';
    expect(text).toContain('Travail proactif');
    expect(text).toContain('Il n’envoie jamais rien : des brouillons et votre boîte de réception, c’est tout.');
    expect(q('[data-run-now]')!.textContent).toContain('Lancer un passage maintenant');
    expect(text).toContain('Ce qu’il parcourt');
    expect(text).toContain('Toutes les 4 heures pendant les heures de travail');
    expect(text).toContain('8 h');
    expect(q('[data-finding="f1"]')!.textContent).toContain('Échéance');
    expect(q('[data-finding="f3"]')!.textContent).toContain('Brouillon enregistré dans votre messagerie. Rien n’a été envoyé.');
    expect(q('[data-finding="f4"]')!.textContent).toContain('Recommandation : Approve 8k');
    expect(q('[data-filter="open"]')!.textContent).toContain('Ouverts');
    expect(q('[data-next-pass]')!.textContent).toMatch(/^Prochain passage dans/);
    for (const english of ['Run a pass now', 'What it looks through', 'Mark done', 'Snooze', 'Dismiss', 'Findings', 'Working hours', 'Nothing was sent']) {
      expect(text).not.toContain(english);
    }
  });
});
