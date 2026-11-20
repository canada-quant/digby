// @vitest-environment jsdom
/**
 * Account → Prompts (CHAT-9) — the manage UI RENDERED into a real DOM against
 * a mocked prompts API. Pins: the list, create (with the command suggested
 * from the name), edit / rename, delete behind a confirm, client-side bounds
 * and duplicate checks, the server's 409 on the command field, the 200 cap,
 * an honest load error, the built-in clash note, and that every change is
 * written through to the store the composer's "/" picker reads.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() }));
vi.mock('@/lib/api/prompts', async (orig) => {
  const real = await orig<typeof import('@/lib/api/prompts')>();
  return { ...real, promptsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { PromptsTab } from './PromptsTab';
import { __resetSavedPromptsForTests, getSavedPromptsState } from '@/lib/saved-prompts-store';
import { __resetDraftsForTests } from '@/lib/draft-store';
import type { BuiltinSlashCommand } from '@/lib/saved-prompts';
import { enCA } from '@/lib/i18n/catalogs/en-CA';

const P = (command: string, name: string, body: string) => ({
  id: `00000000-0000-4000-8000-${command.padStart(12, '0').slice(-12)}`, command, name, body, createdAt: '', updatedAt: '',
});
const STANDUP = P('standup', 'Daily standup', 'Summarize yesterday for {{team}}.');
const REVIEW = P('review', 'Code review', 'Review this diff.');

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

async function mount(props: { builtins?: readonly BuiltinSlashCommand[] } = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(PromptsTab, props)); });
  await flush();
}

const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as T | null;
const rows = () => Array.from(host.querySelectorAll('[data-prompt-row]')).map((r) => r.getAttribute('data-prompt-row'));
const button = (label: string) =>
  Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined;

async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}

/** Type into a controlled input/textarea the way React sees a user's edit. */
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
  __resetDraftsForTests();
  __resetSavedPromptsForTests();
  for (const fn of Object.values(api)) fn.mockReset();
  for (const fn of Object.values(mockToast)) fn.mockReset();
  api.list.mockResolvedValue({ prompts: [STANDUP, REVIEW], limit: 200 });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe('the list', () => {
  it('loads fresh on open and lists prompts alphabetically by command, with their placeholders', async () => {
    await mount();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['review', 'standup']);
    expect(host.textContent).toContain('2 of 200 saved');
    const standup = $('[data-prompt-row="standup"]')!;
    expect(standup.textContent).toContain('Daily standup');
    expect(standup.textContent).toContain('{{team}}');
  });

  it('an empty library says how to start', async () => {
    api.list.mockResolvedValue({ prompts: [], limit: 200 });
    await mount();
    expect(host.textContent).toContain('No saved prompts yet.');
  });

  it('a failed load is an error with Retry — never "no prompts"', async () => {
    api.list.mockRejectedValue(new Error('down'));
    await mount();
    expect($('[role="alert"]')!.textContent).toContain("Couldn't load your saved prompts.");
    expect(host.textContent).not.toContain('No saved prompts yet.');
    api.list.mockResolvedValue({ prompts: [REVIEW], limit: 200 });
    await click(button('Retry'));
    expect(rows()).toEqual(['review']);
  });

  it('markup in a prompt is shown as text', async () => {
    api.list.mockResolvedValue({ prompts: [P('x', 'X', '<img src=x onerror=alert(1)>')], limit: 200 });
    await mount();
    expect(host.querySelector('img')).toBeNull();
    expect($('[data-prompt-row="x"]')!.textContent).toContain('<img src=x');
  });
});

describe('create', () => {
  it('New prompt → fill → Save creates it, lists it and writes it through to the picker\'s store', async () => {
    const created = P('weekly-report', 'Weekly report', 'Write the weekly report for {{week}}.');
    api.create.mockResolvedValue(created);
    await mount();
    await click(button('New prompt'));
    const form = $('[data-prompt-form="new"]')!;
    await fill(field(form, 'Name'), 'Weekly report');
    // the command follows the name until edited
    expect(field(form, 'Command').value).toBe('weekly-report');
    await fill(field(form, 'Prompt'), 'Write the weekly report for {{week}}.');
    await submit(form);
    expect(api.create).toHaveBeenCalledWith({ name: 'Weekly report', command: 'weekly-report', body: 'Write the weekly report for {{week}}.' });
    expect($('[data-prompt-form]')).toBeNull();
    expect(rows()).toEqual(['review', 'standup', 'weekly-report']);
    expect(getSavedPromptsState().prompts!.map((p) => p.command)).toEqual(['review', 'standup', 'weekly-report']);
    expect(mockToast.success).toHaveBeenCalledWith('Added /weekly-report');
  });

  it('the command field cleans what is typed ("/My Cmd!" → "my-cmd") and stops following the name', async () => {
    await mount();
    await click(button('New prompt'));
    const form = $('[data-prompt-form="new"]')!;
    await fill(field(form, 'Command'), '/My Cmd!');
    expect(field(form, 'Command').value).toBe('my-cmd');
    await fill(field(form, 'Name'), 'Something else');
    expect(field(form, 'Command').value).toBe('my-cmd');
  });

  it('empty fields are refused client-side, marked invalid and announced; nothing is sent', async () => {
    await mount();
    await click(button('New prompt'));
    const form = $('[data-prompt-form="new"]')!;
    await submit(form);
    expect(api.create).not.toHaveBeenCalled();
    expect(field(form, 'Name').getAttribute('aria-invalid')).toBe('true');
    expect(field(form, 'Command').getAttribute('aria-invalid')).toBe('true');
    expect(field(form, 'Prompt').getAttribute('aria-invalid')).toBe('true');
    expect(form.querySelectorAll('[role="alert"]').length).toBe(3);
    expect(document.activeElement).toBe(field(form, 'Name'));
  });

  it('a command you already use is refused before a round trip', async () => {
    await mount();
    await click(button('New prompt'));
    const form = $('[data-prompt-form="new"]')!;
    await fill(field(form, 'Name'), 'Another');
    await fill(field(form, 'Command'), 'standup');
    await fill(field(form, 'Prompt'), 'text');
    await submit(form);
    expect(api.create).not.toHaveBeenCalled();
    expect(form.textContent).toContain('You already have a prompt with the command /standup.');
  });

  it('the server\'s 409 lands on the command field and keeps the form open', async () => {
    api.create.mockRejectedValue({ response: { status: 409, data: { error: 'You already have a prompt with the command /fresh. Pick another command.' } } });
    await mount();
    await click(button('New prompt'));
    const form = $('[data-prompt-form="new"]')!;
    await fill(field(form, 'Name'), 'Fresh');
    await fill(field(form, 'Prompt'), 'text');
    await submit(form);
    expect(api.create).toHaveBeenCalled();
    expect(field(form, 'Command').getAttribute('aria-invalid')).toBe('true');
    expect(form.textContent).toContain('Pick another command.');
    expect($('[data-prompt-form="new"]')).not.toBeNull();
  });

  it('another server refusal (e.g. the cap) is shown on the form', async () => {
    api.create.mockRejectedValue({ response: { status: 400, data: { error: 'You can save up to 200 prompts. Delete one to add another.' } } });
    await mount();
    await click(button('New prompt'));
    const form = $('[data-prompt-form="new"]')!;
    await fill(field(form, 'Name'), 'Fresh');
    await fill(field(form, 'Prompt'), 'text');
    await submit(form);
    expect(form.textContent).toContain('You can save up to 200 prompts.');
  });

  it('at the 200 cap, New prompt is disabled and says why', async () => {
    const many = Array.from({ length: 200 }, (_, i) => P(`p${i}`, `P${i}`, 'b'));
    api.list.mockResolvedValue({ prompts: many, limit: 200 });
    await mount();
    expect(button('New prompt')!.disabled).toBe(true);
    expect(host.textContent).toContain('You have 200 saved prompts, the most you can keep.');
  });

  it('a command a built-in uses gets a note that the built-in wins', async () => {
    await mount({ builtins: [{ command: 'help', name: 'Help', body: '' }] });
    await click(button('New prompt'));
    const form = $('[data-prompt-form="new"]')!;
    await fill(field(form, 'Command'), 'help');
    expect(form.querySelector('[data-builtin-clash]')!.textContent).toContain('the built-in wins');
  });
});

describe('edit / rename', () => {
  it('Edit opens the form pre-filled; saving PATCHes that prompt and updates the row and the store', async () => {
    api.update.mockResolvedValue({ ...REVIEW, name: 'Careful review', command: 'cr' });
    await mount();
    await click(button('Edit /review'));
    const form = $('[data-prompt-form="edit"]')!;
    expect(field(form, 'Name').value).toBe('Code review');
    expect(field(form, 'Command').value).toBe('review');
    expect(field(form, 'Prompt').value).toBe('Review this diff.');
    await fill(field(form, 'Name'), 'Careful review');
    expect(field(form, 'Command').value).toBe('review'); // an existing command never follows the name
    await fill(field(form, 'Command'), 'cr');
    await submit(form);
    expect(api.update).toHaveBeenCalledWith(REVIEW.id, { name: 'Careful review', command: 'cr', body: 'Review this diff.' });
    expect(rows()).toEqual(['cr', 'standup']);
    expect(getSavedPromptsState().prompts!.find((p) => p.id === REVIEW.id)!.command).toBe('cr');
  });

  it('keeping its own command is not flagged as a duplicate', async () => {
    api.update.mockResolvedValue({ ...REVIEW, name: 'Renamed' });
    await mount();
    await click(button('Edit /review'));
    const form = $('[data-prompt-form="edit"]')!;
    await fill(field(form, 'Name'), 'Renamed');
    await submit(form);
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it('Cancel closes the form without saving', async () => {
    await mount();
    await click(button('Edit /review'));
    await click(button('Cancel'));
    expect($('[data-prompt-form]')).toBeNull();
    expect(api.update).not.toHaveBeenCalled();
  });
});

describe('delete', () => {
  it('asks first; confirming deletes it and drops it from the list and the store', async () => {
    api.remove.mockResolvedValue(undefined);
    await mount();
    await click(button('Delete /review'));
    expect(api.remove).not.toHaveBeenCalled();
    const confirm = $('[role="group"]')!;
    expect(confirm.textContent).toContain('Delete /review?');
    await click(Array.from(confirm.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Delete'));
    expect(api.remove).toHaveBeenCalledWith(REVIEW.id);
    expect(rows()).toEqual(['standup']);
    expect(getSavedPromptsState().prompts!.map((p) => p.command)).toEqual(['standup']);
  });

  it('Cancel keeps it', async () => {
    await mount();
    await click(button('Delete /review'));
    const confirm = $('[role="group"]')!;
    await click(Array.from(confirm.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel'));
    expect(api.remove).not.toHaveBeenCalled();
    expect(rows()).toEqual(['review', 'standup']);
  });

  it('a failed delete keeps the row and says so', async () => {
    api.remove.mockRejectedValue({ response: { status: 500, data: {} } });
    await mount();
    await click(button('Delete /review'));
    await click(Array.from($('[role="group"]')!.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Delete'));
    expect(rows()).toEqual(['review', 'standup']);
    expect(mockToast.error).toHaveBeenCalledWith('Could not delete the prompt.');
  });
});

describe('placement', () => {
  const PAGE = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
  it('is an Account tab (deep-linkable as ?tab=prompts) rendering PromptsTab', () => {
    // SEC-8: tab names are catalog keys (same English text).
    expect(PAGE).toContain("{ id: 'prompts',      label: 'tabPrompts',      icon: SquareSlash       }");
    expect(enCA.account.tabPrompts).toBe('Prompts');
    expect(PAGE).toContain("{activeTab === 'prompts'      && <PromptsTab />}");
  });
});
