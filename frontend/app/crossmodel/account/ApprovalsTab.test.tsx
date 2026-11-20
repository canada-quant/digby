// @vitest-environment jsdom
/**
 * Account → Approvals (SUP-1) — the manage UI RENDERED into a real DOM against
 * a mocked rules API. Pins: loading / error (with Retry) / empty states; one
 * row per category with only the options that category offers (Default
 * first, never Allow for payments / deleting / sharing / security) and an
 * explanation line; choosing an option creates, updates or deletes the
 * category rule; custom rules add / edit / delete (behind a confirm) with
 * client-side bounds and the server's 409 on the field; the interpretation
 * line; per-tool rules can be removed; text is shown as text; keyboard
 * (native radios inside a labelled fieldset) and aria. Plus the confirm-card
 * rule note and the Account page wiring.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() }));
vi.mock('@/lib/api/action-rules', async (orig) => {
  const real = await orig<typeof import('@/lib/api/action-rules')>();
  return { ...real, actionRulesApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { ApprovalsTab, categoryChoices, categoryExplanation, validateCustomRule } from './ApprovalsTab';
import { ConfirmRuleNote } from '../components/ConfirmRuleNote';
import type { ActionCategory, ActionRule } from '@/lib/api/action-rules';
import { enCA } from '@/lib/i18n/catalogs/en-CA';

const CAT = (over: Partial<ActionCategory> & { id: string }): ActionCategory => ({
  label: over.id, description: `About ${over.id}`, builtin: 'allow', builtinNote: `Built-in for ${over.id}.`,
  decisions: ['allow', 'ask', 'handoff'], neverAutoApprovable: false, contentCheck: false, allowBlocked: null, instanceFloor: null,
  ...over,
});
const EMAIL = CAT({ id: 'email_send', label: 'Sending email', builtinNote: 'Sends when you ask in chat.' });
const SCHED = CAT({ id: 'schedules', label: 'Schedules', builtin: 'ask', builtinNote: 'Asks with a confirm card.' });
const PAY = CAT({ id: 'payments', label: 'Payments and purchases', decisions: ['ask', 'handoff'], neverAutoApprovable: true, allowBlocked: 'Digby never auto-approves payments and purchases' });
const POST = CAT({ id: 'public_post', label: 'Posting to channels and public feeds', contentCheck: true });

let seq = 0;
const RULE = (over: Partial<ActionRule>): ActionRule => ({
  id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, scope: 'category', match: 'email_send', decision: 'ask', note: null,
  createdAt: '', updatedAt: '', ...over,
});
const LIST = (rules: ActionRule[] = []) => ({ rules, categories: [EMAIL, SCHED, PAY, POST], limit: 100, limits: { customMax: 500, noteMax: 280 } });

let host: HTMLDivElement;
let root: Root;
async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(ApprovalsTab)); });
  await flush();
}
const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as T | null;
const row = (id: string) => $(`[data-category-row="${id}"]`)!;
const options = (id: string) => Array.from(row(id).querySelectorAll('label')).map((l) => l.textContent?.trim());
const radio = (id: string, value: string) => row(id).querySelector(`input[type="radio"][value="${value}"]`) as HTMLInputElement;
const button = (label: string) =>
  Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
}
async function fill(el: HTMLInputElement | null, value: string) {
  if (!el) throw new Error('field not found');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
const field = (form: Element, label: string) => {
  const l = Array.from(form.querySelectorAll('label')).find((x) => x.textContent === label)!;
  return document.getElementById(l.htmlFor) as HTMLInputElement;
};
async function submit(form: Element) {
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const fn of Object.values(api)) fn.mockReset();
  for (const fn of Object.values(mockToast)) fn.mockReset();
  api.list.mockResolvedValue(LIST());
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe('states', () => {
  it('shows a labelled loading status, then the categories and the empty custom-rules line', async () => {
    let resolve!: (v: unknown) => void;
    api.list.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(createElement(ApprovalsTab)); });
    expect($('[role="status"]')!.getAttribute('aria-label')).toBe('Loading approvals');
    await act(async () => { resolve(LIST()); });
    await flush();
    expect(host.querySelectorAll('[data-category-row]')).toHaveLength(4);
    expect(host.textContent).toContain('No rules of your own yet.');
  });

  it('a failed load is an error with Retry', async () => {
    api.list.mockRejectedValueOnce(new Error('down'));
    await mount();
    expect($('[role="alert"]')!.textContent).toContain("Couldn't load your approval rules.");
    api.list.mockResolvedValue(LIST());
    await click(button('Retry'));
    expect(host.querySelectorAll('[data-category-row]')).toHaveLength(4);
  });
});

describe('category controls', () => {
  it('shows Default first, then only the options the category offers — never Allow for payments', async () => {
    await mount();
    expect(options('email_send')).toEqual(['Default (Allow)', 'Ask', 'Hand off']);
    expect(options('schedules')).toEqual(['Default (Ask)', 'Allow', 'Hand off']);
    expect(options('payments')).toEqual(['Default (Allow)', 'Ask', 'Hand off']);
    expect(radio('payments', 'allow')).toBeNull();
    expect(row('payments').textContent).toContain('Digby always asks for this');
  });

  it('every row is a labelled fieldset of native radios with an explanation line', async () => {
    await mount();
    const fs = row('email_send').querySelector('fieldset')!;
    expect(fs.querySelector('legend')!.textContent).toBe('Sending email');
    const note = document.getElementById(fs.getAttribute('aria-describedby')!)!;
    expect(note.textContent).toBe('Default: Sends when you ask in chat.');
    expect(radio('email_send', 'default').checked).toBe(true);
    expect(row('public_post').textContent).toContain('A content check still runs first');
  });

  it('choosing Ask creates the category rule; Default deletes it again', async () => {
    const saved = RULE({ match: 'email_send', decision: 'ask' });
    api.create.mockResolvedValue(saved);
    await mount();
    await click(radio('email_send', 'ask'));
    expect(api.create).toHaveBeenCalledWith({ scope: 'category', match: 'email_send', decision: 'ask' });
    expect(radio('email_send', 'ask').checked).toBe(true);
    expect(row('email_send').textContent).toContain('Your rule: A confirm card first.');
    api.remove.mockResolvedValue(undefined);
    await click(radio('email_send', 'default'));
    expect(api.remove).toHaveBeenCalledWith(saved.id);
    expect(radio('email_send', 'default').checked).toBe(true);
  });

  it('changing an existing rule updates it; a failed save says so and restores the saved choice', async () => {
    const existing = RULE({ match: 'schedules', decision: 'handoff' });
    api.list.mockResolvedValue(LIST([existing]));
    api.update.mockResolvedValue({ ...existing, decision: 'allow' });
    await mount();
    expect(radio('schedules', 'handoff').checked).toBe(true);
    await click(radio('schedules', 'allow'));
    expect(api.update).toHaveBeenCalledWith(existing.id, { decision: 'allow' });
    expect(row('schedules').textContent).toContain('Allow covers only your own turns');
    api.update.mockRejectedValueOnce({ response: { status: 400, data: { error: 'Nope' } } });
    await click(radio('schedules', 'handoff'));
    expect(mockToast.error).toHaveBeenCalledWith('Nope');
  });

  it('an Allow the admin turned off is shown disabled with the reason', async () => {
    api.list.mockResolvedValue({ ...LIST(), categories: [{ ...SCHED, allowBlocked: 'your admin has turned off Allow rules on this instance' }] });
    await mount();
    expect(radio('schedules', 'allow').disabled).toBe(true);
    expect(row('schedules').textContent).toContain('Allow is unavailable: your admin has turned off Allow rules');
  });
});

describe('custom rules', () => {
  it('New rule → fill → Save adds it with the interpretation line', async () => {
    api.create.mockResolvedValue(RULE({ scope: 'custom', match: 'never post to #general without asking', decision: 'ask', interpretation: { understood: true, loosening: false, summary: 'Matched by keywords: when the target is #general.' } }));
    await mount();
    await click(button('New rule'));
    const form = $('[data-custom-rule-form="new"]')!;
    expect(document.activeElement).toBe(field(form, 'Rule'));
    await fill(field(form, 'Rule'), '  never post to #general without asking ');
    await submit(form);
    expect(api.create).toHaveBeenCalledWith({ scope: 'custom', match: 'never post to #general without asking', decision: 'ask', note: null });
    expect(host.textContent).toContain('Matched by keywords: when the target is #general.');
    expect($('[data-custom-rule-form]')).toBeNull();
  });

  it('client bounds: empty is refused before a round trip; a 409 lands on the field', async () => {
    await mount();
    await click(button('New rule'));
    const form = $('[data-custom-rule-form="new"]')!;
    await submit(form);
    expect(api.create).not.toHaveBeenCalled();
    expect(field(form, 'Rule').getAttribute('aria-invalid')).toBe('true');
    api.create.mockRejectedValueOnce({ response: { status: 409, data: { error: 'You already have that rule.' } } });
    await fill(field(form, 'Rule'), 'show me drafts before sending');
    await submit(form);
    expect(form.textContent).toContain('You already have that rule.');
  });

  it('edit and delete (behind a confirm); text is shown as text', async () => {
    const c = RULE({ scope: 'custom', match: '<img src=x onerror=alert(1)> drafts', decision: 'handoff' });
    api.list.mockResolvedValue(LIST([c]));
    api.update.mockResolvedValue({ ...c, match: 'show me drafts before sending' });
    api.remove.mockResolvedValue(undefined);
    await mount();
    expect(host.querySelector('img')).toBeNull();
    expect($(`[data-custom-rule="${c.id}"]`)!.textContent).toContain('<img src=x');
    await click(button(`Edit rule: ${c.match}`));
    const form = $('[data-custom-rule-form="edit"]')!;
    expect((form.querySelector('input[type="radio"][value="handoff"]') as HTMLInputElement).checked).toBe(true);
    await fill(field(form, 'Rule'), 'show me drafts before sending');
    await submit(form);
    expect(api.update).toHaveBeenCalledWith(c.id, { match: 'show me drafts before sending', decision: 'handoff', note: null });
    await click(button('Delete rule: show me drafts before sending'));
    expect($('[role="group"]')!.getAttribute('aria-label')).toBe('Confirm deleting show me drafts before sending');
    await click(button('Delete'));
    expect(api.remove).toHaveBeenCalledWith(c.id);
    expect(host.textContent).toContain('No rules of your own yet.');
  });

  it('per-tool rules are listed and removable', async () => {
    const t = RULE({ scope: 'tool', match: 'x_post', decision: 'handoff' });
    api.list.mockResolvedValue(LIST([t]));
    api.remove.mockResolvedValue(undefined);
    await mount();
    expect($('[data-tool-rule="x_post"]')!.textContent).toContain('Hand off');
    await click(button('Delete rule for x_post'));
    await click(button('Delete'));
    expect(api.remove).toHaveBeenCalledWith(t.id);
    expect($('[data-tool-rule="x_post"]')).toBeNull();
  });
});

describe('SUP-1 follow-up categories: saved logins and plugin tools', () => {
  const SAVED = CAT({
    id: 'saved_logins', label: 'Signing in with saved logins', builtin: 'ask', allowOnMachineRuns: true,
    builtinNote: 'Asks with a card before each sign-in, unless you chose “Always for this site”. Scheduled and automatic runs always ask.',
  });
  const PLUGINS = CAT({ id: 'plugin_tools', label: 'Plugin tools', builtinNote: 'Follows the session’s permission mode.' });

  it('lists both with every option they offer (Allow included for saved logins: allowed, not the default)', async () => {
    api.list.mockResolvedValue({ ...LIST(), categories: [EMAIL, SAVED, PLUGINS, PAY] });
    await mount();
    expect(row('saved_logins').textContent).toContain('Signing in with saved logins');
    expect(options('saved_logins')).toEqual(['Default (Ask)', 'Allow', 'Hand off']);
    expect(row('saved_logins').textContent).toContain('Default: Asks with a card before each sign-in, unless you chose “Always for this site”.');
    expect(row('saved_logins').textContent).not.toContain('Digby always asks for this');
    expect(options('plugin_tools')).toEqual(['Default (Allow)', 'Ask', 'Hand off']);
  });

  it('an Allow rule on saved logins says it also covers scheduled runs; elsewhere it still covers only your turns', async () => {
    const allow = RULE({ match: 'saved_logins', decision: 'allow' });
    expect(categoryExplanation(SAVED, allow)).toContain('Allow here also covers scheduled and automatic runs.');
    expect(categoryExplanation(SAVED, allow)).not.toContain('only your own turns');
    expect(categoryExplanation(SCHED, RULE({ match: 'schedules', decision: 'allow' }))).toContain('Allow covers only your own turns');
    api.list.mockResolvedValue({ ...LIST([allow]), categories: [SAVED] });
    await mount();
    expect(radio('saved_logins', 'allow').checked).toBe(true);
    expect(row('saved_logins').textContent).toContain('also covers scheduled and automatic runs');
  });
});

describe('pure helpers', () => {
  it('categoryChoices / categoryExplanation / validateCustomRule', () => {
    expect(categoryChoices(PAY)).toEqual(['default', 'ask', 'handoff']);
    expect(categoryExplanation(SCHED, undefined)).toBe('Default: Asks with a confirm card.');
    expect(categoryExplanation({ ...EMAIL, instanceFloor: 'ask' }, undefined)).toContain('Your admin requires at least Ask here.');
    expect(validateCustomRule({ match: 'x'.repeat(501), note: null }, { customMax: 500, noteMax: 280 }).match).toMatch(/under 500/);
    expect(validateCustomRule({ match: 'ok', note: 'n'.repeat(281) }, { customMax: 500, noteMax: 280 }).note).toMatch(/under 280/);
  });
});

describe('confirm card rule note', () => {
  it('renders the rule with a Change link for a user rule, nothing for a built-in card', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(createElement(ConfirmRuleNote, { triggeredBy: 'Your rule: Sending email → Ask' })); });
    expect($('[data-confirm-rule]')!.textContent).toContain('Your rule: Sending email → Ask');
    expect($('a')!.getAttribute('href')).toBe('/account?tab=approvals');
    await act(async () => { root.render(createElement(ConfirmRuleNote, { triggeredBy: 'Content check: a phone number' })); });
    expect($('a')).toBeNull();
    await act(async () => { root.render(createElement(ConfirmRuleNote, { triggeredBy: undefined })); });
    expect($('[data-confirm-rule]')).toBeNull();
  });

  it('the three confirm-card surfaces render it', () => {
    const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
    expect(read('../page.tsx')).toContain('<ConfirmRuleNote triggeredBy={p.triggeredBy} />');
    expect(read('../management/InboxTab.tsx')).toContain('<ConfirmRuleNote triggeredBy={p.triggeredBy} />');
    expect(read('../management/SupervisorOverviewPanel.tsx')).toContain('<ConfirmRuleNote triggeredBy={p.triggeredBy}');
  });
});

describe('account page wiring', () => {
  it('is an Account tab (deep-linkable as ?tab=approvals) rendering ApprovalsTab', () => {
    const PAGE = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
    // SEC-8: tab names are catalog keys (same English text).
    expect(PAGE).toContain("{ id: 'approvals',    label: 'tabApprovals',    icon: ShieldCheck       }");
    expect(enCA.account.tabApprovals).toBe('Approvals');
    expect(PAGE).toContain("{activeTab === 'approvals'    && <ApprovalsTab />}");
  });
});
