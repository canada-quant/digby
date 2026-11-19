// @vitest-environment jsdom
/**
 * ChatModelPicker (CHAT-3) — the composer's per-chat model override, RENDERED
 * into a real DOM (jsdom, real React reconciliation) against a mocked
 * crossModelApi. Pins what a person sees and what the control SENDS:
 *
 *  - the options are the server's list (Default + every option it returned) and
 *    the stored pick is the selected value;
 *  - a change saves through the EXISTING PUT /chats/:id { leadModel } — a model
 *    spec to set, null for Default (the instance seat);
 *  - a refusal (the server's 400 — e.g. a sovereign / frontier policy refusal)
 *    reverts the selection and toasts the server's own sentence;
 *  - a stored pick the instance no longer offers stays visible "(unavailable)"
 *    so it can be cleared;
 *  - nothing renders (and nothing is fetched) for a minimal-view viewer, and
 *    nothing renders when the server says the chat takes no per-chat lead.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

const mockGetChatLeadModel = vi.fn();
const mockUpdateChat = vi.fn();
vi.mock('@/lib/api/crossmodel', () => ({
  crossModelApi: {
    getChatLeadModel: (...a: unknown[]) => mockGetChatLeadModel(...a),
    updateChat: (...a: unknown[]) => mockUpdateChat(...a),
  },
}));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import ChatModelPicker, { CHAT_MODEL_PICKER_GHOST_NOTE } from './ChatModelPicker';
import { __setViewModeForTests } from '@/lib/view-mode';

const VIEW = {
  available: true as const,
  current: 'deepseek-flash',
  seat: 'kimi-k3',
  ghostMode: false,
  options: [
    { spec: 'kimi-k3', name: 'kimi-k3', source: 'builtin' as const, vision: true },
    { spec: 'deepseek-flash', name: 'deepseek-flash', source: 'builtin' as const, vision: true },
    { spec: 'vllm:qwen3-32b', name: 'vllm · qwen3-32b', source: 'registry' as const, vision: false },
  ],
};

let host: HTMLDivElement;
let root: Root;

async function mount(props: { chatId: string; ghost?: boolean }) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(ChatModelPicker, props)); });
  // Let the self-load settle.
  await act(async () => { await Promise.resolve(); });
}

const select = () => host.querySelector('select[data-testid="chat-model-picker"]') as HTMLSelectElement | null;
const optionTexts = () => Array.from(select()!.options).map(o => o.textContent);

/** Change the select the way a person does (React tracks .value — set through the native setter). */
async function choose(value: string) {
  const el = select()!;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mockGetChatLeadModel.mockReset();
  mockUpdateChat.mockReset();
  mockToast.success.mockReset();
  mockToast.error.mockReset();
  mockGetChatLeadModel.mockResolvedValue(VIEW);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  __setViewModeForTests(null);
});

describe('ChatModelPicker — renders the server\'s options with the stored pick selected', () => {
  it('loads THIS chat\'s view and lists Default + every option the server returned', async () => {
    await mount({ chatId: 'chat-1' });
    expect(mockGetChatLeadModel).toHaveBeenCalledWith('chat-1');
    expect(select()).not.toBeNull();
    expect(select()!.getAttribute('aria-label')).toBe('Model for this chat');
    expect(optionTexts()).toEqual(['Default', 'kimi-k3', 'deepseek-flash', 'vllm · qwen3-32b']);
    expect(select()!.value).toBe('deepseek-flash');
  });

  it('no stored pick selects Default (the instance seat — pre-CHAT-3 behaviour); the hint names the seat', async () => {
    mockGetChatLeadModel.mockResolvedValue({ ...VIEW, current: null });
    await mount({ chatId: 'chat-1' });
    expect(select()!.value).toBe('');
    expect(host.querySelector('[title]')!.getAttribute('title')).toContain("Default — the instance's Digby seat (kimi-k3)");
  });

  it('a stored pick the instance no longer offers stays visible as "(unavailable)" so it can be cleared', async () => {
    mockGetChatLeadModel.mockResolvedValue({ ...VIEW, current: 'gone:old-model' });
    await mount({ chatId: 'chat-1' });
    expect(optionTexts()).toContain('gone:old-model (unavailable)');
    expect(select()!.value).toBe('gone:old-model');
  });
});

describe('ChatModelPicker — saves through PUT /chats/:id { leadModel }', () => {
  it('picking a model sends its spec and keeps it selected; the toast names it', async () => {
    mockUpdateChat.mockResolvedValue({ id: 'chat-1', leadModel: 'vllm:qwen3-32b' });
    await mount({ chatId: 'chat-1' });
    await choose('vllm:qwen3-32b');
    expect(mockUpdateChat).toHaveBeenCalledTimes(1);
    expect(mockUpdateChat).toHaveBeenCalledWith('chat-1', { leadModel: 'vllm:qwen3-32b' });
    expect(select()!.value).toBe('vllm:qwen3-32b');
    expect(mockToast.success).toHaveBeenCalledWith('This chat now answers on vllm · qwen3-32b');
  });

  it('picking Default CLEARS the override (leadModel: null)', async () => {
    mockUpdateChat.mockResolvedValue({ id: 'chat-1', leadModel: null });
    await mount({ chatId: 'chat-1' });
    await choose('');
    expect(mockUpdateChat).toHaveBeenCalledWith('chat-1', { leadModel: null });
    expect(select()!.value).toBe('');
    expect(mockToast.success).toHaveBeenCalledWith('This chat is back on the default model');
  });

  it('a server refusal reverts the selection and shows the server\'s own sentence', async () => {
    mockUpdateChat.mockRejectedValue({ response: { data: { error: '"kimi-k3" is a hosted vendor model and this instance runs MODEL_PROFILE=sovereign.' } } });
    await mount({ chatId: 'chat-1' });
    await choose('kimi-k3');
    expect(mockUpdateChat).toHaveBeenCalledWith('chat-1', { leadModel: 'kimi-k3' });
    expect(select()!.value).toBe('deepseek-flash');
    expect(mockToast.error).toHaveBeenCalledWith('"kimi-k3" is a hosted vendor model and this instance runs MODEL_PROFILE=sovereign.');
  });

  it('re-selecting the current pick sends nothing', async () => {
    await mount({ chatId: 'chat-1' });
    await choose('deepseek-flash');
    expect(mockUpdateChat).not.toHaveBeenCalled();
  });
});

describe('ChatModelPicker — renders nothing when there is nothing honest to show', () => {
  it('the minimal view: no control and no request (the server withholds model ids from that viewer)', async () => {
    __setViewModeForTests({ viewMode: 'minimal' });
    await mount({ chatId: 'chat-1' });
    expect(select()).toBeNull();
    expect(mockGetChatLeadModel).not.toHaveBeenCalled();
  });

  it('the server says the chat takes no per-chat lead (supervisor / coding session / minimal)', async () => {
    mockGetChatLeadModel.mockResolvedValue({ available: false, reason: 'supervisor' });
    await mount({ chatId: 'chat-1' });
    expect(select()).toBeNull();
  });

  it('a failed read (an older backend without the route) hides it', async () => {
    mockGetChatLeadModel.mockRejectedValue(new Error('404'));
    await mount({ chatId: 'chat-1' });
    expect(select()).toBeNull();
  });

  it('no option beyond Default and no stored pick: no control', async () => {
    mockGetChatLeadModel.mockResolvedValue({ ...VIEW, current: null, options: [] });
    await mount({ chatId: 'chat-1' });
    expect(select()).toBeNull();
  });
});

describe('ChatModelPicker — ghost mode', () => {
  it('dims and explains (the private endpoint answers whatever the pick) but stays usable — never disabled', async () => {
    await mount({ chatId: 'chat-1', ghost: true });
    expect(select()!.getAttribute('data-ghost-on')).toBe('true');
    expect(select()!.disabled).toBe(false);
    expect(host.querySelector('[title]')!.getAttribute('title')).toBe(CHAT_MODEL_PICKER_GHOST_NOTE);
  });
});
