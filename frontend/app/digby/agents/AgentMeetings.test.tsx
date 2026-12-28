// @vitest-environment jsdom
/**
 * SUP-4 — the agent's Meetings tab rendered into a real DOM against a mocked
 * API. Pins: the tab on the agent page; loading / error / empty states and
 * the "not available on this Digby" banner; the send-to-meeting form
 * (validation before any request, the detected platform, server errors, and
 * disabled while paused or already in a meeting); the LIVE view (transcript,
 * action items so far, Leave with its confirm and the optional summary
 * post); the PAST view (TL;DR, action items with owners, decisions, open
 * questions, transcript); upcoming auto-joins; the settings form.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

const api = vi.hoisted(() => ({
  meta: vi.fn(), setAdmin: vi.fn(), list: vi.fn(), start: vi.fn(), upcoming: vi.fn(), settings: vi.fn(), updateSettings: vi.fn(), get: vi.fn(), leave: vi.fn(), finishLocal: vi.fn(),
}));
vi.mock('@/lib/api/meetings', async (orig) => ({ ...(await orig<typeof import('@/lib/api/meetings')>()), meetingsApi: api }));
const agentsApi = vi.hoisted(() => ({
  list: vi.fn(), meta: vi.fn(), activity: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), handoff: vi.fn(),
  pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), addSchedule: vi.fn(), setScheduleEnabled: vi.fn(), removeSchedule: vi.fn(),
  memories: vi.fn(), addMemory: vi.fn(), removeMemory: vi.fn(), shareMemory: vi.fn(),
}));
vi.mock('@/lib/api/named-agents', async (orig) => ({ ...(await orig<typeof import('@/lib/api/named-agents')>()), namedAgentsApi: agentsApi }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { AgentMeetings } from './AgentMeetings';
import { AgentDetail } from './AgentDetail';
import type { NamedAgent } from '@/lib/api/named-agents';
import type { MeetingDetail, MeetingSettings, MeetingSummary, MeetingsMeta } from '@/lib/api/meetings';

const agent = (over: Partial<NamedAgent> = {}): NamedAgent => ({
  id: 'ag1', name: 'Note taker', description: '', emoji: '📝', color: 'teal', status: 'active', statusNote: 'Working.', statusChangedAt: null,
  toolGroups: null, readsUserMemory: false, homeChatId: 'chat-home', ruleCount: 0, scheduleCount: 0, nextRunAt: null, running: false,
  waitingCount: 0, lastHandoffAt: null, createdAt: '', updatedAt: '', instructions: '', approvalRules: [], schedules: [], memoryCount: 0,
  ...over,
});

const META: MeetingsMeta = {
  available: true, unavailableReason: null, platforms: [{ id: 'meet', label: 'Google Meet' }, { id: 'zoom', label: 'Zoom' }, { id: 'teams', label: 'Microsoft Teams' }],
  announceOnJoin: true, audioFallbackAvailable: false, sovereign: false, isAdmin: false,
  limits: { leadMinutesMin: 0, leadMinutesMax: 15, keywordMax: 100, titleMax: 200, urlMax: 2048, lobbyTimeoutMinutes: 10 },
};
const SETTINGS: MeetingSettings = {
  autoJoin: false, leadMinutes: 1, onlyIfOrganizer: false, onlyWithExternal: false, keyword: '', answerQuestions: true,
  postSummaryInMeeting: false, emailSummary: false, allowConnectors: false, allowOwnerMemory: false, audioFallback: false,
};
const summary = (over: Partial<MeetingSummary> = {}): MeetingSummary => ({
  id: 'mt1', agentId: 'ag1', chatId: 'chat-mt1', platform: 'meet', platformLabel: 'Google Meet', title: 'Q3 planning', urlRedacted: 'https://meet.google.com/abc-…-hij',
  source: 'manual', scheduledStart: null, state: 'ended', live: false, endReason: 'ended', endSentence: 'The meeting ended.', error: null, participantCount: 3,
  actionItemCount: 1, transcriptLineCount: 2, hasSummary: true, captionsSource: 'captions', joinedAt: '2026-11-20T15:00:00Z', endedAt: '2026-11-20T15:42:00Z',
  createdAt: '2026-11-20T14:59:00Z', ...over,
});
const detail = (over: Partial<MeetingDetail> = {}): MeetingDetail => ({
  ...summary(),
  participants: [{ name: 'Ana', firstSeenAt: '' }, { name: 'Bo', firstSeenAt: '' }],
  actionItems: [{ text: 'Send the revised deck', owner: 'Bo' }],
  decisions: ['Ship on the 14th'],
  openQuestions: ['Who tells marketing?'],
  summary: '**Meeting notes — Q3 planning**\nGoogle Meet\n\n**TL;DR** We set the ship date and assigned the deck\\_v2.',
  summaryPostedAt: '2026-11-20T15:43:00Z',
  answersCount: 0,
  transcript: { lines: [
    { seq: 1, speaker: 'Ana', text: 'Let us ship on the 14th.', source: 'captions', spokenAt: '2026-11-20T15:01:00Z' },
    { seq: 2, speaker: 'Bo', text: 'I will send the deck.', source: 'chat', spokenAt: '2026-11-20T15:02:00Z' },
  ], after: 0, nextAfter: 2, hasMore: false },
  ...over,
});

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); }); }
async function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
  await flush();
}
const q = (sel: string) => host.querySelector(sel);
const btn = (label: string) => Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function type(el: Element | null, value: string) {
  if (!el) throw new Error('input not found');
  const input = el as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
  await flush();
}
async function submit(form: Element | null) {
  if (!form) throw new Error('form not found');
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  api.meta.mockResolvedValue(META);
  api.list.mockResolvedValue({ meetings: [], nextBefore: null });
  api.settings.mockResolvedValue(SETTINGS);
  api.upcoming.mockResolvedValue({ autoJoin: true, events: [], sources: ['google'] });
  api.get.mockResolvedValue(detail());
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('the Meetings tab', () => {
  it('is a tab on the agent page', async () => {
    agentsApi.get.mockResolvedValue(agent());
    agentsApi.meta.mockResolvedValue({ limits: {}, toolGroups: [], colors: [], ruleCategories: [], isAdmin: false });
    agentsApi.activity.mockResolvedValue({ items: [], nextCursor: null, agents: [] });
    await mount(createElement(AgentDetail, { agentId: 'ag1' }));
    const tab = Array.from(host.querySelectorAll('[role="tab"]')).find((t) => t.textContent?.includes('Meetings'));
    await click(tab);
    expect(q('[data-agent-meetings]')).not.toBeNull();
    expect(q('[data-send-to-meeting]')).not.toBeNull();
  });

  it('loading → empty states', async () => {
    let resolve!: (v: unknown) => void;
    api.list.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await mount(createElement(AgentMeetings, { agent: agent() }));
    expect(q('[aria-label="Loading meetings"]')).not.toBeNull();
    await act(async () => { resolve({ meetings: [], nextBefore: null }); });
    await flush();
    expect(q('[data-past-meetings]')?.textContent).toContain('No meetings yet');
    expect(q('[data-upcoming]')?.textContent).toContain('Auto-join is off');
  });

  it('an error offers a retry', async () => {
    api.meta.mockRejectedValueOnce(new Error('down'));
    await mount(createElement(AgentMeetings, { agent: agent() }));
    expect(host.textContent).toContain("Couldn't load meetings.");
    await click(btn('Try again') ?? Array.from(host.querySelectorAll('button')).find((b) => /retry|try again/i.test(b.textContent ?? '')));
    expect(q('[data-send-to-meeting]')).not.toBeNull();
  });

  it('says plainly when meetings are not available on this Digby', async () => {
    api.meta.mockResolvedValue({ ...META, available: false, unavailableReason: 'Meetings need the hosted browser service, which is not enabled on this Digby (BROWSER_SERVICE_ENABLED).' });
    await mount(createElement(AgentMeetings, { agent: agent() }));
    expect(q('[data-meetings-unavailable]')?.textContent).toContain('hosted browser service');
    expect((q('[data-send-to-meeting] button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('send to a meeting', () => {
  it('validates before any request, shows the detected platform, then joins', async () => {
    const joining = detail({ state: 'joining', live: true, endSentence: null, endedAt: null, joinedAt: null, summary: null });
    api.start.mockResolvedValue(joining);
    api.get.mockResolvedValue(joining); // the live view it opens polls the same meeting
    await mount(createElement(AgentMeetings, { agent: agent() }));
    const form = q('[data-send-to-meeting]');
    await submit(form);
    expect(host.textContent).toContain('Paste the meeting link');
    const url = form!.querySelector('input[type="url"]');
    await type(url, 'https://example.test/not-a-meeting');
    await submit(form);
    expect(host.textContent).toContain('Paste a Google Meet, Zoom or Microsoft Teams join link');
    expect(api.start).not.toHaveBeenCalled();
    await type(url, 'https://zoom.us/j/81234567890?pwd=FAKE');
    expect(q('[data-detected-platform]')?.getAttribute('data-detected-platform')).toBe('zoom');
    await submit(form);
    expect(api.start).toHaveBeenCalledWith('ag1', { url: 'https://zoom.us/j/81234567890?pwd=FAKE' });
    expect(mockToast.success).toHaveBeenCalledWith('Note taker is joining the meeting.');
    expect(q('[data-live-meeting]')).not.toBeNull();
  });

  it('shows the server\'s reason when it refuses', async () => {
    api.start.mockRejectedValue({ response: { status: 409, data: { error: 'Note taker is already in a meeting. Make it leave that one first.' } } });
    await mount(createElement(AgentMeetings, { agent: agent() }));
    await type(q('[data-send-to-meeting] input[type="url"]'), 'https://meet.google.com/abc-defg-hij');
    await submit(q('[data-send-to-meeting]'));
    expect(host.textContent).toContain('already in a meeting');
  });

  it('is disabled while the agent is paused, or already in a meeting', async () => {
    await mount(createElement(AgentMeetings, { agent: agent({ status: 'paused' }) }));
    expect(q('[data-send-disabled]')?.textContent).toContain('Note taker is paused');
    act(() => root.unmount()); host.remove();
    api.list.mockResolvedValue({ meetings: [summary({ id: 'live1', state: 'joined', live: true, endSentence: null, endedAt: null })], nextBefore: null });
    api.get.mockResolvedValue(detail({ id: 'live1', state: 'joined', live: true, endSentence: null, endedAt: null, summary: null }));
    await mount(createElement(AgentMeetings, { agent: agent() }));
    expect(q('[data-send-disabled]')?.textContent).toContain('already in a meeting');
  });
});

describe('the live view', () => {
  beforeEach(() => {
    api.list.mockResolvedValue({ meetings: [summary({ id: 'live1', state: 'joined', live: true, endSentence: null, endedAt: null })], nextBefore: null });
    api.get.mockResolvedValue(detail({ id: 'live1', state: 'joined', live: true, endSentence: null, endedAt: null, summary: null, openQuestions: [] }));
  });

  it('shows the transcript and the action items so far, and Leave confirms first', async () => {
    api.leave.mockResolvedValue(detail({ id: 'live1', state: 'leaving', live: true, endSentence: null, summary: null }));
    await mount(createElement(AgentMeetings, { agent: agent() }));
    const live = q('[data-live-meeting]')!;
    expect(live.querySelector('[data-meeting-live]')?.getAttribute('data-meeting-live')).toBe('true');
    expect(live.querySelector('[data-meeting-state]')?.textContent).toBe('In the meeting');
    expect(live.querySelector('[data-transcript]')?.textContent).toContain('Ana: Let us ship on the 14th.');
    expect(live.textContent).toContain('Action items so far');
    expect(live.querySelector('[data-action-items]')?.textContent).toContain('Send the revised deck— Bo');
    expect(live.querySelector('[data-meeting-summary]')).toBeNull();
    await click(live.querySelector('[data-leave-meeting]'));
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Make it leave the meeting?');
    await click(document.querySelector('[role="alertdialog"] [role="switch"]'));
    await click(document.querySelector('[data-confirm-leave]'));
    expect(api.leave).toHaveBeenCalledWith('live1', { postSummary: true });
  });

  it('shows Recording locally for an in_meeting local capture and finishes via finishLocal without postSummary switch', async () => {
    const localSummary = summary({
      id: 'local1', platform: 'local', platformLabel: 'Local audio', urlRedacted: 'local://audio',
      state: 'in_meeting', live: true, endReason: null, endSentence: null, endedAt: null, hasSummary: false, captionsSource: 'audio',
    });
    const localDetail = detail({
      ...localSummary, summary: null, openQuestions: [],
    });
    api.list.mockResolvedValue({ meetings: [localSummary], nextBefore: null });
    api.get.mockResolvedValue(localDetail);
    api.finishLocal.mockResolvedValue({
      id: 'local1', agentId: 'ag1', chatId: 'chat-mt1', title: 'Q3 planning',
      state: 'ended', endReason: 'owner_stopped', endedAt: '2026-11-20T15:45:00Z',
      transcriptLineCount: 2, summary: null, finalized: 'queued',
    });
    await mount(createElement(AgentMeetings, { agent: agent() }));
    const live = q('[data-live-meeting]')!;
    expect(live.querySelector('[data-meeting-live]')?.getAttribute('data-meeting-live')).toBe('true');
    expect(live.querySelector('[data-meeting-state="in_meeting"]')?.textContent).toBe('Recording locally');
    await click(live.querySelector('[data-leave-meeting]'));
    expect(document.querySelector('[role="alertdialog"] [role="switch"]')).toBeNull();
    await click(document.querySelector('[data-confirm-leave]'));
    expect(api.finishLocal).toHaveBeenCalledWith('local1');
    expect(api.leave).not.toHaveBeenCalled();
  });

  it('polls a live meeting and appends new lines', async () => {
    vi.useFakeTimers();
    try {
      await mount(createElement(AgentMeetings, { agent: agent() }));
      api.get.mockResolvedValue(detail({ id: 'live1', state: 'joined', live: true, endSentence: null, summary: null, transcript: { lines: [{ seq: 3, speaker: 'Cy', text: 'New line', source: 'captions', spokenAt: '2026-11-20T15:03:00Z' }], after: 2, nextAfter: 3, hasMore: false } }));
      await act(async () => { vi.advanceTimersByTime(3100); });
      await flush();
      expect(api.get).toHaveBeenLastCalledWith('live1', 2);
      expect(q('[data-transcript]')?.textContent).toContain('Cy: New line');
      expect(q('[data-transcript]')?.querySelectorAll('[data-line]').length).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a past meeting', () => {
  it('opens with the TL;DR, action items with owners, decisions, open questions and the transcript', async () => {
    api.list.mockResolvedValue({ meetings: [summary()], nextBefore: null });
    await mount(createElement(AgentMeetings, { agent: agent() }));
    await click(q('[data-meeting-row="mt1"]'));
    const view = q('[data-meeting-view="mt1"]')!;
    expect(view.getAttribute('data-meeting-live')).toBe('false');
    expect(view.querySelector('[data-meeting-summary]')?.textContent).toContain('We set the ship date and assigned the deck_v2.');
    expect(view.textContent).toContain('Send the revised deck— Bo');
    expect(view.textContent).toContain('Ship on the 14th');
    expect(view.textContent).toContain('Who tells marketing?');
    expect(view.textContent).toContain('Ana, Bo');
    expect(view.querySelector('[data-end-sentence]')?.textContent).toBe('The meeting ended.');
    expect(view.querySelector('[data-transcript]')?.textContent).toContain('Bochat: I will send the deck.');
    expect(view.querySelector('[data-leave-meeting]')).toBeNull();
    expect(view.querySelector('a[href*="chat-mt1"]')).not.toBeNull();
    await click(btn('All meetings'));
    expect(q('[data-past-meetings]')).not.toBeNull();
  });
});

describe('upcoming auto-joins and settings', () => {
  it('lists calendar events and what the agent will do', async () => {
    api.settings.mockResolvedValue({ ...SETTINGS, autoJoin: true });
    api.upcoming.mockResolvedValue({ autoJoin: true, sources: ['google'], events: [
      { title: 'Client call', start: '2026-11-21T15:00:00Z', platform: 'zoom', urlRedacted: 'https://zoom.us/j/812…890', willJoin: true, joinAt: '2026-11-21T14:59:00Z', reason: null, provider: 'google' },
      { title: 'Internal', start: '2026-11-21T16:00:00Z', platform: 'meet', urlRedacted: 'https://meet.google.com/abc-…-hij', willJoin: false, joinAt: null, reason: 'no_external', provider: 'google' },
    ] });
    await mount(createElement(AgentMeetings, { agent: agent() }));
    const rows = host.querySelectorAll('[data-upcoming-row]');
    expect(Array.from(rows).map((r) => r.getAttribute('data-upcoming-row'))).toEqual(['join', 'skip']);
    expect(rows[1].textContent).toContain('No one from outside your organisation');
  });

  it('saves only what changed; the audio fallback is unavailable unless an admin enabled it', async () => {
    api.updateSettings.mockImplementation(async (_id: string, patch: Partial<MeetingSettings>) => ({ ...SETTINGS, ...patch }));
    await mount(createElement(AgentMeetings, { agent: agent() }));
    const form = q('[data-meeting-settings]')!;
    expect((form.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect((form.querySelector('[data-setting="audioFallback"] [role="switch"]') as HTMLButtonElement).disabled).toBe(true);
    expect(form.querySelector('[data-admin-announce]')).toBeNull();
    await click(form.querySelector('[data-setting="autoJoin"] [role="switch"]'));
    await click(form.querySelector('[data-setting="onlyWithExternal"] [role="switch"]'));
    await submit(form);
    expect(api.updateSettings).toHaveBeenCalledWith('ag1', { autoJoin: true, onlyWithExternal: true });
    expect(mockToast.success).toHaveBeenCalledWith('Meeting settings saved');
  });

  it('admins see the announce-on-join switch', async () => {
    api.meta.mockResolvedValue({ ...META, isAdmin: true });
    api.setAdmin.mockResolvedValue({ announceOnJoin: false });
    await mount(createElement(AgentMeetings, { agent: agent() }));
    await click(q('[data-admin-announce] [role="switch"]'));
    expect(api.setAdmin).toHaveBeenCalledWith({ announceOnJoin: false });
  });
});
