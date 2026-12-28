/// <reference types="node" />
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DigbyApiClient,
  ambientWatchApi,
  homePanelsApi,
  normalizeHomePanel,
  normalizeHomePanelsResponse,
  normalizeTaskBoardResponse,
  taskBoardApi,
  type FetchLike,
  type HomePanel,
  type TaskBoardResponse,
} from '@digby/api';
import {
  extractFindingContextFromMessages,
  filterTaskBoardForUser,
  isAccountWatchSentinel,
  isNavigableChatId,
  resolveHomePanelOpenAction,
  resolveSafeFindingLink,
  stripRawUuids,
  summarizeActionFeedCounts,
} from './action-feed-helpers';

const readMobile = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

function mockClient(handler: (url: string, init?: Parameters<FetchLike>[1]) => { status?: number; body: unknown }) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const client = new DigbyApiClient({
    baseUrl: 'https://digby.example.test',
    accessToken: 'tok-test',
    fetch: async (url, init) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
      const res = handler(url, init);
      const status = res.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => res.body,
        text: async () => JSON.stringify(res.body),
      };
    },
  });
  return { client, calls };
}

describe('packages/api taskBoardApi & homePanelsApi clients + normalizers', () => {
  it('taskBoardApi.get fetches /api/digby/task-board and normalizes buckets & counts', async () => {
    const { client, calls } = mockClient(() => ({
      body: {
        success: true,
        data: {
          running: [
            { id: 'r1', chatId: 'chat-1', title: 'Draft memo', startedAt: '2026-12-03T10:00:00Z', summary: 'Working', source: 'chat' },
          ],
          waitingOnYou: [
            {
              itemType: 'confirmation',
              id: 'cf-1',
              chatId: 'chat-1',
              chatTitle: 'Email client',
              tool: 'gmail_send_email',
              summary: 'Send update email',
              createdAt: '2026-12-03T10:00:00Z',
              expiresAt: '2026-12-03T11:00:00Z',
              stale: false,
              approvalPreview: {
                who: 'alex@example.com',
                where: 'Gmail',
                whatChanges: 'Send email "Weekly update"',
                reversible: false,
              },
            },
            {
              itemType: 'finding',
              id: 'f-1',
              agentId: 'ag-1',
              chatId: 'chat-2',
              kind: 'deadline',
              source: 'gmail',
              title: 'Reply to vendor quote',
              summary: 'Quote expires Friday',
              dueAt: '2026-12-05T17:00:00Z',
              createdAt: '2026-12-03T09:00:00Z',
              action: { draft: { subject: 'Re: Quote', link: 'https://mail.google.com/mail/u/0/#drafts' } },
            },
            { itemType: 'unknown_garbage', id: 'bad' },
          ],
          scheduled: [
            {
              id: 's-1',
              name: 'Morning brief',
              prompt: 'Summarize inbox',
              kind: 'recurring',
              intervalSec: null,
              cronExpr: '0 8 * * *',
              cronHuman: 'Every day at 8:00 AM',
              timezone: 'America/Toronto',
              nextRunAt: '2026-12-04T13:00:00Z',
              lastFiredAt: null,
              lastStatus: 'ok',
              consecFailures: 0,
              sessionId: 'chat-3',
              chatTitle: 'Briefing',
              enabled: true,
            },
          ],
          done: [],
          generatedAt: '2026-12-03T10:05:00Z',
        },
      },
    }));

    const api = taskBoardApi(client);
    const board = await api.get();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://digby.example.test/api/digby/task-board');
    assert.equal(calls[0].method, 'GET');
    assert.equal(board.counts.running, 1);
    assert.equal(board.counts.waitingOnYou, 2);
    assert.equal(board.counts.scheduled, 1);
    assert.equal(board.counts.done, 0);
    assert.equal(board.waitingOnYou[0].itemType, 'confirmation');
    assert.equal(board.waitingOnYou[1].itemType, 'finding');
  });

  it('taskBoardApi calls finding action, confirm, and cancel routes cleanly', async () => {
    const { client, calls } = mockClient((url) => {
      if (url.includes('/findings/')) {
        return { body: { success: true, data: { id: 'f-1', agentId: 'ag-1', status: 'done', snoozedUntil: null, resolvedAt: '2026-12-03T10:10:00Z' } } };
      }
      return { body: { success: true } };
    });

    const api = taskBoardApi(client);
    const acted = await api.actOnFinding('f-1', { action: 'done' });
    assert.equal(acted.status, 'done');
    const confirmed = await api.confirmAction('cf-1');
    assert.equal(confirmed.success, true);
    const cancelled = await api.cancelAction('cf-2');
    assert.equal(cancelled.success, true);

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.replace('https://digby.example.test', '')}`),
      [
        'POST /api/digby/task-board/findings/f-1/action',
        'POST /api/digby/confirmations/cf-1/confirm',
        'POST /api/digby/confirmations/cf-2/cancel',
      ]
    );
  });

  it('homePanelsApi.list and refresh hit /api/digby/home-panels and normalize defensively', async () => {
    const { client, calls } = mockClient((url, init) => {
      if (init?.method === 'POST' && url.endsWith('/refresh')) {
        return {
          body: {
            success: true,
            data: {
              panel: {
                id: 'p-1',
                title: 'Open commitments',
                kind: 'commitments',
                refreshIntervalMin: 30,
                lastRefreshedAt: '2026-12-03T10:12:00Z',
                cachedSummary: '1 open commitment',
                items: [{ id: 'i-1', title: 'Send signed PDF' }],
                createdAt: '2026-12-01T00:00:00Z',
              },
            },
          },
        };
      }
      return {
        body: {
          success: true,
          data: {
            panels: [
              {
                id: 'p-1',
                title: 'Open commitments',
                kind: 'commitments',
                refreshIntervalMin: 30,
                lastRefreshedAt: null,
                createdAt: '2026-12-01T00:00:00Z',
              },
              { id: 'bad', kind: 'not_a_real_kind' },
            ],
          },
        },
      };
    });

    const api = homePanelsApi(client);
    const panels = await api.list();
    assert.equal(panels.length, 1);
    assert.equal(panels[0].id, 'p-1');

    const refreshed = await api.refresh('p-1');
    assert.equal(refreshed.cachedSummary, '1 open commitment');
    assert.equal(refreshed.items?.length, 1);

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.replace('https://digby.example.test', '')}`),
      [
        'GET /api/digby/home-panels',
        'POST /api/digby/home-panels/p-1/refresh',
      ]
    );
  });

  it('normalizers fail soft on malformed or empty payloads', () => {
    const empty = normalizeTaskBoardResponse(null);
    assert.deepEqual(empty.counts, { running: 0, waitingOnYou: 0, scheduled: 0, done: 0 });
    assert.equal(normalizeHomePanel({ id: 'x', kind: 'bogus' }), null);
    assert.deepEqual(normalizeHomePanelsResponse(undefined), []);
  });
});

describe('action-feed-helpers fleet filtering, UUID scrubbing, links & panel routing', () => {
  it('filters fleetHidden chats and scrubs raw 36-char UUIDs & internal prefixes', () => {
    const rawBoard: TaskBoardResponse = {
      running: [
        { id: 'r1', chatId: 'fleet-sup', title: 'Fleet sweep', startedAt: '2026-12-03T10:00:00Z', summary: '', source: 'coding' },
        { id: 'r2', chatId: 'user-chat', title: 'Review 123e4567-e89b-12d3-a456-426614174000 doc', startedAt: '2026-12-03T10:00:00Z', summary: 'run_abcdef1234 checking', source: 'chat' },
      ],
      waitingOnYou: [
        {
          itemType: 'confirmation',
          id: 'cf-hidden',
          chatId: 'fleet-sup',
          chatTitle: 'Fleet',
          tool: 'x',
          summary: 'Hidden',
          createdAt: '2026-12-03T10:00:00Z',
          expiresAt: '2026-12-03T11:00:00Z',
          stale: false,
          approvalPreview: { where: 'GitHub', whatChanges: 'Hidden', reversible: false },
        },
        {
          itemType: 'finding',
          id: 'f-visible',
          agentId: 'ag-1',
          chatId: 'user-chat',
          kind: 'decision',
          source: 'gmail',
          title: 'Approve invoice 123e4567-e89b-12d3-a456-426614174000',
          summary: 'cf_12345678 awaiting decision',
          dueAt: null,
          createdAt: '2026-12-03T10:00:00Z',
          action: null,
        },
      ],
      scheduled: [
        {
          id: 's1',
          name: 'Fleet pulse',
          prompt: 'tick',
          kind: 'recurring',
          intervalSec: 3600,
          cronExpr: null,
          cronHuman: null,
          timezone: null,
          nextRunAt: '2026-12-03T11:00:00Z',
          lastFiredAt: null,
          lastStatus: null,
          consecFailures: 0,
          sessionId: 'fleet-sup',
          chatTitle: 'Fleet',
          enabled: true,
        },
      ],
      done: [],
      counts: { running: 2, waitingOnYou: 2, scheduled: 1, done: 0 },
      generatedAt: '2026-12-03T10:00:00Z',
    };

    const filtered = filterTaskBoardForUser(rawBoard, { chatIds: ['fleet-sup'], projectIds: [] });
    assert.ok(filtered);
    assert.deepEqual(filtered.counts, { running: 1, waitingOnYou: 1, scheduled: 0, done: 0 });
    assert.equal(filtered.running[0].title, 'Review doc');
    assert.equal(filtered.running[0].summary, 'checking');
    assert.equal(filtered.waitingOnYou[0].itemType, 'finding');
    if (filtered.waitingOnYou[0].itemType === 'finding') {
      assert.equal(filtered.waitingOnYou[0].title, 'Approve invoice');
      assert.equal(filtered.waitingOnYou[0].summary, 'awaiting decision');
    }
    assert.equal(stripRawUuids('Ticket 550e8400-e29b-41d4-a716-446655440000 ready'), 'Ticket ready');
    assert.equal(summarizeActionFeedCounts(filtered).hasActivity, true);
  });

  it('validates navigable chat IDs and HTTPS-only finding links', () => {
    assert.equal(isNavigableChatId('chat_123'), true);
    assert.equal(isNavigableChatId('anon-abc'), false);
    assert.equal(isNavigableChatId('chatless-123'), false);
    assert.equal(isNavigableChatId('../evil'), false);

    assert.deepEqual(
      resolveSafeFindingLink({ action: { draft: { link: 'https://mail.google.com/mail/u/0/#drafts' } } }),
      { url: 'https://mail.google.com/mail/u/0/#drafts', isDraft: true }
    );
    assert.equal(resolveSafeFindingLink({ action: { link: 'javascript:alert(1)' } }), null);
    assert.equal(resolveSafeFindingLink({ action: { link: 'http://localhost:3000/secret' } }), null);
  });

  it('resolves Home Panel open actions cleanly across panel kinds', () => {
    const base: Omit<HomePanel, 'kind'> = {
      id: 'p1',
      title: 'My panel',
      refreshIntervalMin: 30,
      lastRefreshedAt: null,
      createdAt: '2026-12-03T00:00:00Z',
    };
    assert.deepEqual(resolveHomePanelOpenAction({ ...base, kind: 'commitments', items: [] }), { kind: 'inbox' });
    assert.deepEqual(
      resolveHomePanelOpenAction({ ...base, kind: 'commitments', items: [{ id: '1', title: 'A', chatId: 'c-9' }] }),
      { kind: 'chat', chatId: 'c-9' }
    );
    assert.deepEqual(resolveHomePanelOpenAction({ ...base, kind: 'plaid', items: [] }), { kind: 'integrations' });
    assert.deepEqual(
      resolveHomePanelOpenAction({ ...base, kind: 'custom_prompt', prompt: 'Summarize renewals' }),
      { kind: 'prompt', prompt: 'Summarize renewals' }
    );
  });
});

describe('Wave 2B security & regression pins (Action Feed + Share Sheet)', () => {
  it('gates 1-tap Home approval behind confirmWithDevice and keeps SUPPORT_EMAIL intact', () => {
    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes("const SUPPORT_EMAIL = 'digby@digby.ai';"));
    assert.ok(ws.includes('confirmWithDevice('));
    assert.ok(ws.includes('taskBoard.confirmAction('));
    assert.ok(ws.includes('filterTaskBoardForUser('));
  });

  it('app.json registers Android ACTION_SEND filters without regressing version, mic plist, or audio bg flag', () => {
    const appJson = JSON.parse(readMobile('app.json')) as {
      expo: {
        version: string;
        ios: { infoPlist: { NSMicrophoneUsageDescription?: string } };
        android: {
          softwareKeyboardLayoutMode?: string;
          intentFilters?: Array<{ action: string; data?: Array<{ mimeType?: string }>; category?: string[] }>;
        };
        plugins: Array<string | [string, Record<string, unknown>]>;
      };
    };
    assert.equal(appJson.expo.version, '1.0.4');
    assert.equal(appJson.expo.android.softwareKeyboardLayoutMode, 'resize');
    assert.ok(appJson.expo.ios.infoPlist.NSMicrophoneUsageDescription?.includes('microphone'));
    const audioPlugin = appJson.expo.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-audio') as
      | [string, Record<string, unknown>]
      | undefined;
    assert.ok(audioPlugin);
    assert.equal(audioPlugin[1].enableBackgroundPlayback, false);

    const sendFilter = appJson.expo.android.intentFilters?.find((f) => f.action === 'SEND');
    assert.ok(sendFilter, 'app.json must register Android ACTION_SEND intent filter');
    const mimes = (sendFilter.data ?? []).map((d) => d.mimeType);
    assert.ok(mimes.includes('text/plain'));
    assert.ok(mimes.includes('image/*'));
    assert.ok(mimes.includes('application/pdf'));
    assert.ok(sendFilter.category?.includes('DEFAULT'));
  });

  it('app/share.tsx uses KeyboardAvoidingView behavior="padding" and never embeds a WebView', () => {
    const share = readMobile('app/share.tsx');
    assert.ok(share.includes('behavior="padding"'));
    assert.ok(!share.includes('react-native-webview'));
    assert.ok(!share.includes('<WebView'));
    assert.ok(share.includes('buildFolderTree('));
    assert.ok(share.includes('uploadAttachment('));
  });

  it('taskBoardApi.openFindingChat, getFindingStatus, threadChatId normalization, and ambientWatchApi hit the live routes', async () => {
    const { client, calls } = mockClient((url, init) => {
      if (url.endsWith('/findings/f-chanel/open-chat') && init?.method === 'POST') {
        return {
          body: {
            success: true,
            data: { chatId: 'chat-chanel', created: true, findingId: 'f-chanel', title: 'Chanel Souplissimo', status: 'open', hydrated: true },
          },
        };
      }
      if (url.endsWith('/findings/f-chanel') && (init?.method ?? 'GET') === 'GET') {
        return {
          body: {
            success: true,
            data: { id: 'f-chanel', status: 'open', kind: 'deadline', source: 'gmail', title: 'Chanel Souplissimo', dueAt: null, link: null, isDraft: false, threadChatId: 'chat-chanel' },
          },
        };
      }
      if (url.endsWith('/ambient-watch/status')) {
        return {
          body: {
            success: true,
            data: {
              enabled: true,
              optedOut: false,
              autoEnabled: true,
              personalContextEnabled: true,
              connected: true,
              available: { mail: ['google'], calendar: ['google'], documents: ['google'] },
              settings: { sources: { mail: true, calendar: true, documents: true }, cadenceHours: 4, morningPass: true, workStartHour: 8, workEndHour: 19, weekdaysOnly: false, quietStartHour: 22, quietEndHour: 7 },
              timezone: 'America/Edmonton',
              timezoneKnown: true,
              running: false,
              lastPass: null,
              openFindingsCount: 4,
              switchedOff: false,
              limits: { cadenceHours: [2, 4, 8], newPerPassMax: 5, draftsPerPassMax: 3, waitingThresholdDays: 3 },
            },
          },
        };
      }
      if (url.endsWith('/ambient-watch/settings') && init?.method === 'PUT') {
        return { body: { success: true, data: { enabled: false, personalContextEnabled: true } } };
      }
      if (url.endsWith('/ambient-watch/run') && init?.method === 'POST') {
        return { body: { success: true, data: { started: true } } };
      }
      return { body: { success: true, data: {} } };
    });

    const tb = taskBoardApi(client);
    const opened = await tb.openFindingChat('f-chanel');
    assert.equal(opened.chatId, 'chat-chanel');
    const st = await tb.getFindingStatus('f-chanel');
    assert.equal(st.threadChatId, 'chat-chanel');

    const normalized = normalizeTaskBoardResponse({
      waitingOnYou: [
        {
          itemType: 'finding',
          id: 'f-chanel',
          agentId: 'ag-ambient',
          chatId: null,
          threadChatId: 'chat-chanel',
          kind: 'deadline',
          source: 'gmail',
          title: 'Chanel Souplissimo',
          summary: 'Vendor replied',
          dueAt: null,
          createdAt: '2026-12-08T00:00:00Z',
          action: null,
        },
      ],
    });
    assert.equal(normalized.waitingOnYou[0]?.itemType, 'finding');
    if (normalized.waitingOnYou[0]?.itemType === 'finding') {
      assert.equal(normalized.waitingOnYou[0].threadChatId, 'chat-chanel');
    }

    const aw = ambientWatchApi(client);
    const awStatus = await aw.getStatus();
    assert.equal(awStatus.enabled, true);
    assert.equal(awStatus.personalContextEnabled, true);
    await aw.updateSettings({ enabled: false });
    const runRes = await aw.runNow();
    assert.equal(runRes.started, true);

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.replace('https://digby.example.test', '')}`),
      [
        'POST /api/digby/task-board/findings/f-chanel/open-chat',
        'GET /api/digby/task-board/findings/f-chanel',
        'GET /api/digby/ambient-watch/status',
        'PUT /api/digby/ambient-watch/settings',
        'POST /api/digby/ambient-watch/run',
      ]
    );
  });

  it('extractFindingContextFromMessages validates finding_context rows and hides internal account-watch sentinel', () => {
    assert.equal(isAccountWatchSentinel('__digby_account_ambient_watch__'), true);
    assert.equal(isAccountWatchSentinel('Regular agent description'), false);

    const ctx = extractFindingContextFromMessages([
      { metadata: { kind: 'normal' } },
      {
        metadata: {
          kind: 'finding_context',
          findingContext: {
            findingId: 'f-chanel',
            kind: 'deadline',
            source: 'gmail',
            status: 'open',
            title: 'Chanel Souplissimo',
            dueAt: null,
            link: 'https://mail.google.com/mail/u/0/#drafts',
            isDraft: true,
            draftSubject: 'Re: Chanel Souplissimo',
            hydrated: true,
          },
        },
      },
    ]);
    assert.equal(ctx?.findingId, 'f-chanel');
    assert.equal(ctx?.kind, 'deadline');
    assert.equal(ctx?.link, 'https://mail.google.com/mail/u/0/#drafts');
    assert.equal(ctx?.isDraft, true);

    // Unsafe javascript: links are stripped by isSafeActionHttpsUrl
    const unsafe = extractFindingContextFromMessages([
      {
        metadata: {
          kind: 'finding_context',
          findingContext: { findingId: 'f-2', kind: 'open_loop', source: 'gmail', status: 'open', title: 'Test', link: 'javascript:alert(1)' },
        },
      },
    ]);
    assert.equal(unsafe?.link, null);
  });

  it('wires FindingContextBar in FrontierWorkspace and AmbientWatchCard in Settings', () => {
    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes('FindingContextBar'));
    assert.ok(ws.includes('handleOpenFindingChat'));
    assert.ok(ws.includes('useOnTaskBoardChanged'));

    const settings = readMobile('app/settings.tsx');
    assert.ok(settings.includes('AmbientWatchCard'));
  });

  it('wires Hide and Unpin controls for Task board and Live panels on Home + Settings restore switches', () => {
    const feed = readMobile('components/FrontierHomeFeed.tsx');
    assert.ok(feed.includes('onUnpinHomePanel'));
    assert.ok(feed.includes('onHideTaskBoard'));
    assert.ok(feed.includes('onHideLivePanels'));
    assert.ok(feed.includes('PinOff'));
    assert.ok(feed.includes('EyeOff'));

    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes('handleUnpinHomePanel'));
    assert.ok(ws.includes('handleHideHomeTaskBoard'));
    assert.ok(ws.includes('handleHideHomeLivePanels'));

    const settings = readMobile('app/settings.tsx');
    assert.ok(settings.includes('homeTaskBoardVisible'));
    assert.ok(settings.includes('homeLivePanelsVisible'));
  });

  it('re-syncs mobile FindingContextBar and Waiting-on-You feed on turn completion, foreground, and Home return (Wave B72)', () => {
    const bar = readMobile('components/FindingContextBar.tsx');
    assert.ok(bar.includes('refreshKey?: string | number'));
    assert.ok(bar.includes('useOnForeground'));
    assert.ok(bar.includes('if (res.status !== prevStatus)'));
    assert.ok(bar.includes('emitTaskBoardChanged(targetId, res.status)'));
    assert.ok(bar.includes('if (lastFindingIdRef.current !== meta.findingId)'));

    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes('findingRefreshTick'));
    assert.ok(ws.includes('refreshKey={`${findingRefreshTick}:${assistantCount}`}'));
    assert.ok(ws.includes('emitTaskBoardChanged();'));
    assert.ok(ws.includes("if (findingId && (!status || status !== 'open'))"));
    assert.ok(ws.includes('if (!folderId) void loadTaskBoard();'));

    const agent = readMobile('app/agent/[id].tsx');
    assert.ok(agent.includes('useOnTaskBoardChanged'));
    assert.ok(agent.includes("if (findingId && (!status || status !== 'open'))"));
  });
});
