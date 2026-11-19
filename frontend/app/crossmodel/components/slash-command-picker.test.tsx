// @vitest-environment jsdom
/**
 * CHAT-9 — the composer's "/" picker, RENDERED into a real DOM (jsdom, real
 * React) on the real ChatComposerTextarea, against a mocked prompts API.
 * Pins what a person sees and what the keys DO:
 *
 *  - the picker opens only on "/" at the very start (and only when the host
 *    turned slash commands on — guests / kids get no picker and no fetch);
 *  - it filters as you type and says when nothing matches;
 *  - ↑/↓ move the highlight (wrapping; aria-activedescendant follows);
 *  - Enter / Tab / click INSERT the prompt — nothing is sent;
 *  - a body's first {{placeholder}} is selected, Tab moves to the next, Esc
 *    ends the fill;
 *  - Esc closes the picker for the line; Enter with nothing to choose sends;
 *  - a built-in command wins a name clash, and the picker says so;
 *  - bodies are text, never markup.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, createRef } from 'react';

const mockList = vi.fn();
vi.mock('@/lib/api/prompts', () => ({ promptsApi: { list: (...a: unknown[]) => mockList(...a) } }));

import { readFileSync } from 'fs';
import { join } from 'path';
import ChatComposerTextarea, { type ChatComposerHandle } from './ChatComposerTextarea';
import ChatComposer from './ChatComposer';
import { __resetSavedPromptsForTests } from '@/lib/saved-prompts-store';
import { __resetDraftsForTests } from '@/lib/draft-store';
import type { BuiltinSlashCommand } from '@/lib/saved-prompts';

const P = (command: string, name: string, body: string) => ({ id: `id-${command}`, command, name, body, createdAt: '', updatedAt: '' });
const LIBRARY = [
  P('standup', 'Daily standup', 'Summarize yesterday for {{team}} and flag {{risk}}.'),
  P('review', 'Code review', 'Review this diff carefully.'),
  P('weekly', 'Weekly report', 'Write the weekly report.'),
];

let host: HTMLDivElement;
let root: Root;
let textarea: HTMLTextAreaElement;
let onEnterSubmit: Mock<() => void>;
const handle = createRef<ChatComposerHandle>();

async function mount(props: { slashCommands?: boolean; slashBuiltins?: readonly BuiltinSlashCommand[] } = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  onEnterSubmit = vi.fn<() => void>();
  await act(async () => {
    root.render(createElement(ChatComposerTextarea, {
      ref: handle,
      onEnterSubmit,
      submitOnEnter: true,
      slashCommands: props.slashCommands ?? true,
      ...(props.slashBuiltins ? { slashBuiltins: props.slashBuiltins } : {}),
    } as never));
  });
  textarea = host.querySelector('textarea')!;
}

/** Type the whole value the way a user's input event delivers it (caret at the end). */
async function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    textarea.focus();
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // Let the lazy library load settle.
  await act(async () => { await Promise.resolve(); });
}

async function key(k: string, init: KeyboardEventInit = {}) {
  let ev!: KeyboardEvent;
  await act(async () => {
    ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    textarea.dispatchEvent(ev);
  });
  return ev;
}

const menu = () => host.querySelector('[data-slash-menu]');
const options = () => Array.from(host.querySelectorAll('[role="option"]')) as HTMLElement[];
const optionCommands = () => options().map((o) => o.getAttribute('data-slash-option'));
const activeCommand = () => {
  const id = textarea.getAttribute('aria-activedescendant');
  return id ? document.getElementById(id)?.getAttribute('data-slash-option') ?? null : null;
};
const selected = () => textarea.value.slice(textarea.selectionStart, textarea.selectionEnd);

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { void cb; return 0; });
  __resetDraftsForTests();
  __resetSavedPromptsForTests();
  mockList.mockReset();
  mockList.mockResolvedValue({ prompts: LIBRARY, limit: 200 });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe('opening', () => {
  it('"/" at the start opens the picker and lazily loads the library once', async () => {
    await mount();
    expect(mockList).not.toHaveBeenCalled(); // nothing fetched just for mounting
    await type('/');
    expect(menu()).not.toBeNull();
    expect(optionCommands()).toEqual(['review', 'standup', 'weekly']);
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(textarea.getAttribute('aria-controls')).toBe(host.querySelector('[role="listbox"]')!.id);
    await type('/s');
    expect(mockList).toHaveBeenCalledTimes(1);
  });

  it('does not open when the slash is not the first character', async () => {
    await mount();
    await type('hello /stand');
    expect(menu()).toBeNull();
    await type(' /stand');
    expect(menu()).toBeNull();
    expect(mockList).not.toHaveBeenCalled();
  });

  it('closes once a space ends the command token', async () => {
    await mount();
    await type('/stand');
    expect(menu()).not.toBeNull();
    await type('/stand ');
    expect(menu()).toBeNull();
  });

  it('a host that did not turn slash commands on gets no picker and no fetch (guests, Digby Kids)', async () => {
    await mount({ slashCommands: false });
    await type('/');
    expect(menu()).toBeNull();
    expect(mockList).not.toHaveBeenCalled();
    expect(textarea.hasAttribute('aria-autocomplete')).toBe(false);
  });
});

describe('filtering', () => {
  it('filters as you type', async () => {
    await mount();
    await type('/st');
    expect(optionCommands()).toEqual(['standup']);
    await type('/we');
    expect(optionCommands()).toEqual(['weekly']);
    await type('/report'); // matches the NAME "Weekly report"
    expect(optionCommands()).toEqual(['weekly']);
  });

  it('says when nothing matches, and Enter then sends the text as typed', async () => {
    await mount();
    await type('/zzz');
    expect(host.querySelector('[data-slash-empty]')!.textContent).toBe('No saved prompt matches /zzz.');
    await key('Enter');
    expect(onEnterSubmit).toHaveBeenCalledTimes(1);
  });

  it('an empty library says so and links to Account → Prompts', async () => {
    mockList.mockResolvedValue({ prompts: [], limit: 200 });
    await mount();
    await type('/');
    expect(host.querySelector('[data-slash-empty]')!.textContent).toBe('No saved prompts yet.');
    expect(host.querySelector('a[href="/account?tab=prompts"]')).not.toBeNull();
  });
});

describe('keyboard navigation', () => {
  it('↓/↑ move the highlight, wrapping at both ends; the textarea points at it', async () => {
    await mount();
    await type('/');
    expect(activeCommand()).toBe('review');
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    await key('ArrowDown');
    expect(activeCommand()).toBe('standup');
    await key('ArrowDown');
    await key('ArrowDown');
    expect(activeCommand()).toBe('review'); // wrapped
    await key('ArrowUp');
    expect(activeCommand()).toBe('weekly'); // wrapped backwards
    expect(options().filter((o) => o.getAttribute('aria-selected') === 'true')).toHaveLength(1);
  });

  it('the arrow keys are consumed (the caret does not move while the picker is open)', async () => {
    await mount();
    await type('/');
    const ev = await key('ArrowDown');
    expect(ev.defaultPrevented).toBe(true);
  });

  it('typing a new query resets the highlight to the first match', async () => {
    await mount();
    await type('/');
    await key('ArrowDown');
    await type('/w');
    expect(activeCommand()).toBe('weekly');
  });
});

describe('inserting — never sends', () => {
  it('Enter inserts the highlighted prompt in place of "/query" and does NOT submit', async () => {
    await mount();
    await type('/rev');
    const ev = await key('Enter');
    expect(ev.defaultPrevented).toBe(true);
    expect(onEnterSubmit).not.toHaveBeenCalled();
    expect(textarea.value).toBe('Review this diff carefully.');
    expect(handle.current!.getValue()).toBe('Review this diff carefully.');
    expect(menu()).toBeNull();
    // no placeholder: the caret sits at the end of the inserted text
    expect(textarea.selectionStart).toBe(textarea.value.length);
    expect(textarea.selectionEnd).toBe(textarea.value.length);
  });

  it('Tab inserts too', async () => {
    await mount();
    await type('/wee');
    await key('Tab');
    expect(textarea.value).toBe('Write the weekly report.');
    expect(onEnterSubmit).not.toHaveBeenCalled();
  });

  it('clicking a row inserts it', async () => {
    await mount();
    await type('/');
    await act(async () => { options()[2].dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(textarea.value).toBe('Write the weekly report.');
    expect(onEnterSubmit).not.toHaveBeenCalled();
  });

  it('Enter AFTER the insert is an ordinary send of the edited text', async () => {
    await mount();
    await type('/rev');
    await key('Enter');
    await key('Enter');
    expect(onEnterSubmit).toHaveBeenCalledTimes(1);
  });

  it('a native input event follows the insert (the hosts\' near-limit counters see it)', async () => {
    await mount();
    const seen: string[] = [];
    textarea.addEventListener('input', () => seen.push(textarea.value));
    await type('/rev');
    seen.length = 0;
    await key('Enter');
    expect(seen).toEqual(['Review this diff carefully.']);
  });
});

describe('placeholders', () => {
  it('the first {{placeholder}} is selected after the insert, with a hint', async () => {
    await mount();
    await type('/standup');
    await key('Enter');
    expect(textarea.value).toBe('Summarize yesterday for {{team}} and flag {{risk}}.');
    expect(selected()).toBe('{{team}}');
    const hint = host.querySelector('[data-placeholder-hint]')!;
    expect(hint.textContent).toContain('2 placeholders to fill');
    expect(textarea.getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('Tab selects the next placeholder; once all are filled, Tab is ordinary again', async () => {
    await mount();
    await type('/standup');
    await key('Enter');
    // The user types over the selection.
    await type('Summarize yesterday for Platform and flag {{risk}}.');
    await act(async () => { textarea.setSelectionRange(32, 32); });
    const tab = await key('Tab');
    expect(tab.defaultPrevented).toBe(true);
    expect(selected()).toBe('{{risk}}');
    await type('Summarize yesterday for Platform and flag the migration.');
    expect(host.querySelector('[data-placeholder-hint]')).toBeNull();
    const after = await key('Tab');
    expect(after.defaultPrevented).toBe(false);
  });

  it('Esc ends the fill session (Tab moves focus normally again)', async () => {
    await mount();
    await type('/standup');
    await key('Enter');
    const esc = await key('Escape');
    expect(esc.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-placeholder-hint]')).toBeNull();
    const tab = await key('Tab');
    expect(tab.defaultPrevented).toBe(false);
  });
});

describe('Esc', () => {
  it('closes the picker and keeps it closed for this line, even as you keep typing', async () => {
    await mount();
    await type('/st');
    const esc = await key('Escape');
    expect(esc.defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    await type('/sta');
    expect(menu()).toBeNull();
    await key('Enter');
    expect(onEnterSubmit).toHaveBeenCalledTimes(1); // the literal "/sta" goes as typed
  });

  it('deleting the slash and typing it again reopens the picker', async () => {
    await mount();
    await type('/st');
    await key('Escape');
    await type('');
    await type('/');
    expect(menu()).not.toBeNull();
  });
});

describe('built-in commands win a name clash', () => {
  const BUILTINS: BuiltinSlashCommand[] = [{ command: 'standup', name: 'Built-in standup', body: 'BUILT-IN BODY' }];

  it('the saved prompt with the same command is listed but disabled, with a note', async () => {
    await mount({ slashBuiltins: BUILTINS });
    await type('/standup');
    expect(optionCommands()).toEqual(['standup', 'standup']);
    const [builtin, shadowed] = options();
    expect(builtin.textContent).toContain('Built-in');
    expect(shadowed.getAttribute('aria-disabled')).toBe('true');
    expect(shadowed.querySelector('[data-slash-shadowed]')!.textContent).toContain('the built-in /standup uses this name');
  });

  it('Enter inserts the built-in, and the arrows skip the shadowed row', async () => {
    await mount({ slashBuiltins: BUILTINS });
    await type('/standup');
    const builtinId = textarea.getAttribute('aria-activedescendant');
    await key('ArrowDown');
    expect(textarea.getAttribute('aria-activedescendant')).toBe(builtinId); // the only choosable row
    await key('Enter');
    expect(textarea.value).toBe('BUILT-IN BODY');
  });

  it('clicking the shadowed row does nothing', async () => {
    await mount({ slashBuiltins: BUILTINS });
    await type('/standup');
    await act(async () => { options()[1].dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(textarea.value).toBe('/standup');
  });
});

describe('bodies are plain text', () => {
  it('markup in a body is shown as text and inserted verbatim — never rendered', async () => {
    const evil = '<img src=x onerror="window.__pwned=1"> <b>bold</b>';
    mockList.mockResolvedValue({ prompts: [P('evil', 'Evil', evil)], limit: 200 });
    await mount();
    await type('/');
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('b')).toBeNull();
    expect(options()[0].textContent).toContain('<img src=x');
    await key('Enter');
    expect(textarea.value).toBe(evil);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });
});

describe('ChatComposer wiring', () => {
  async function mountComposer(props: { slashCommands?: boolean; size?: 'home' | 'chat' }) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    onEnterSubmit = vi.fn<() => void>();
    await act(async () => {
      root.render(createElement(ChatComposer, { composerRef: handle, onSubmit: onEnterSubmit, canSubmit: true, submitOnEnter: true, ...props }));
    });
    textarea = host.querySelector('textarea')!;
  }

  it('the picker floats ABOVE the box in a chat and BELOW it on the home hero; the box is its anchor', async () => {
    await mountComposer({ slashCommands: true, size: 'chat' });
    expect(host.querySelector('[data-composer-box]')!.className).toContain('relative');
    await type('/');
    expect(menu()!.className).toContain('bottom-full');
    act(() => root.unmount());
    host.remove();
    await mountComposer({ slashCommands: true, size: 'home' });
    await type('/');
    expect(menu()!.className).toContain('top-full');
  });

  it('off by default — a host must opt in', async () => {
    await mountComposer({});
    await type('/');
    expect(menu()).toBeNull();
    expect(mockList).not.toHaveBeenCalled();
  });

  it('source pins: the hosts turn it on only for a signed-in adult who can send', () => {
    const page = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8');
    const view = readFileSync(join(__dirname, 'CodeSessionView.tsx'), 'utf8');
    expect(page).toContain('slashCommands={!!user && !isKid}');
    expect(view).toContain('slashCommands={!!viewerId && !isKid && !plain?.guest && !memberViewOnly}');
  });
});
