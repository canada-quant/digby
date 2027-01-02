// @vitest-environment jsdom
/**
 * F1 chat capabilities (owner 2026-11-22: "everything is a chat"), RENDERED
 * (jsdom, real React, the en-CA catalog).
 *
 *  - The side panel's Settings sections render per AVAILABILITY, in the
 *    owner's order (Template, Let others reach this chat, Watch my inbox &
 *    calendar, Share with my team, Background): a chat that cannot carry them
 *    shows none; nothing set up on the instance shows only Template +
 *    Background; an admin sees "not set up — how"; an existing identity shows
 *    the name others see, its channels and its team.
 *  - Changes go through ONE endpoint (POST /chats/:id/capabilities).
 *  - The template picker lists templates and starts a chat.
 *  - Nobody reads "agent" or "assistant": not in what renders, not in the
 *    chatCapabilities catalog.
 *  - The Agents / Assistants rail entries are gone and their old URLs redirect
 *    (/agents → home, /agents/<id> → its chat's Settings, /assistants → the
 *    template picker).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';
import { readFileSync } from 'fs';
import path from 'path';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  change: vi.fn(),
  templates: vi.fn(),
  startFromTemplate: vi.fn(),
}));
vi.mock('@/lib/api/chat-capabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/chat-capabilities')>();
  return { ...actual, chatCapabilitiesApi: api };
});
const agentsApi = vi.hoisted(() => ({
  openThread: vi.fn(),
  templates: vi.fn(async () => ({ templates: [], categories: [] })),
  useTemplate: vi.fn(),
  importPack: vi.fn(),
  clone: vi.fn(),
  downloadPack: vi.fn(),
  list: vi.fn(async () => ({ agents: [], limit: 10 })),
  skills: vi.fn(async () => ({ skills: [], limit: 20 })),
  pinSkill: vi.fn(),
  updateSkill: vi.fn(),
  unpinSkill: vi.fn(),
}));
vi.mock('@/lib/api/named-agents', () => ({ namedAgentsApi: agentsApi }));
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
const routeParams = vi.hoisted(() => ({ value: { id: 'agent-1' } as Record<string, string> }));
vi.mock('next/navigation', () => ({ useRouter: () => router, useParams: () => routeParams.value }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

import ChatCapabilitiesSection from './ChatCapabilitiesSection';
import TemplatePickerDialog from './TemplatePickerDialog';
import AgentsRedirect from '../agents/page';
import AgentRedirect from '../agents/[id]/page';
import AssistantsRedirect from '../assistants/page';
import { enCA } from '@/lib/i18n/catalogs/en-CA';
import { frCA } from '@/lib/i18n/catalogs/fr-CA';
import type { ChatCapabilities } from '@/lib/api/chat-capabilities';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
async function mount(el: ReturnType<typeof createElement>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
  await settle();
}
async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await settle();
}
const sections = () => [...host.querySelectorAll('[data-capability-section]')].map((n) => n.getAttribute('data-capability-section'));
const RETIRED = /\b(agents?|assistants?)\b/i;

const off = (reason?: string, details: Record<string, unknown> = {}) => ({ available: false, enabled: false, ...(reason ? { unavailableReason: reason } : {}), details });

function caps(over: Partial<ChatCapabilities> = {}): ChatCapabilities {
  return {
    chatId: 'chat-1',
    eligible: true,
    template: { available: true, startedFrom: null, saved: null, limit: 50 },
    reach: {
      slack: off('not_set_up', { channels: [] }),
      teams: off('not_set_up', { channels: [] }),
      meetings: off('not_set_up', { autoJoin: false }),
      email: off('not_set_up', { scope: 'account', manageHref: '/account?tab=integrations' }),
      whatsapp: off('not_set_up', { scope: 'account', manageHref: '/account?tab=integrations' }),
      imessage: off('not_set_up', { scope: 'account', manageHref: '/account?tab=integrations' }),
    } as any,
    inboxWatch: { available: false, enabled: false, unavailableReason: 'not_set_up', sources: { mail: { on: false, providers: [] }, calendar: { on: false, providers: [] }, documents: { on: false, providers: [] } }, connected: false, openItems: 0 },
    team: { available: false, published: false, unavailableReason: 'no_team', targets: [], everyone: false },
    background: { status: 'active', schedules: [] },
    ...over,
  };
}

function everythingOn(): ChatCapabilities {
  const c = caps();
  c.reach.slack = { available: true, enabled: false, details: { channels: [] } };
  c.reach.meetings = { available: true, enabled: false, details: { autoJoin: false } };
  c.reach.email = { available: true, enabled: true, details: { scope: 'account', manageHref: '/account?tab=integrations' } };
  c.inboxWatch = { available: true, enabled: false, sources: { mail: { on: false, providers: ['google'] }, calendar: { on: false, providers: ['google'] }, documents: { on: false, providers: [] } }, connected: true, openItems: 0 };
  c.team = { available: true, published: false, targets: [{ id: 'org-1', name: 'Acme' }], everyone: false };
  return c;
}

beforeEach(() => {
  vi.clearAllMocks();
  routeParams.value = { id: 'agent-1' };
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  document.body.innerHTML = '';
});

describe('the Settings sections render per availability', () => {
  it('a chat that cannot carry capabilities (a coding session, a supervisor chat) shows none', async () => {
    api.get.mockResolvedValue(caps({ eligible: false, reasonIfNot: 'coding' }));
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    expect(sections()).toEqual([]);
    expect(host.querySelector('[data-slot="chat-capabilities"]')).toBeNull();
  });

  it('not the owner (404) hides everything silently', async () => {
    api.get.mockRejectedValue({ response: { status: 404 } });
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    expect(host.textContent).toBe('');
  });

  it('nothing set up on this instance: only Template and Background', async () => {
    api.get.mockResolvedValue(caps());
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    expect(sections()).toEqual(['template', 'background']);
    expect(host.textContent).toContain('Save as template');
    expect(host.textContent).toContain('Nothing is scheduled.');
    expect(host.textContent).not.toMatch(RETIRED);
  });

  it('everything set up: all five sections, in the owner’s order; account channels point to Integrations', async () => {
    api.get.mockResolvedValue(everythingOn());
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    expect(sections()).toEqual(['template', 'reach', 'inbox', 'team', 'background']);
    expect(host.querySelector('[data-reach-row="slack"]')).not.toBeNull();
    expect(host.querySelector('[data-reach-row="teams"]')).toBeNull(); // not set up ⇒ no row (a non-admin gets no "how")
    expect(host.querySelector('[data-reach-row="meetings"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="capability-account-channels"]')?.textContent).toContain('Email: on');
    expect(host.textContent).not.toMatch(RETIRED);
  });

  it('a ghost chat (no identity possible) keeps only Template and Background', async () => {
    const c = caps();
    c.reach.slack = off('ghost', { channels: [] }) as any;
    c.inboxWatch = { ...c.inboxWatch, unavailableReason: 'ghost' };
    c.team = { ...c.team, unavailableReason: 'ghost' };
    api.get.mockResolvedValue(c);
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    expect(sections()).toEqual(['template', 'background']);
  });

  it('an admin sees "not set up — how" for a place this instance has not set up', async () => {
    const c = caps();
    c.reach.slack = off('not_set_up', { channels: [], howToSetUp: 'Set SLACK_BOT_TOKEN …', setupHref: '/admin?tab=setup' }) as any;
    api.get.mockResolvedValue(c);
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    expect(sections()).toEqual(['template', 'reach', 'background']);
    const hint = host.querySelector('[data-reach-hint="slack"] a') as HTMLAnchorElement;
    expect(hint.textContent).toBe('Not set up on this Digby — how');
    expect(hint.getAttribute('href')).toBe('/admin?tab=setup');
  });

  it('an existing identity shows the name others see, its channels, its team and a paused state', async () => {
    const c = everythingOn();
    c.identity = { name: 'Inbox triage' };
    c.reach.slack = { available: true, enabled: true, details: { channels: [{ id: 'b1', name: 'billing', mode: 'mentions' }] } };
    c.inboxWatch = { ...c.inboxWatch, enabled: true, openItems: 2 };
    c.team = { available: true, published: true, orgId: 'org-1', role: 'owner', organization: { id: 'org-1', name: 'Acme' }, targets: [], everyone: true };
    c.background = { status: 'paused', schedules: [{ id: 's1', prompt: 'x', kind: 'recurring', enabled: true, nextRunAt: null }] };
    api.get.mockResolvedValue(c);
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    expect(host.querySelector('[data-testid="capability-identity-name"]')?.textContent).toContain('Inbox triage');
    expect(host.querySelector('[data-reach-row="slack"]')?.textContent).toContain('#billing');
    expect(host.querySelector('[data-testid="capability-team-shared"]')?.textContent).toBe('Shared with Acme');
    expect(host.querySelector('[data-testid="capability-open-items"]')?.textContent).toBe('2 open items');
    expect(host.querySelector('[data-testid="capability-background-status"]')?.textContent).toMatch(/^Paused: nothing runs in this chat/);
    expect(host.querySelector('[data-testid="capability-background-resume"]')).not.toBeNull();
    expect(host.textContent).not.toMatch(RETIRED);
  });

  it('admins in Debug mode see the ids behind the chat', async () => {
    api.get.mockResolvedValue(caps({ debug: { identityId: 'id-1', templateId: null } }));
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    expect(host.querySelector('[data-testid="capabilities-debug"]')?.textContent).toBe('Debug · identity id-1 · template none');
  });
});

describe('changes go through POST /chats/:id/capabilities', () => {
  it('the inbox switch turns inbox watch on; the answer re-renders the sections', async () => {
    api.get.mockResolvedValue(everythingOn());
    const after = everythingOn();
    after.inboxWatch = { ...after.inboxWatch, enabled: true };
    after.identity = { name: 'Billing questions' };
    api.change.mockResolvedValue(after);
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    await click(host.querySelector('[data-testid="capability-inbox-switch"]'));
    expect(api.change).toHaveBeenCalledWith('chat-1', { kind: 'inbox_watch.enable' });
    expect(toasts.success).toHaveBeenCalledWith('Watching your inbox and calendar');
    expect(host.querySelector('[data-testid="capability-identity-name"]')?.textContent).toContain('Billing questions');
  });

  it('save as template sends the starters typed one per line', async () => {
    api.get.mockResolvedValue(caps());
    api.change.mockResolvedValue(caps({ template: { available: true, startedFrom: null, saved: { id: 't1', name: 'Billing', emoji: null, visibility: 'private' }, limit: 50 } }));
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    await click(host.querySelector('[data-testid="capability-save-template"]'));
    const textarea = host.querySelector('[data-testid="capability-template-form"] textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => { setter.call(textarea, 'Draft a reply\n\nSummarise the thread'); textarea.dispatchEvent(new Event('input', { bubbles: true })); });
    await click(host.querySelector('[data-testid="capability-template-save"]'));
    expect(api.change).toHaveBeenCalledWith('chat-1', { kind: 'template.save', starters: ['Draft a reply', 'Summarise the thread'] });
    expect(host.querySelector('[data-testid="capability-saved-template"]')?.textContent).toContain('Saved as the template “Billing”');
  });

  it('a refusal shows the server’s own sentence', async () => {
    api.get.mockResolvedValue(caps({ background: { status: 'active', schedules: [{ id: 's1', prompt: 'x', kind: 'recurring', enabled: true, nextRunAt: null }] } }));
    api.change.mockRejectedValue({ response: { data: { error: 'Nothing is running in the background for this chat.' } } });
    await mount(createElement(ChatCapabilitiesSection, { chatId: 'chat-1' }));
    await click(host.querySelector('[data-testid="capability-background-pause"]'));
    expect(api.change).toHaveBeenCalledWith('chat-1', { kind: 'background.pause' });
    expect(toasts.error).toHaveBeenCalledWith('Nothing is running in the background for this chat.');
  });
});

describe('Start from a template', () => {
  it('lists your templates, shared ones and team chats, and starts a chat from one', async () => {
    api.templates.mockResolvedValue({
      mine: [{ id: 't1', kind: 'template', name: 'Billing desk', emoji: null, description: 'Answers billing', starters: [], ownerName: 'You', isOwner: true }],
      shared: [{ id: 't2', kind: 'template', name: 'Writer', emoji: '✍️', description: '', starters: [], ownerName: 'Pat', isOwner: false }],
      gallery: [],
      team: [{ id: 'a1', kind: 'team', name: 'Support', emoji: null, description: '', starters: [], ownerName: 'Pat', isOwner: false }],
      limit: 50,
    });
    api.startFromTemplate.mockResolvedValue({ chatId: 'new-chat', kind: 'template', template: null });
    const onStarted = vi.fn();
    const onOpenChange = vi.fn();
    await mount(createElement(TemplatePickerDialog, { open: true, onOpenChange, onStarted }));
    const picker = document.body.querySelector('[data-testid="template-picker"]')!;
    expect([...picker.querySelectorAll('[data-template-group]')].map((n) => n.getAttribute('data-template-group'))).toEqual(['mine', 'shared', 'team']);
    expect(picker.textContent).toContain('by Pat');
    expect(picker.textContent).toContain('Opens your own conversation with it.');
    expect(picker.textContent).not.toMatch(RETIRED);
    await click(picker.querySelector('[data-template-item="t1"]'));
    expect(api.startFromTemplate).toHaveBeenCalledWith('t1');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onStarted).toHaveBeenCalledWith({ chatId: 'new-chat', kind: 'template', template: null });
  });

  it('no templates yet says how to make one', async () => {
    api.templates.mockResolvedValue({ mine: [], shared: [], gallery: [], team: [], limit: 50 });
    await mount(createElement(TemplatePickerDialog, { open: true, onOpenChange: vi.fn(), onStarted: vi.fn() }));
    expect(document.body.querySelector('[data-testid="template-picker-empty"]')?.textContent).toContain('Save as template');
  });
});

describe('the old Agents / Assistants URLs redirect', () => {
  it('/agents → the chats home', async () => {
    await mount(createElement(AgentsRedirect));
    expect(router.replace).toHaveBeenCalledWith('/');
  });

  it('/agents/<id> → that chat with the side panel’s Settings open', async () => {
    agentsApi.openThread.mockResolvedValue({ chatId: 'home-chat' });
    await mount(createElement(AgentRedirect));
    expect(agentsApi.openThread).toHaveBeenCalledWith('agent-1');
    expect(router.replace).toHaveBeenCalledWith('/?chatId=home-chat&panel=settings');
  });

  it('/agents/<id> with no access → the chats home', async () => {
    agentsApi.openThread.mockRejectedValue({ response: { status: 404 } });
    await mount(createElement(AgentRedirect));
    expect(router.replace).toHaveBeenCalledWith('/');
  });

  it('/assistants → the template picker', async () => {
    await mount(createElement(AssistantsRedirect));
    expect(router.replace).toHaveBeenCalledWith('/?templates=1');
  });
});

describe('source pins', () => {
  const read = (rel: string) => readFileSync(path.join(__dirname, rel), 'utf8');
  it('no Agents / Assistants / Notes / Tasks / Start-from-template rail rows; account menu holds Start from a template, Tasks, and Notes', () => {
    const page = read('../page.tsx');
    expect(page).not.toContain("router.push('/agents')");
    expect(page).not.toContain("router.push('/assistants')");
    expect(page).not.toMatch(/tNav\('(agents|assistants)/);
    expect(page).not.toContain("label={tCap('startFromTemplate')}");
    expect(page).not.toContain("label={tNav('notes')}");
    expect(page).not.toContain("label={tNav('tasks')}");
    expect(page).toContain('data-testid="account-menu-start-from-template"');
    expect(page).toContain('data-testid="account-menu-tasks"');
    expect(page).toContain('data-testid="account-menu-task-board-badge"');
    expect(page).toContain('data-testid="account-menu-notes"');
    expect(page).toContain('data-testid="home-start-from-template"');
    expect(page).toContain("const urlTemplates = urlParams?.get('templates') === '1';");
    expect(page).toContain("const urlPanelSettings = urlParams?.get('panel') === 'settings';");
    expect(page).toContain('capabilitiesChatId={user && !isKid ? (codeChatId || currentChatId) : null}');
    for (const key of ['agents', 'agentsTitle', 'assistants', 'assistantsTitle']) {
      expect((enCA.nav as Record<string, unknown>)[key]).toBeUndefined();
    }
  });

  it('the Settings tab mounts the sections right under the chat instructions', () => {
    const settings = read('./SessionSettingsSection.tsx');
    const instructions = settings.indexOf('<StandingInstructions chatId={instructionsChatId} />');
    const capabilities = settings.indexOf('<ChatCapabilitiesSection chatId={capabilitiesChatId} />');
    expect(instructions).toBeGreaterThan(0);
    expect(capabilities).toBeGreaterThan(instructions);
  });

  it('the chatCapabilities catalog never says agent or assistant (en-CA), and fr-CA never says agent / assistant either', () => {
    for (const msg of Object.values(enCA.chatCapabilities)) {
      const texts = typeof msg === 'string' ? [msg] : Object.values(msg as Record<string, string>);
      for (const t of texts) expect(t).not.toMatch(RETIRED);
    }
    for (const msg of Object.values(frCA.chatCapabilities as Record<string, unknown>)) {
      const texts = typeof msg === 'string' ? [msg] : Object.values(msg as Record<string, string>);
      for (const t of texts) expect(t).not.toMatch(/\b(agents?|assistants?)\b/i);
    }
  });
});
