// @vitest-environment jsdom
/**
 * SUP-6 — an agent's Team tab rendered into a real DOM against a mocked API.
 * Pins: publishing (pick a team → publish; no team → says so; a ghost home
 * blocks it), unpublishing behind a confirmation, the people list (add a
 * collaborator; making someone a manager shows the warning and sends the
 * acknowledgement; remove), the team-wide default switch, each app's identity
 * (lending the owner's account shows the warning and sends the
 * acknowledgement; unavailable modes are disabled with their reason), what a
 * MANAGER does not get (publishing, granting managers, the owner's account),
 * the load error, and a French (fr-CA) render.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ team: vi.fn(), publish: vi.fn(), unpublish: vi.fn(), updateTeam: vi.fn(), addMember: vi.fn(), updateMember: vi.fn(), removeMember: vi.fn() }));
vi.mock('@/lib/api/named-agents', async (orig) => {
  const real = await orig<typeof import('@/lib/api/named-agents')>();
  return { ...real, namedAgentsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import { AgentTeam } from './AgentTeam';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { IdentityAppView, TeamView } from '@/lib/api/named-agents';

const agent = { id: 'ag1', name: 'Ops buddy' };
const app = (id: string, label: string, mode: IdentityAppView['mode'] = 'user', over: Partial<IdentityAppView> = {}): IdentityAppView => ({
  app: id, label, mode, inTools: true,
  modes: [{ mode: 'user', available: true }, { mode: 'owner', available: true }, { mode: 'bot', available: false, reason: 'no_bot' }],
  ...over,
});
const view = (over: Partial<TeamView> = {}): TeamView => ({
  agentId: 'ag1', viewerRole: 'owner', published: true, organization: { id: 'org1', name: 'Acme' },
  publishTargets: [{ id: 'org1', name: 'Acme' }, { id: 'org2', name: 'Globex' }], publishBlocked: null, defaultRole: 'none',
  members: [
    { userId: 'u-mia', name: 'Mia Manager', email: 'mia@acme.test', role: 'manager', addedAt: '' },
    { userId: 'u-carl', name: 'Carl Collab', email: 'carl@acme.test', role: 'collaborator', addedAt: '' },
  ],
  identities: [
    app('connector_google', 'Google Workspace'),
    app('connector_slack', 'Slack', 'user', { modes: [{ mode: 'user', available: true }, { mode: 'owner', available: true }, { mode: 'bot', available: true }] }),
    app('connector_plaid', 'Banking (Plaid)', 'user', { modes: [{ mode: 'user', available: true }, { mode: 'owner', available: false, reason: 'personal_app' }, { mode: 'bot', available: false, reason: 'no_bot' }] }),
    app('connector_github', 'GitHub', 'user', { inTools: false }),
  ],
  canGrantManager: true, canUseOwnerAccounts: true, learningsWaiting: 2, limits: { membersMax: 100 },
  ...over,
});

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); }); }
async function mount(el: ReactElement = createElement(AgentTeam, { agent })) {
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
async function type(el: HTMLInputElement | null, value: string) {
  if (!el) throw new Error('input not found');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
}
async function submit(form: HTMLFormElement | null) {
  if (!form) throw new Error('form not found');
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}
const dialog = () => document.querySelector('[role="alertdialog"]');

beforeEach(() => {
  vi.clearAllMocks();
  api.team.mockResolvedValue(view());
  api.publish.mockResolvedValue(view());
  api.unpublish.mockResolvedValue({ unpublished: true });
  api.updateTeam.mockImplementation(async (_id: string, patch: any) => view({ ...(patch.defaultRole ? { defaultRole: patch.defaultRole } : {}) }));
  api.addMember.mockResolvedValue(view());
  api.updateMember.mockResolvedValue(view());
  api.removeMember.mockResolvedValue(view({ members: [] }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

describe('publishing', () => {
  it('an unpublished agent: pick a team, publish', async () => {
    api.team.mockResolvedValueOnce(view({ published: false, organization: null, members: [] }));
    const onPublishedChange = vi.fn();
    await mount(createElement(AgentTeam, { agent, onPublishedChange }));
    expect(q('[data-agent-team]')!.getAttribute('data-team-published')).toBe('no');
    expect(host.textContent).not.toContain('Who can use it');
    await choose(host.querySelector('select'), 'org2');
    await click(btn('Publish'));
    expect(api.publish).toHaveBeenCalledWith('ag1', 'org2');
    expect(onPublishedChange).toHaveBeenCalledWith(true);
    expect(mockToast.success).toHaveBeenCalledWith('Published to Globex.');
  });

  it('no team to publish to says so; a ghost home blocks publishing', async () => {
    api.team.mockResolvedValueOnce(view({ published: false, organization: null, publishTargets: [] }));
    await mount();
    expect(q('[data-team-no-targets]')!.textContent).toContain('You are not in a team yet');
    act(() => root.unmount());
    api.team.mockResolvedValueOnce(view({ published: false, organization: null, publishBlocked: 'ghost_home' }));
    await mount();
    expect(btn('Publish')!.disabled).toBe(true);
    expect(host.textContent).toContain('Turn ghost mode off to publish it.');
  });

  it('unpublishing asks first', async () => {
    await mount();
    expect(q('[data-team-org]')!.textContent).toBe('Published to Acme.');
    await click(btn('Unpublish'));
    expect(dialog()!.textContent).toContain('Everyone else loses access straight away.');
    expect(api.unpublish).not.toHaveBeenCalled();
    await click(document.querySelector('[data-team-confirm="unpublish"]'));
    expect(api.unpublish).toHaveBeenCalledWith('ag1');
  });
});

describe('people', () => {
  it('lists people with their roles; adds a collaborator; removes someone', async () => {
    await mount();
    expect([...host.querySelectorAll('[data-team-member]')].map((li) => [li.getAttribute('data-team-member'), li.getAttribute('data-team-role')])).toEqual([['u-mia', 'manager'], ['u-carl', 'collaborator']]);
    await type(host.querySelector('input[placeholder="Email or username of a teammate"]') as HTMLInputElement, 'nate@acme.test');
    await submit(host.querySelector('form'));
    expect(api.addMember).toHaveBeenCalledWith('ag1', { identifier: 'nate@acme.test', role: 'collaborator' });
    await click(btn('Remove Carl Collab'));
    expect(api.removeMember).toHaveBeenCalledWith('ag1', 'u-carl');
    expect(q('[data-team-members-empty]')).not.toBeNull();
  });

  it('making someone a manager shows the warning, then sends the acknowledgement', async () => {
    await mount();
    await choose(host.querySelector('[data-team-member="u-carl"] select'), 'manager');
    expect(api.updateMember).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toContain('Your own runs of the agent, including its schedules, follow those changes with your accounts.');
    await click(document.querySelector('[data-team-confirm="manager"]'));
    expect(api.updateMember).toHaveBeenCalledWith('ag1', 'u-carl', { role: 'manager', acknowledgeManager: true });
  });

  it('the team-wide default switch', async () => {
    await mount();
    await click(host.querySelector('[role="switch"]'));
    expect(api.updateTeam).toHaveBeenCalledWith('ag1', { defaultRole: 'collaborator' });
  });
});

describe('whose accounts it uses', () => {
  it('lists the apps in its tools; unavailable modes are disabled with their reason', async () => {
    await mount();
    expect([...host.querySelectorAll('[data-identity-app]')].map((li) => li.getAttribute('data-identity-app'))).toEqual(['connector_google', 'connector_slack', 'connector_plaid']);
    const plaid = host.querySelector('[data-identity-app="connector_plaid"] select') as HTMLSelectElement;
    const owner = [...plaid.options].find((o) => o.value === 'owner')!;
    expect(owner.disabled).toBe(true);
    expect(owner.textContent).toBe('The owner’s account (not available: never lent)');
    const googleBot = [...(host.querySelector('[data-identity-app="connector_google"] select') as HTMLSelectElement).options].find((o) => o.value === 'bot')!;
    expect(googleBot.disabled).toBe(true);
    expect(googleBot.textContent).toBe('The Digby bot (not available: no bot for this app)');
  });

  it('lending the owner\'s account shows the warning first, then sends the acknowledgement', async () => {
    await mount();
    await choose(host.querySelector('[data-identity-app="connector_google"] select'), 'owner');
    expect(api.updateTeam).not.toHaveBeenCalled();
    const d = dialog()!.textContent ?? '';
    expect(d).toContain('Let teammates use your Google Workspace account?');
    expect(d).toContain('Every change on your account (sending, posting, creating, editing) waits for your approval in your inbox');
    await click(document.querySelector('[data-team-confirm="owner_account"]'));
    expect(api.updateTeam).toHaveBeenCalledWith('ag1', { identities: { connector_google: 'owner' }, acknowledgeOwnerAccounts: true });
  });

  it('picking the bot needs no warning', async () => {
    await mount();
    await choose(host.querySelector('[data-identity-app="connector_slack"] select'), 'bot');
    expect(api.updateTeam).toHaveBeenCalledWith('ag1', { identities: { connector_slack: 'bot' } });
  });
});

describe('a manager\'s view', () => {
  it('no publishing controls, no manager grants, no lending the owner\'s account; managers are locked', async () => {
    api.team.mockResolvedValueOnce(view({ viewerRole: 'manager', canGrantManager: false, canUseOwnerAccounts: false, publishTargets: [] }));
    await mount();
    expect(btn('Unpublish')).toBeUndefined();
    expect(btn('Publish')).toBeUndefined();
    const addRole = host.querySelector('form select') as HTMLSelectElement;
    expect([...addRole.options].map((o) => o.value)).toEqual(['collaborator']);
    const miaSelect = host.querySelector('[data-team-member="u-mia"] select') as HTMLSelectElement;
    expect(miaSelect.disabled).toBe(true);
    expect(btn('Remove Mia Manager')!.disabled).toBe(true);
    const owner = [...(host.querySelector('[data-identity-app="connector_google"] select') as HTMLSelectElement).options].find((o) => o.value === 'owner')!;
    expect(owner.disabled).toBe(true);
    expect(owner.textContent).toContain('only the owner can turn this on');
    expect(host.textContent).not.toContain('Your own runs always use your own accounts.');
  });
});

describe('states', () => {
  it('a load error offers Retry', async () => {
    api.team.mockRejectedValueOnce(new Error('down'));
    await mount();
    expect(host.textContent).toContain('Couldn’t load the team.');
    await click(btn(/Retry|Try again/));
    expect(api.team).toHaveBeenCalledTimes(2);
  });

  it('a failed save says why', async () => {
    api.addMember.mockRejectedValueOnce({ response: { data: { error: 'No member of this team has that email or username.' } } });
    await mount();
    await type(host.querySelector('input[placeholder="Email or username of a teammate"]') as HTMLInputElement, 'otto@acme.test');
    await submit(host.querySelector('form'));
    expect(mockToast.error).toHaveBeenCalledWith('No member of this team has that email or username.');
  });
});

describe('in French (fr-CA)', () => {
  it('renders from the fr-CA catalog — no English copy left', async () => {
    await mount(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, createElement(AgentTeam, { agent })));
    const text = host.textContent ?? '';
    expect(text).toContain('Publication');
    expect(text).toContain('Publié dans Acme.');
    expect(text).toContain('Qui peut l’utiliser');
    expect(text).toContain('Les comptes qu’il utilise');
    expect(text).toContain('Tout le monde dans Acme peut l’utiliser comme collaborateur');
    expect(text).toContain('Le compte du propriétaire (non disponible : jamais prêté)');
    for (const english of ['Publishing', 'Who can use it', 'Whose accounts it uses', 'Unpublish', 'Their own account']) expect(text).not.toContain(english);
  });
});
