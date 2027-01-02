// @vitest-environment jsdom
/**
 * Hermes-Plus (P1) web UI, RENDERED (jsdom, real React, the en-CA catalog):
 *  - the ready-made template gallery (cards: emoji, category, pinned-skill
 *    chips, weekly/watch badges) → Use template → result summary (pinned
 *    skills, skipped, paused note) → Open chat hands the home chat to the host;
 *  - the Import a pack control (paste JSON → POST import → summary + warnings,
 *    and a 422 shows the server's own sentence);
 *  - the chat Settings "Pinned skills" section: lazy load on open (resolves the
 *    agent by homeChatId), pin a library skill (scan warning surfaced), edit,
 *    unpin with confirm, download the pack, clone + navigate to the clone.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

const agentsApi = vi.hoisted(() => ({
  templates: vi.fn(),
  useTemplate: vi.fn(),
  importPack: vi.fn(),
  clone: vi.fn(),
  downloadPack: vi.fn(),
  list: vi.fn(),
  skills: vi.fn(),
  pinSkill: vi.fn(),
  updateSkill: vi.fn(),
  unpinSkill: vi.fn(),
}));
vi.mock('@/lib/api/named-agents', () => ({ namedAgentsApi: agentsApi }));
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));
const saveBlob = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/chat-transfer', () => ({ saveBlob }));

import { CuratedTemplatesGallery, ImportAgentPackPanel } from './AgentPackGallery';
import AgentPackSection from './AgentPackSection';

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
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
async function submitForm(form: Element | null) {
  if (!form) throw new Error('form not found');
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await settle();
}

const emptyImported = {
  skills: [],
  skillsSkipped: [],
  customTools: [],
  customToolsPendingCredentials: [],
  customToolsSkipped: [],
  schedules: [],
  proactive: null,
};

const template = {
  id: 'research-brief',
  name: 'Research brief',
  emoji: '🔎',
  color: 'blue',
  category: 'Research',
  description: 'A weekly brief on your topic.',
  instructions: 'Do research',
  pinnedLibrarySkills: ['research-brief', 'web-search'],
  schedule: { name: 'Weekly brief', prompt: 'Brief me', intervalMinutes: 10080 },
  proactive: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  agentsApi.templates.mockResolvedValue({ templates: [template], categories: ['Research'] });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = '';
});

describe('ready-made template gallery', () => {
  it('renders each template card (emoji, category, chips, weekly badge) and creates a chat from it', async () => {
    agentsApi.useTemplate.mockResolvedValue({
      agent: { id: 'a1', name: 'Research brief', emoji: '🔎', description: 'A weekly brief on your topic.', homeChatId: 'home-1' },
      template,
      imported: {
        ...emptyImported,
        skills: ['research-brief', 'web-search'],
        skillsSkipped: [{ name: 'scraper', reason: 'blocked by the safety scan' }],
        schedules: [{ id: 's1', name: 'Weekly brief', enabled: false }],
        proactive: { applied: true, enabled: false, note: 'Watch starts paused' },
      },
    });
    const onStarted = vi.fn();
    const onClose = vi.fn();
    await mount(createElement(CuratedTemplatesGallery, { onStarted, onClose }));

    const card = host.querySelector('[data-curated-template="research-brief"]')!;
    expect(card.textContent).toContain('Research brief');
    expect(card.textContent).toContain('Research');
    expect(card.textContent).toContain('research-brief');
    expect(card.textContent).toContain('web-search');
    expect(card.querySelector('[data-template-badge="weekly"]')).not.toBeNull();
    expect(card.querySelector('[data-template-badge="watch"]')).toBeNull();
    expect(host.textContent).not.toMatch(/\b(agents?|assistants?)\b/i);

    await click(host.querySelector('[data-use-template="research-brief"]'));
    expect(agentsApi.useTemplate).toHaveBeenCalledWith('research-brief');
    expect(toasts.success).toHaveBeenCalledWith('Created “Research brief”');

    const result = host.querySelector('[data-testid="curated-template-result"]')!;
    expect(result.textContent).toContain('Pinned skills: research-brief, web-search');
    expect(result.textContent).toContain('Skills skipped: scraper (blocked by the safety scan)');
    expect(result.textContent).toContain('Schedules created paused: Weekly brief');
    expect(result.textContent).toContain('Watch starts paused');
    expect(result.textContent).toContain('turn them on in this chat’s Settings');
    expect(onStarted).not.toHaveBeenCalled();

    await click(host.querySelector('[data-testid="curated-template-open"]'));
    expect(onStarted).toHaveBeenCalledWith({
      chatId: 'home-1',
      kind: 'template',
      template: { name: 'Research brief', emoji: '🔎', description: 'A weekly brief on your topic.', starters: [] },
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the server sentence when use-template is refused', async () => {
    agentsApi.useTemplate.mockRejectedValue({ response: { status: 422, data: { error: 'The safety scan refused this template.' } } });
    await mount(createElement(CuratedTemplatesGallery, { onStarted: vi.fn(), onClose: vi.fn() }));
    await click(host.querySelector('[data-use-template="research-brief"]'));
    expect(toasts.error).toHaveBeenCalledWith('The safety scan refused this template.');
  });
});

describe('import a pack', () => {
  it('pastes pack JSON, POSTs import, shows the summary + warnings and opens the new chat', async () => {
    agentsApi.importPack.mockResolvedValue({
      agent: { id: 'a2', name: 'Inbox triage', emoji: null, description: '', homeChatId: 'home-2' },
      imported: {
        ...emptyImported,
        skills: ['inbox-triage'],
        skillsSkipped: [{ name: 'evil', reason: 'blocked' }],
        customTools: ['crm-lookup'],
        customToolsPendingCredentials: [{ name: 'crm-lookup', placeholders: [{ target: 'header', envKey: 'CRM_API_KEY' }] }],
        customToolsSkipped: [{ name: 'bad-tool', reason: 'machine write' }],
        schedules: [{ id: 's1', name: 'Morning check', enabled: false, warning: 'runs paused' }],
        proactive: { applied: true, enabled: false },
      },
      warnings: ['One approval rule was dropped'],
    });
    const onStarted = vi.fn();
    const onClose = vi.fn();
    await mount(createElement(ImportAgentPackPanel, { onStarted, onClose }));

    await click(host.querySelector('[data-testid="pack-import-open-form"]'));
    const textarea = host.querySelector('[data-testid="pack-import-text"]') as HTMLTextAreaElement;
    await act(async () => { setValue(textarea, '{"format":"digby-agent-pack","version":1}'); });
    await click(host.querySelector('[data-testid="pack-import-submit"]'));

    expect(agentsApi.importPack).toHaveBeenCalledWith('{"format":"digby-agent-pack","version":1}');
    const result = host.querySelector('[data-testid="pack-import-result"]')!;
    expect(result.textContent).toContain('Created “Inbox triage”');
    expect(result.textContent).toContain('Pinned skills: inbox-triage');
    expect(result.textContent).toContain('Skills skipped: evil (blocked)');
    expect(result.textContent).toContain('Needs credentials: crm-lookup (CRM_API_KEY)');
    expect(result.textContent).toContain('Tools skipped: bad-tool (machine write)');
    expect(result.textContent).toContain('Morning check: runs paused');
    expect(result.textContent).toContain('Watch created paused.');
    expect(result.textContent).toContain('Warnings: One approval rule was dropped');
    expect(result.querySelector('[data-testid="pack-result-paused"]')).not.toBeNull();

    await click(host.querySelector('[data-testid="pack-import-open"]'));
    expect(onStarted).toHaveBeenCalledWith({
      chatId: 'home-2',
      kind: 'template',
      template: { name: 'Inbox triage', emoji: null, description: '', starters: [] },
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the 422 safety-scan message plainly', async () => {
    agentsApi.importPack.mockRejectedValue({ response: { status: 422, data: { error: 'That pack was refused: the safety scan found a problem.' } } });
    await mount(createElement(ImportAgentPackPanel, { onStarted: vi.fn(), onClose: vi.fn() }));
    await click(host.querySelector('[data-testid="pack-import-open-form"]'));
    await act(async () => { setValue(host.querySelector('[data-testid="pack-import-text"]') as HTMLTextAreaElement, '{"x":1}'); });
    await click(host.querySelector('[data-testid="pack-import-submit"]'));
    expect(host.querySelector('[data-testid="pack-import-error"]')?.textContent).toBe('That pack was refused: the safety scan found a problem.');
  });
});

describe('chat Settings pinned skills + pack controls', () => {
  const skill = {
    id: 's1',
    agentId: 'a1',
    name: 'research-brief',
    description: 'Writes a brief',
    body: 'Steps',
    skillMd: '---\nname: research-brief\n---',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  beforeEach(() => {
    agentsApi.list.mockResolvedValue({
      agents: [{ id: 'a1', name: 'Research desk', emoji: '🔎', description: '', homeChatId: 'chat-1' }],
      teamAgents: [],
      limit: 10,
    });
    agentsApi.skills.mockResolvedValue({ skills: [skill], limit: 20 });
  });

  async function openSection() {
    await mount(createElement(AgentPackSection, { chatId: 'chat-1' }));
    expect(agentsApi.list).not.toHaveBeenCalled();
    const details = host.querySelector('[data-testid="capability-pinned-skills"] details') as HTMLDetailsElement;
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
    await settle();
  }

  it('lazy-loads on open, pins a library skill (scan warning), edits and unpins with confirm', async () => {
    agentsApi.pinSkill.mockResolvedValue({
      skill: { ...skill, name: 'web-search', description: 'Search the web' },
      scan: { verdict: 'warn', warnings: 1, blocks: 0, summary: '1 suspicious line' },
    });
    agentsApi.updateSkill.mockResolvedValue({
      skill: { ...skill, description: 'Updated brief' },
      scan: { verdict: 'clean', warnings: 0, blocks: 0, summary: '' },
    });
    agentsApi.unpinSkill.mockResolvedValue({ removed: true, name: 'research-brief' });
    await openSection();

    expect(agentsApi.list).toHaveBeenCalled();
    expect(agentsApi.skills).toHaveBeenCalledWith('a1');
    const list = host.querySelector('[data-testid="pinned-skills-list"]')!;
    expect(list.textContent).toContain('research-brief');
    expect(list.textContent).toContain('Writes a brief');

    // Pin a built-in library skill.
    await click(host.querySelector('[data-testid="pinned-skill-add"]'));
    await act(async () => { setValue(host.querySelector('[data-testid="pinned-skill-library-input"]') as HTMLInputElement, 'web-search'); });
    await submitForm(host.querySelector('[data-testid="pinned-skill-form"]'));
    expect(agentsApi.pinSkill).toHaveBeenCalledWith('a1', { librarySkill: 'web-search' });
    expect(host.querySelector('[data-testid="pinned-skills-list"]')?.textContent).toContain('web-search');
    expect(host.querySelector('[data-testid="pinned-skills-notice"]')?.textContent).toBe('Safety scan: 1 suspicious line');

    // Edit the original skill's description + body.
    await click(host.querySelector('[data-pinned-skill="research-brief"] [data-testid="pinned-skill-edit"]'));
    await act(async () => {
      setValue(host.querySelector('[data-testid="pinned-skill-edit-description"]') as HTMLInputElement, 'Updated brief');
      setValue(host.querySelector('[data-testid="pinned-skill-edit-body"]') as HTMLTextAreaElement, 'New steps');
    });
    await click(host.querySelector('[data-testid="pinned-skill-save-edit"]'));
    expect(agentsApi.updateSkill).toHaveBeenCalledWith('a1', 'research-brief', { description: 'Updated brief', body: 'New steps' });
    expect(host.querySelector('[data-pinned-skill="research-brief"]')?.textContent).toContain('Updated brief');

    // Unpin needs the inline confirm.
    await click(host.querySelector('[data-pinned-skill="research-brief"] [data-testid="pinned-skill-unpin"]'));
    expect(agentsApi.unpinSkill).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="pinned-skill-unpin-confirm"]')?.textContent).toContain('Unpin “research-brief”?');
    await click(host.querySelector('[data-testid="pinned-skill-confirm-unpin"]'));
    expect(agentsApi.unpinSkill).toHaveBeenCalledWith('a1', 'research-brief');
    expect(host.querySelector('[data-pinned-skill="research-brief"]')).toBeNull();
    expect(toasts.success).toHaveBeenCalledWith('Skill unpinned');
  });

  it('downloads the pack (blob filename) and clones the chat then navigates to the clone’s Settings', async () => {
    agentsApi.downloadPack.mockResolvedValue({ text: '{"format":"digby-agent-pack"}', filename: 'research-desk.agent-pack.json', version: 'v1' });
    agentsApi.clone.mockResolvedValue({
      agent: { id: 'a2', name: 'Research desk (copy)', homeChatId: 'chat-2' },
      imported: { ...emptyImported, skills: ['research-brief'] },
      warnings: [],
    });
    await openSection();

    await click(host.querySelector('[data-testid="pack-download"]'));
    expect(agentsApi.downloadPack).toHaveBeenCalledWith('a1', 'Research desk');
    expect(saveBlob).toHaveBeenCalledTimes(1);
    const [blob, filename] = saveBlob.mock.calls[0];
    expect(filename).toBe('research-desk.agent-pack.json');
    expect(blob).toBeInstanceOf(Blob);
    expect(toasts.success).toHaveBeenCalledWith('Pack downloaded');

    await click(host.querySelector('[data-testid="agent-clone"]'));
    expect(agentsApi.clone).toHaveBeenCalledWith('a1');
    expect(toasts.success).toHaveBeenCalledWith('Cloned as “Research desk (copy)”. Schedules and watches start paused.');
    expect(router.push).toHaveBeenCalledWith('/?chatId=chat-2&panel=settings');
  });

  it('shows the server sentence when a pin is refused (422) and when no agent owns this chat', async () => {
    agentsApi.pinSkill.mockRejectedValue({ response: { status: 422, data: { error: 'The safety scan blocked that skill.' } } });
    await openSection();
    await click(host.querySelector('[data-testid="pinned-skill-add"]'));
    await act(async () => { setValue(host.querySelector('[data-testid="pinned-skill-library-input"]') as HTMLInputElement, 'evil'); });
    await submitForm(host.querySelector('[data-testid="pinned-skill-form"]'));
    expect(host.querySelector('[data-testid="pinned-skills-form-error"]')?.textContent).toBe('The safety scan blocked that skill.');

    act(() => root.unmount());
    host.remove();
    agentsApi.skills.mockClear();
    agentsApi.list.mockResolvedValue({ agents: [{ id: 'other', homeChatId: 'somewhere-else' }], teamAgents: [], limit: 10 });
    await mount(createElement(AgentPackSection, { chatId: 'chat-1' }));
    const details = host.querySelector('[data-testid="capability-pinned-skills"] details') as HTMLDetailsElement;
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
    await settle();
    expect(host.querySelector('[data-testid="pinned-skills-unavailable"]')).not.toBeNull();
    expect(agentsApi.skills).not.toHaveBeenCalled();
  });
});
