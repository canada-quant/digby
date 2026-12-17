/**
 * Phase 4B / G17 — Real-Time Push Event Triggers unit tests.
 *
 * Covers:
 *  - Channel lifecycle (register / renew / list / stop) for Gmail (`users.watch`),
 *    Google Calendar (`events.watch`), and Microsoft Graph (`/subscriptions`)
 *  - Context-store namespace layout `['event-watch', provider, channelId]`
 *  - Google Calendar header validation (`X-Goog-Channel-ID`, `X-Goog-Resource-ID`,
 *    `X-Goog-Resource-State`, `X-Goog-Channel-Token`), sync ACK, fail-closed 401
 *  - Gmail Pub/Sub verification (Bearer / header / query token, base64 payload,
 *    emailAddress ownership match, monotonic historyId + messageId dedupe, fail-closed 401)
 *  - Microsoft Graph `validationToken` handshake (`200 text/plain`) + timing-safe
 *    `clientState` verification on notification batches (fail-closed 401)
 *  - Per-channel burst debounce deduplication (at most 1 wake per debounce window)
 *  - Real HTTP transport checks over `eventWatchWebhookRoutes`
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/auth', () => ({
  __esModule: true,
  rejectChild: (req: any, res: any, next: any) => (req.user?.isChild ? res.status(403).json({ code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next()),
}));

import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import {
  createMemoryEventWatchStore,
  EVENT_WATCH_RENEW_INTERVAL_SEC,
  EVENT_WATCH_RENEW_JOB_ID,
  handleGooglePushWebhook,
  handleMicrosoftPushWebhook,
  listEventWatches,
  registerEventWatch,
  renewExpiringEventWatches,
  runEventWatchRenewalOnce,
  stopEventWatch,
  __resetEventWatchRuntimeForTests,
  type EventWatchAtomicGate,
  type EventWatchDeps,
  type EventWatchFetch,
  type EventWatchWakeInput,
} from './event-watch.service';
import { eventWatchWebhookRoutes } from './event-watch.routes';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '99999999-9999-4999-8999-999999999999';
const CHAT_ID = '22222222-2222-4222-8222-222222222222';

function jsonRes(body: unknown, status = 200) {
  const raw = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => raw };
}

function makeTestHarness(initialNowMs = Date.parse('2026-12-02T23:00:00.000Z')) {
  let clock = initialNowMs;
  const store = createMemoryEventWatchStore();
  const wakes: EventWatchWakeInput[] = [];
  const calls: Array<{ url: string; method?: string; body?: any }> = [];

  const fetchFn: EventWatchFetch = async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method, body: parsedBody });

    if (url.includes('gmail.googleapis.com/gmail/v1/users/me/watch')) {
      return jsonRes({ historyId: '1000', expiration: String(clock + 6 * 24 * 3600 * 1000) });
    }
    if (url.includes('gmail.googleapis.com/gmail/v1/users/me/stop')) {
      return jsonRes({}, 204);
    }
    if (url.includes('googleapis.com/calendar/v3/calendars/') && url.endsWith('/events/watch')) {
      return jsonRes({
        id: parsedBody?.id,
        resourceId: 'gcal-res-opaque-777',
        expiration: String(clock + 6 * 24 * 3600 * 1000),
      });
    }
    if (url.includes('googleapis.com/calendar/v3/channels/stop')) {
      return jsonRes({}, 204);
    }
    if (url === 'https://graph.microsoft.com/v1.0/subscriptions' && init?.method === 'POST') {
      return jsonRes({
        id: 'ms-sub-uuid-888',
        expirationDateTime: new Date(clock + 4200 * 60_000).toISOString(),
      }, 201);
    }
    if (url.startsWith('https://graph.microsoft.com/v1.0/subscriptions/') && init?.method === 'PATCH') {
      return jsonRes({
        id: 'ms-sub-uuid-888',
        expirationDateTime: parsedBody?.expirationDateTime,
      });
    }
    if (url.startsWith('https://graph.microsoft.com/v1.0/subscriptions/') && init?.method === 'DELETE') {
      return jsonRes({}, 204);
    }
    return jsonRes({ error: 'unexpected_url' }, 404);
  };

  const deps: EventWatchDeps = {
    store,
    fetchFn,
    nowMs: () => clock,
    env: { FRONTEND_URL: 'https://digby.ai' },
    getGoogleToken: async () => 'goog-access-tok',
    getMicrosoftToken: async () => 'ms-access-tok',
    verifyChatOwner: async (uid, cid) => uid === USER_ID && cid === CHAT_ID,
    enqueueWake: async (input) => {
      wakes.push(input);
      return { ok: true, hookEventId: `he-${wakes.length}` };
    },
  };

  return {
    store,
    wakes,
    calls,
    deps,
    advanceMs(ms: number) { clock += ms; },
    now() { return clock; },
  };
}

describe('Event Watch registration, persistence, renewal & stop', () => {
  it('registers Gmail, Google Calendar, and Microsoft Graph watches under [event-watch, provider, channelId] and never exposes secretHash', async () => {
    const h = makeTestHarness();

    const gm = await registerEventWatch({
      provider: 'gmail',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      topicName: 'projects/digby-prod/topics/gmail-events',
      accountEmail: 'Alice@Example.com',
    }, h.deps);

    const cal = await registerEventWatch({
      provider: 'google_calendar',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      calendarId: 'primary',
    }, h.deps);

    const ms = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
    }, h.deps);

    expect(gm.verificationToken.length).toBeGreaterThanOrEqual(24);
    expect(cal.watch.externalId).toBe('gcal-res-opaque-777');
    expect(ms.watch.channelId).toBe('ms-sub-uuid-888');
    expect(ms.watch.resource).toBe("me/mailFolders('Inbox')/messages");

    // Verify exact context-store namespace layout: ['event-watch', provider, channelId]
    expect(h.store._namespaces().sort()).toEqual([
      `event-watch:gmail:${gm.watch.channelId}`,
      `event-watch:google_calendar:${cal.watch.channelId}`,
      `event-watch:microsoft_graph:${ms.watch.channelId}`,
    ].sort());

    // Verify views NEVER expose secretHash or raw token
    const list = await listEventWatches(USER_ID, h.deps);
    expect(list).toHaveLength(3);
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain('secretHash');
    expect(serialized).not.toContain(gm.verificationToken);
    expect(serialized).not.toContain(cal.verificationToken);
    expect(serialized).not.toContain(ms.verificationToken);

    // Non-owner cannot stop another user's watch
    expect(await stopEventWatch(OTHER_USER, 'microsoft_graph', ms.watch.channelId, h.deps)).toBe(false);
    // Owner can stop cleanly
    expect(await stopEventWatch(USER_ID, 'microsoft_graph', ms.watch.channelId, h.deps)).toBe(true);
    expect(await listEventWatches(USER_ID, h.deps)).toHaveLength(2);
  });

  it('refuses registration when caller does not own targetChatId', async () => {
    const h = makeTestHarness();
    await expect(
      registerEventWatch({
        provider: 'google_calendar',
        userId: OTHER_USER,
        targetChatId: CHAT_ID,
      }, h.deps),
    ).rejects.toThrow(/targetChatId must belong/);
  });

  it('renews expiring watches across Gmail, Calendar (channel rotation), and Graph (PATCH)', async () => {
    const h = makeTestHarness();
    await registerEventWatch({
      provider: 'gmail',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      topicName: 'projects/digby-prod/topics/gmail-events',
    }, h.deps);
    await registerEventWatch({
      provider: 'google_calendar',
      userId: USER_ID,
      targetChatId: CHAT_ID,
    }, h.deps);
    await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'calendar',
    }, h.deps);

    // Fresh channels should not renew immediately
    const early = await renewExpiringEventWatches(h.deps);
    expect(early).toEqual({ checked: 3, renewed: 0, failed: 0 });

    // Advance 5.5 days → all 3 are expiring / expired and renew
    h.advanceMs(5.5 * 24 * 3600 * 1000);
    const renewed = await renewExpiringEventWatches(h.deps);
    expect(renewed).toEqual({ checked: 3, renewed: 3, failed: 0 });
  });

  it('stores friendly trigger name across providers without interfering with Google account label routing', async () => {
    const h = makeTestHarness();
    const seenLabels: Array<string | undefined> = [];
    const deps: EventWatchDeps = {
      ...h.deps,
      getGoogleToken: async (_uid, label) => {
        seenLabels.push(label);
        return 'goog-access-tok';
      },
    };
    const cal = await registerEventWatch({
      provider: 'google_calendar',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      name: 'Executive Calendar Alerts',
    }, deps);
    const ms = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      name: 'Outlook VIP Inbox',
      resource: 'mail',
    }, deps);

    expect(seenLabels).toEqual([undefined]);
    expect(cal.watch.name).toBe('Executive Calendar Alerts');
    expect(ms.watch.name).toBe('Outlook VIP Inbox');
  });

  it('renewExpiringEventWatches isolates per-watch errors, bounds concurrency, and runEventWatchRenewalOnce never throws', async () => {
    const h = makeTestHarness();
    await registerEventWatch({
      provider: 'gmail',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      topicName: 'projects/digby-prod/topics/gmail-events',
    }, h.deps);
    await registerEventWatch({
      provider: 'google_calendar',
      userId: USER_ID,
      targetChatId: CHAT_ID,
    }, h.deps);
    await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
    }, h.deps);

    h.advanceMs(5.5 * 24 * 3600 * 1000);

    let inFlight = 0;
    let maxInFlight = 0;
    const flakyDeps: EventWatchDeps = {
      ...h.deps,
      fetchFn: async (url, init) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 15));
          if (url.includes('gmail.googleapis.com')) {
            throw new Error('simulated network reset');
          }
          return h.deps.fetchFn!(url, init);
        } finally {
          inFlight--;
        }
      },
    };

    const summary = await renewExpiringEventWatches({ ...flakyDeps, concurrency: 2 });
    expect(summary).toEqual({ checked: 3, renewed: 2, failed: 1 });
    expect(maxInFlight).toBeLessThanOrEqual(2);

    // Durable cron wrapper recovers the previously failed Gmail watch on the next tick,
    // then becomes a quiet no-op once all channels are fresh, and never throws on store errors.
    expect(EVENT_WATCH_RENEW_JOB_ID).toBe('event-watch-renew');
    expect(EVENT_WATCH_RENEW_INTERVAL_SEC).toBe(900);
    const recoverLine = await runEventWatchRenewalOnce(h.deps);
    expect(recoverLine).toMatch(/^checked 3, renewed 1, failed 0, \d+ ms$/);
    const okLine = await runEventWatchRenewalOnce(h.deps);
    expect(okLine).toMatch(/^checked 3, renewed 0, failed 0, \d+ ms$/);

    const errLine = await runEventWatchRenewalOnce({
      ...h.deps,
      store: {
        ...h.store,
        listIndex: async () => { throw new Error('db momentarily unreachable'); },
      },
    });
    expect(errLine).toContain('failed: db momentarily unreachable');
  });
});

describe('Google Calendar push notification verification & debounce', () => {
  it('validates headers + secret, ACKs sync without waking, rejects invalid token/resourceId with 401, and debounces bursts', async () => {
    const h = makeTestHarness();
    const { watch, verificationToken } = await registerEventWatch({
      provider: 'google_calendar',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      debounceMs: 30_000,
    }, h.deps);

    // 1. Sync ping → 200 ACK, no wake
    const sync = await handleGooglePushWebhook({
      headers: {
        'x-goog-channel-id': watch.channelId,
        'x-goog-resource-id': watch.externalId!,
        'x-goog-resource-state': 'sync',
        'x-goog-channel-token': verificationToken,
      },
    }, h.deps);
    expect(sync.status).toBe(200);
    expect(sync.woken).toBe(false);
    expect(h.wakes).toHaveLength(0);

    // 2. Invalid token → 401 fail-closed
    const badTok = await handleGooglePushWebhook({
      headers: {
        'x-goog-channel-id': watch.channelId,
        'x-goog-resource-id': watch.externalId!,
        'x-goog-resource-state': 'exists',
        'x-goog-channel-token': 'wrong-token-value',
      },
    }, h.deps);
    expect(badTok.status).toBe(401);
    expect(h.wakes).toHaveLength(0);

    // 3. Missing token / wrong resourceId / unknown channel → 401 fail-closed
    for (const badHeaders of [
      { 'x-goog-channel-id': watch.channelId, 'x-goog-resource-id': watch.externalId!, 'x-goog-resource-state': 'exists' },
      { 'x-goog-channel-id': watch.channelId, 'x-goog-resource-id': 'wrong-res', 'x-goog-resource-state': 'exists', 'x-goog-channel-token': verificationToken },
      { 'x-goog-channel-id': 'unknown-chan', 'x-goog-resource-id': watch.externalId!, 'x-goog-resource-state': 'exists', 'x-goog-channel-token': verificationToken },
    ]) {
      const r = await handleGooglePushWebhook({ headers: badHeaders }, h.deps);
      expect(r.status).toBe(401);
    }
    expect(h.wakes).toHaveLength(0);

    // 4. Burst of 5 valid notifications within 10s → triggers AT MOST 1 wake!
    for (let i = 1; i <= 5; i++) {
      h.advanceMs(2_000);
      const res = await handleGooglePushWebhook({
        headers: {
          'x-goog-channel-id': watch.channelId,
          'x-goog-resource-id': watch.externalId!,
          'x-goog-resource-state': 'exists',
          'x-goog-channel-token': verificationToken,
          'x-goog-message-number': String(100 + i),
        },
      }, h.deps);
      expect(res.status).toBe(202);
      if (i === 1) expect(res.woken).toBe(true);
      else expect(res).toMatchObject({ woken: false, debounced: true });
    }
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0].targetChatId).toBe(CHAT_ID);
    expect(h.wakes[0].prompt).toContain('[CALENDAR PUSH]');

    // 5. Duplicate message-number after debounce window → still deduped (0 extra wakes)
    h.advanceMs(35_000);
    const dup = await handleGooglePushWebhook({
      headers: {
        'x-goog-channel-id': watch.channelId,
        'x-goog-resource-id': watch.externalId!,
        'x-goog-resource-state': 'exists',
        'x-goog-channel-token': verificationToken,
        'x-goog-message-number': '101',
      },
    }, h.deps);
    expect(dup.status).toBe(202);
    expect(dup).toMatchObject({ woken: false, deduped: true });
    expect(h.wakes).toHaveLength(1);

    // 6. Fresh message-number after debounce window → wakes again (mentions coalesced burst count)
    const afterWindow = await handleGooglePushWebhook({
      headers: {
        'x-goog-channel-id': watch.channelId,
        'x-goog-resource-id': watch.externalId!,
        'x-goog-resource-state': 'exists',
        'x-goog-channel-token': verificationToken,
        'x-goog-message-number': '200',
      },
    }, h.deps);
    expect(afterWindow.status).toBe(202);
    expect(afterWindow.woken).toBe(true);
    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[1].prompt).toContain('4 additional burst notification(s) coalesced');
  });
});

describe('Gmail Pub/Sub push verification, monotonic dedupe & debounce', () => {
  function encodeGmailData(emailAddress: string, historyId: string): string {
    return Buffer.from(JSON.stringify({ emailAddress, historyId }), 'utf8').toString('base64');
  }

  it('verifies Bearer/query token fail-closed, checks email ownership, dedupes older historyId, and debounces bursts', async () => {
    const h = makeTestHarness();
    const { watch, verificationToken } = await registerEventWatch({
      provider: 'gmail',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      topicName: 'projects/digby-prod/topics/gmail-events',
      accountEmail: 'alice@example.com',
      debounceMs: 30_000,
    }, h.deps);

    // 1. Missing token → 401
    const noTok = await handleGooglePushWebhook({
      headers: {},
      body: { message: { data: encodeGmailData('alice@example.com', '1005'), messageId: 'm1' } },
    }, h.deps);
    expect(noTok.status).toBe(401);

    // 2. Wrong token → 401
    const badTok = await handleGooglePushWebhook({
      headers: { authorization: 'Bearer not-valid' },
      query: { channelId: watch.channelId },
      body: { message: { data: encodeGmailData('alice@example.com', '1005'), messageId: 'm1' } },
    }, h.deps);
    expect(badTok.status).toBe(401);

    // 3. Mismatched emailAddress → 401
    const wrongEmail = await handleGooglePushWebhook({
      headers: { authorization: `Bearer ${verificationToken}` },
      query: { channelId: watch.channelId },
      body: { message: { data: encodeGmailData('attacker@example.com', '1005'), messageId: 'm1' } },
    }, h.deps);
    expect(wrongEmail.status).toBe(401);
    expect(h.wakes).toHaveLength(0);

    // 4. Stale historyId (<= initial 1000) → 202 deduped, no wake
    const stale = await handleGooglePushWebhook({
      headers: { authorization: `Bearer ${verificationToken}` },
      body: { message: { data: encodeGmailData('alice@example.com', '1000'), messageId: 'm0' } },
    }, h.deps);
    expect(stale).toMatchObject({ status: 202, deduped: true, woken: false });

    // 5. Valid notification (historyId 1010) → 202 + wake
    const first = await handleGooglePushWebhook({
      headers: { authorization: `Bearer ${verificationToken}` },
      body: { message: { data: encodeGmailData('alice@example.com', '1010'), messageId: 'm1' } },
    }, h.deps);
    expect(first).toMatchObject({ status: 202, woken: true, provider: 'gmail' });
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0].prompt).toContain('[GMAIL PUSH]');

    // 6. Burst of 4 newer historyIds within debounce window → debounced (0 additional wakes!)
    for (let i = 1; i <= 4; i++) {
      h.advanceMs(3_000);
      const burst = await handleGooglePushWebhook({
        headers: {},
        query: { token: verificationToken, channelId: watch.channelId },
        body: { message: { data: encodeGmailData('alice@example.com', String(1010 + i)), messageId: `m-burst-${i}` } },
      }, h.deps);
      expect(burst).toMatchObject({ status: 202, woken: false, debounced: true });
    }
    expect(h.wakes).toHaveLength(1);

    // 7. Re-sending an already-seen historyId after window expires → deduped (cursor advanced to 1014!)
    h.advanceMs(35_000);
    const replayOld = await handleGooglePushWebhook({
      headers: { authorization: `Bearer ${verificationToken}` },
      body: { message: { data: encodeGmailData('alice@example.com', '1014'), messageId: 'm-new-id' } },
    }, h.deps);
    expect(replayOld).toMatchObject({ status: 202, deduped: true, woken: false });
    expect(h.wakes).toHaveLength(1);
  });
});

describe('Microsoft Graph validationToken handshake, timing-safe clientState & burst debounce', () => {
  it('answers validationToken handshake as 200 text/plain without waking', async () => {
    const h = makeTestHarness();
    const res = await handleMicrosoftPushWebhook({
      query: { validationToken: 'Validation: Testing client application reachability for subscription Request-Id: abc-123' },
      body: {},
    }, h.deps);
    expect(res.status).toBe(200);
    expect(res.contentType).toBe('text/plain; charset=utf-8');
    expect(res.body).toBe('Validation: Testing client application reachability for subscription Request-Id: abc-123');
    expect(res.woken).toBe(false);
    expect(h.wakes).toHaveLength(0);
  });

  it('enforces fail-closed timing-safe clientState verification (401 on any invalid item) and coalesces burst notifications', async () => {
    const h = makeTestHarness();
    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, h.deps);

    // 1. Invalid clientState → 401 fail-closed
    const bad = await handleMicrosoftPushWebhook({
      body: {
        value: [{
          subscriptionId: watch.channelId,
          changeType: 'created',
          clientState: 'forged-secret',
          resource: 'Users/u1/Messages/msg-1',
          resourceData: { id: 'msg-1' },
        }],
      },
    }, h.deps);
    expect(bad.status).toBe(401);
    expect(h.wakes).toHaveLength(0);

    // 2. Mixed batch (1 valid + 1 invalid clientState) → 401 fail-closed, ZERO wakes fired!
    const mixed = await handleMicrosoftPushWebhook({
      body: {
        value: [
          { subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'msg-1' } },
          { subscriptionId: watch.channelId, changeType: 'created', clientState: 'wrong-secret', resourceData: { id: 'msg-2' } },
        ],
      },
    }, h.deps);
    expect(mixed.status).toBe(401);
    expect(h.wakes).toHaveLength(0);

    // 3. Valid multi-item burst batch → 202 + EXACTLY 1 wake!
    const batch = await handleMicrosoftPushWebhook({
      body: {
        value: [
          { subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'msg-10' } },
          { subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'msg-11' } },
          { subscriptionId: watch.channelId, changeType: 'updated', clientState: verificationToken, resourceData: { id: 'msg-12' } },
        ],
      },
    }, h.deps);
    expect(batch).toMatchObject({ status: 202, woken: true });
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0].prompt).toContain('[MICROSOFT GRAPH PUSH]');
    expect(h.wakes[0].prompt).toContain('3 Microsoft Graph');

    // 4. Follow-up burst inside debounce window → 202 debounced, still only 1 wake!
    h.advanceMs(5_000);
    const followUp = await handleMicrosoftPushWebhook({
      body: {
        value: [
          { subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'msg-13' } },
        ],
      },
    }, h.deps);
    expect(followUp).toMatchObject({ status: 202, woken: false, debounced: true });
    expect(h.wakes).toHaveLength(1);
  });
});

describe('HTTP transport over eventWatchWebhookRoutes', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/crossmodel', eventWatchWebhookRoutes);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('returns 200 text/plain for Microsoft Graph validationToken handshake over real HTTP', async () => {
    const res = await fetch(`${base}/webhooks/microsoft/push?validationToken=graph-handshake-token-xyz`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain\b/i);
    expect(await res.text()).toBe('graph-handshake-token-xyz');
  });

  it('returns 401 fail-closed for unauthenticated POSTs to google/push and microsoft/push', async () => {
    const g = await fetch(`${base}/webhooks/google/push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(g.status).toBe(401);

    const m = await fetch(`${base}/webhooks/microsoft/push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: [] }),
    });
    expect(m.status).toBe(401);
  });
});

describe('Event-watch concurrency, Graph repeated updates, and trailing-edge debounce', () => {
  afterEach(() => {
    __resetEventWatchRuntimeForTests();
  });

  it('serializes concurrent identical/burst deliveries so at most one wake fires', async () => {
    const h = makeTestHarness();
    // Wrap store with an async delay to force an interleaving race without locking.
    const slowStore = {
      async get(p: any, id: string) {
        await new Promise((r) => setTimeout(r, 15));
        return h.store.get(p, id);
      },
      async put(w: any) {
        await new Promise((r) => setTimeout(r, 15));
        return h.store.put(w);
      },
      delete: h.store.delete.bind(h.store),
      listIndex: h.store.listIndex.bind(h.store),
    };
    const deps: EventWatchDeps = { ...h.deps, store: slowStore };
    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    const payload = {
      body: {
        value: [{
          id: 'notif-race-1',
          subscriptionId: watch.channelId,
          changeType: 'created',
          clientState: verificationToken,
          resourceData: { id: 'msg-race', '@odata.etag': 'W/"v1"' },
        }],
      },
    };

    const [r1, r2] = await Promise.all([
      handleMicrosoftPushWebhook(payload, deps),
      handleMicrosoftPushWebhook(payload, deps),
    ]);
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    expect(h.wakes).toHaveLength(1);
    expect([r1.woken, r2.woken].filter(Boolean)).toHaveLength(1);
  });

  it('does not drop repeated real updates to the same Microsoft Graph resource when notification id or etag changes', async () => {
    const h = makeTestHarness();
    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'calendar',
      debounceMs: 10_000,
    }, h.deps);

    const first = await handleMicrosoftPushWebhook({
      body: {
        value: [{
          id: 'notif-1',
          subscriptionId: watch.channelId,
          changeType: 'updated',
          clientState: verificationToken,
          resourceData: { id: 'evt-42', '@odata.etag': 'W/"etag-1"' },
        }],
      },
    }, h.deps);
    expect(first).toMatchObject({ status: 202, woken: true });

    h.advanceMs(15_000);
    const second = await handleMicrosoftPushWebhook({
      body: {
        value: [{
          id: 'notif-2',
          subscriptionId: watch.channelId,
          changeType: 'updated',
          clientState: verificationToken,
          resourceData: { id: 'evt-42', '@odata.etag': 'W/"etag-2"' },
        }],
      },
    }, h.deps);
    expect(second).toMatchObject({ status: 202, woken: true, deduped: false });
    expect(h.wakes).toHaveLength(2);
  });

  it('schedules a trailing-edge wake for events suppressed inside a debounce window so late updates are never lost', async () => {
    const h = makeTestHarness();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    const deps: EventWatchDeps = {
      ...h.deps,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    };
    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    const first = await handleMicrosoftPushWebhook({
      body: {
        value: [{
          id: 'n-1',
          subscriptionId: watch.channelId,
          changeType: 'created',
          clientState: verificationToken,
          resourceData: { id: 'msg-1' },
        }],
      },
    }, deps);
    expect(first).toMatchObject({ status: 202, woken: true });
    expect(h.wakes).toHaveLength(1);

    h.advanceMs(12_000);
    const suppressed = await handleMicrosoftPushWebhook({
      body: {
        value: [{
          id: 'n-2',
          subscriptionId: watch.channelId,
          changeType: 'created',
          clientState: verificationToken,
          resourceData: { id: 'msg-2' },
        }],
      },
    }, deps);
    expect(suppressed).toMatchObject({ status: 202, woken: false, debounced: true });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].delayMs).toBe(18_000);

    // Advance past the debounce window and fire the trailing-edge callback.
    h.advanceMs(18_000);
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 20));

    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[1].prompt).toContain('debounced event(s) coalesced');
    expect(h.wakes[1].meta).toMatchObject({ trailingDebounce: true, suppressedCount: 1 });
  });

  it('releases atomicGate dedupe and debounce claims when enqueueWake fails so provider retries succeed', async () => {
    const h = makeTestHarness();
    const seenKeys = new Set<string>();
    const debounceLocks = new Set<string>();
    const atomicGate: EventWatchAtomicGate = {
      async claimEventKey(ck, k) {
        const key = `${ck}:${k}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      },
      async hasEventKey(ck, k) { return seenKeys.has(`${ck}:${k}`); },
      async releaseEventKey(ck, k) { seenKeys.delete(`${ck}:${k}`); },
      async claimDebounce(ck) {
        if (debounceLocks.has(ck)) return false;
        debounceLocks.add(ck);
        return true;
      },
      async releaseDebounce(ck) { debounceLocks.delete(ck); },
    };

    let failOnce = true;
    const deps: EventWatchDeps = {
      ...h.deps,
      atomicGate,
      enqueueWake: async (input) => {
        if (failOnce) {
          failOnce = false;
          return { ok: false, error: 'transient_queue_err' };
        }
        h.wakes.push(input);
        return { ok: true, hookEventId: `he-${h.wakes.length}` };
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    const payload = {
      body: {
        value: [{
          id: 'retry-notif-1',
          subscriptionId: watch.channelId,
          changeType: 'created',
          clientState: verificationToken,
          resourceData: { id: 'msg-retry' },
        }],
      },
    };

    // First delivery fails enqueueWake → claims MUST be released
    const r1 = await handleMicrosoftPushWebhook(payload, deps);
    expect(r1).toMatchObject({ status: 202, woken: false, deduped: false, debounced: false });
    expect(seenKeys.size).toBe(0);
    expect(debounceLocks.size).toBe(0);

    // Provider retry of the exact same notification succeeds instead of being dropped as deduped!
    const r2 = await handleMicrosoftPushWebhook(payload, deps);
    expect(r2).toMatchObject({ status: 202, woken: true, deduped: false });
    expect(h.wakes).toHaveLength(1);
  });

  it('re-arms trailing-edge debounce wake when atomicGate claimDebounce denies or enqueueWake fails, and recovers across restarts via renewal sweep', async () => {
    const h = makeTestHarness();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    const seenKeys = new Set<string>();
    let denyClaimCount = 1;
    let failTrailingEnqueueCount = 1;
    let debounceHeld = false;

    const atomicGate: EventWatchAtomicGate = {
      async claimEventKey(ck, k) {
        const key = `${ck}:${k}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      },
      async hasEventKey(ck, k) { return seenKeys.has(`${ck}:${k}`); },
      async releaseEventKey(ck, k) { seenKeys.delete(`${ck}:${k}`); },
      async claimDebounce() {
        if (denyClaimCount > 0) {
          denyClaimCount -= 1;
          return false;
        }
        if (debounceHeld) return false;
        debounceHeld = true;
        return true;
      },
      async releaseDebounce() { debounceHeld = false; },
    };

    const deps: EventWatchDeps = {
      ...h.deps,
      atomicGate,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      enqueueWake: async (input) => {
        if (input.meta?.trailingDebounce && failTrailingEnqueueCount > 0) {
          failTrailingEnqueueCount -= 1;
          return { ok: false, error: 'transient_trailing_err' };
        }
        h.wakes.push(input);
        return { ok: true, hookEventId: `he-${h.wakes.length}` };
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    // Event 1: claimDebounce denies once → debounced, persists pendingTrailingSummary & schedules trailing wake #1
    const r1 = await handleMicrosoftPushWebhook({
      body: {
        value: [{
          id: 'tr-1',
          subscriptionId: watch.channelId,
          changeType: 'created',
          clientState: verificationToken,
          resourceData: { id: 'msg-t1' },
        }],
      },
    }, deps);
    expect(r1).toMatchObject({ status: 202, woken: false, debounced: true });
    expect(scheduled).toHaveLength(1);

    // Trailing wake #1 fires while claimDebounce is denied → must re-arm (#2) instead of dropping
    denyClaimCount = 1;
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.wakes).toHaveLength(0);
    expect(scheduled).toHaveLength(2);

    // Trailing wake #2 fires, claims debounce, hits enqueueWake failure → must release claim and re-arm (#3)
    scheduled[1].fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.wakes).toHaveLength(0);
    expect(debounceHeld).toBe(false);
    expect(scheduled).toHaveLength(3);

    // Simulate process restart clearing in-memory timers, then durable renewal sweep recovers the persisted trailing wake
    __resetEventWatchRuntimeForTests();
    h.advanceMs(35_000);
    await renewExpiringEventWatches(deps);
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0].prompt).toContain('debounced event(s) coalesced');
  });

  it('releases atomicGate dedupe/debounce claims when store.put rejects inside the debounce branch so provider retry succeeds', async () => {
    const h = makeTestHarness();
    const seenKeys = new Set<string>();
    const debounceLocks = new Set<string>();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    let failNextPut = false;

    const flakyStore = {
      get: h.store.get.bind(h.store),
      async put(w: any) {
        if (failNextPut) {
          failNextPut = false;
          throw new Error('transient_store_write_failure');
        }
        return h.store.put(w);
      },
      delete: h.store.delete.bind(h.store),
      listIndex: h.store.listIndex.bind(h.store),
    };

    const atomicGate: EventWatchAtomicGate = {
      async claimEventKey(ck, k) {
        const key = `${ck}:${k}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      },
      async hasEventKey(ck, k) { return seenKeys.has(`${ck}:${k}`); },
      async releaseEventKey(ck, k) { seenKeys.delete(`${ck}:${k}`); },
      async claimDebounce(ck) {
        if (debounceLocks.has(ck)) return false;
        debounceLocks.add(ck);
        return true;
      },
      async releaseDebounce(ck) { debounceLocks.delete(ck); },
    };

    const deps: EventWatchDeps = {
      ...h.deps,
      store: flakyStore,
      atomicGate,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    // Event 1 wakes immediately and opens the debounce window.
    const first = await handleMicrosoftPushWebhook({
      body: {
        value: [{
          id: 'put-fail-1',
          subscriptionId: watch.channelId,
          changeType: 'created',
          clientState: verificationToken,
          resourceData: { id: 'msg-pf-1' },
        }],
      },
    }, deps);
    expect(first).toMatchObject({ status: 202, woken: true });
    expect(seenKeys.size).toBe(1);

    // Event 2 hits debounce window while store.put transiently rejects → must release Event 2's atomic claim!
    h.advanceMs(5_000);
    failNextPut = true;
    const debouncedPayload = {
      body: {
        value: [{
          id: 'put-fail-2',
          subscriptionId: watch.channelId,
          changeType: 'created',
          clientState: verificationToken,
          resourceData: { id: 'msg-pf-2' },
        }],
      },
    };
    await expect(handleMicrosoftPushWebhook(debouncedPayload, deps)).rejects.toThrow(/transient_store_write_failure/);
    expect(seenKeys.size).toBe(1); // Event 2 claim released; only Event 1 remains
    expect(scheduled).toHaveLength(0);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(0);

    // Provider retries Event 2 → succeeds (debounced, NOT deduped) and arms the trailing wake!
    const retry = await handleMicrosoftPushWebhook(debouncedPayload, deps);
    expect(retry).toMatchObject({ status: 202, woken: false, deduped: false, debounced: true });
    expect(scheduled).toHaveLength(1);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(1);

    // Trailing wake fires after debounce window and clears pending state cleanly.
    debounceLocks.clear();
    h.advanceMs(25_000);
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[1].meta).toMatchObject({ trailingDebounce: true, suppressedCount: 1 });
  });

  it('enqueues trailing wake before clearing pending state and deduplicates restart recovery via atomicGate trailing key if post-enqueue clear fails', async () => {
    const h = makeTestHarness();
    const seenKeys = new Set<string>();
    const debounceLocks = new Set<string>();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    let failNextPut = false;

    const flakyStore = {
      get: h.store.get.bind(h.store),
      async put(w: any) {
        if (failNextPut) {
          failNextPut = false;
          throw new Error('post_enqueue_clear_failed');
        }
        return h.store.put(w);
      },
      delete: h.store.delete.bind(h.store),
      listIndex: h.store.listIndex.bind(h.store),
    };

    const atomicGate: EventWatchAtomicGate = {
      async claimEventKey(ck, k) {
        const key = `${ck}:${k}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      },
      async hasEventKey(ck, k) { return seenKeys.has(`${ck}:${k}`); },
      async releaseEventKey(ck, k) { seenKeys.delete(`${ck}:${k}`); },
      async claimDebounce(ck) {
        if (debounceLocks.has(ck)) return false;
        debounceLocks.add(ck);
        return true;
      },
      async releaseDebounce(ck) { debounceLocks.delete(ck); },
    };

    const deps: EventWatchDeps = {
      ...h.deps,
      store: flakyStore,
      atomicGate,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    // Event 1 opens debounce window; Event 2 is debounced and arms trailing wake.
    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'idemp-1', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm1' } }] },
    }, deps);
    h.advanceMs(5_000);
    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'idemp-2', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm2' } }] },
    }, deps);
    expect(scheduled).toHaveLength(1);

    // Simulate crash/write failure AFTER enqueueWake succeeds when clearing suppressedCount.
    debounceLocks.clear();
    failNextPut = true;
    h.advanceMs(25_000);
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 25));

    // Trailing wake WAS enqueued once, while persisted suppressedCount remained 1 due to failed clear.
    expect(h.wakes).toHaveLength(2);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(1);

    // Restart recovery sweep runs: atomicGate sees trailingKey already marked delivered, clears stale pending state, and enqueues ZERO duplicates!
    debounceLocks.clear();
    __resetEventWatchRuntimeForTests();
    await renewExpiringEventWatches(deps);
    expect(h.wakes).toHaveLength(2);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(0);
  });

  it('never creates a stale pre-enqueue trailing key claim on enqueueWake failure or lost release, so recovery delivers the wake', async () => {
    const h = makeTestHarness();
    const seenKeys = new Set<string>();
    const debounceLocks = new Set<string>();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    let enqueueAttempts = 0;

    // Simulate Redis release calls silently failing/swallowing errors (as defaultRedisAtomicGate does on blip).
    const atomicGate: EventWatchAtomicGate = {
      async claimEventKey(ck, k) {
        const key = `${ck}:${k}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      },
      async hasEventKey(ck, k) { return seenKeys.has(`${ck}:${k}`); },
      async releaseEventKey() { /* intentionally lost release */ },
      async claimDebounce(ck) {
        if (debounceLocks.has(ck)) return false;
        debounceLocks.add(ck);
        return true;
      },
      async releaseDebounce() { /* intentionally lost release; expires via TTL */ },
    };

    const deps: EventWatchDeps = {
      ...h.deps,
      atomicGate,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      enqueueWake: async (input) => {
        if (input.meta?.trailingDebounce) {
          enqueueAttempts += 1;
          // Attempt 1 throws (simulating pre-enqueue crash / transport abort); Attempt 2 returns ok:false.
          if (enqueueAttempts === 1) throw new Error('aborted_before_delivery');
          if (enqueueAttempts === 2) return { ok: false, error: 'transient_enqueue_error' };
        }
        h.wakes.push(input);
        return { ok: true, hookEventId: `he-${h.wakes.length}` };
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    // Event 1 opens debounce window; Event 2 debounces and arms trailing timer.
    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'stale-1', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm1' } }] },
    }, deps);
    h.advanceMs(5_000);
    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'stale-2', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm2' } }] },
    }, deps);
    expect(scheduled).toHaveLength(1);

    // Attempt 1 throws before delivering; NO trailing key may exist in seenKeys, and persisted batch MUST survive.
    debounceLocks.clear();
    h.advanceMs(25_000);
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 25));
    expect(enqueueAttempts).toBe(1);
    expect([...seenKeys].some((k) => k.includes(':trailing:'))).toBe(false);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(1);
    expect(scheduled).toHaveLength(2);

    // Debounce TTL expires; Attempt 2 returns ok:false with lost release — STILL no trailing key!
    debounceLocks.clear();
    h.advanceMs(30_000);
    scheduled[1].fn();
    await new Promise((r) => setTimeout(r, 25));
    expect(enqueueAttempts).toBe(2);
    expect([...seenKeys].some((k) => k.includes(':trailing:'))).toBe(false);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(1);

    // Simulate process restart + debounce TTL expiry: renewal sweep delivers the wake cleanly (never discarded!).
    debounceLocks.clear();
    __resetEventWatchRuntimeForTests();
    h.advanceMs(30_000);
    await renewExpiringEventWatches(deps);
    expect(enqueueAttempts).toBe(3);
    expect(h.wakes).toHaveLength(2);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(0);
  });

  it('preserves a concurrent debounced write (suppressedCount, cursor, recentEventKeys, summary) that arrives while trailing enqueueWake is awaited', async () => {
    const h = makeTestHarness();
    const seenKeys = new Set<string>();
    const debounceLocks = new Set<string>();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];

    let releaseFirstTrailingEnqueue!: () => void;
    let trailingEnqueueStarted!: () => void;
    const firstTrailingStartedP = new Promise<void>((r) => { trailingEnqueueStarted = r; });
    const firstTrailingGateP = new Promise<void>((r) => { releaseFirstTrailingEnqueue = r; });
    let trailingCalls = 0;

    const atomicGate: EventWatchAtomicGate = {
      async claimEventKey(ck, k) {
        const key = `${ck}:${k}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      },
      async hasEventKey(ck, k) { return seenKeys.has(`${ck}:${k}`); },
      async releaseEventKey(ck, k) { seenKeys.delete(`${ck}:${k}`); },
      async claimDebounce(ck) {
        if (debounceLocks.has(ck)) return false;
        debounceLocks.add(ck);
        return true;
      },
      async releaseDebounce(ck) { debounceLocks.delete(ck); },
    };

    const deps: EventWatchDeps = {
      ...h.deps,
      atomicGate,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      enqueueWake: async (input) => {
        if (input.meta?.trailingDebounce) {
          trailingCalls += 1;
          if (trailingCalls === 1) {
            trailingEnqueueStarted();
            await firstTrailingGateP;
          }
        }
        h.wakes.push(input);
        return { ok: true, hookEventId: `he-${h.wakes.length}` };
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'gmail',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      topicName: 'projects/demo/topics/gmail-push',
      accountEmail: 'alice@example.com',
      debounceMs: 30_000,
    }, deps);

    const makeGmailReq = (historyId: string, messageId: string) => ({
      headers: { authorization: `Bearer ${verificationToken}` },
      body: {
        message: {
          messageId,
          data: Buffer.from(JSON.stringify({ emailAddress: 'alice@example.com', historyId })).toString('base64'),
        },
      },
    });

    // Event 1 wakes immediately (cursor 9001); Event 2 debounces (cursor 9002, suppressedCount 1).
    await handleGooglePushWebhook(makeGmailReq('9001', 'gm-1'), deps);
    h.advanceMs(5_000);
    await handleGooglePushWebhook(makeGmailReq('9002', 'gm-2'), deps);
    expect(scheduled).toHaveLength(1);

    // Instance A begins flushing Event 2 and pauses inside enqueueWake while holding debounce.
    debounceLocks.clear();
    h.advanceMs(25_000);
    scheduled[0].fn();
    await firstTrailingStartedP;

    // While Instance A awaits enqueueWake, Instance B receives Event 3 (cursor 9003) on another process
    // (outside Instance A's process-local withChannelLock). Simulate Instance B persisting its debounced write.
    h.advanceMs(2_000);
    const rowMidFlight = (await h.store.get('gmail', watch.channelId))!;
    await h.store.put({
      ...rowMidFlight,
      cursor: '9003',
      recentEventKeys: ['gmail-msg:gm-3', 'gmail-hist:9003', ...rowMidFlight.recentEventKeys],
      suppressedCount: rowMidFlight.suppressedCount + 1,
      pendingTrailingSummary: 'New Gmail activity for alice@example.com (historyId 9003)',
      pendingTrailingMeta: { emailAddress: 'alice@example.com', historyId: '9003', messageId: 'gm-3' },
      pendingTrailingUpdatedAt: new Date(h.deps.nowMs!()).toISOString(),
      updatedAt: new Date(h.deps.nowMs!()).toISOString(),
    });

    // Release Instance A's enqueueWake — its clearing write MUST re-read and preserve Event 3!
    releaseFirstTrailingEnqueue();
    await new Promise((r) => setTimeout(r, 30));

    const afterFirstFlush = (await h.store.get('gmail', watch.channelId))!;
    expect(h.wakes).toHaveLength(2);
    expect(afterFirstFlush.suppressedCount).toBe(1);
    expect(afterFirstFlush.cursor).toBe('9003');
    expect(afterFirstFlush.recentEventKeys).toContain('gmail-hist:9003');
    expect(afterFirstFlush.pendingTrailingSummary).toContain('9003');
    expect(scheduled).toHaveLength(2); // Re-armed trailing timer for preserved Event 3

    // The re-armed trailing timer flushes Event 3 cleanly!
    debounceLocks.clear();
    h.advanceMs(30_000);
    scheduled[1].fn();
    await new Promise((r) => setTimeout(r, 30));
    expect(h.wakes).toHaveLength(3);
    expect(h.wakes[2].prompt).toContain('9003');
    expect((await h.store.get('gmail', watch.channelId))?.suppressedCount).toBe(0);
  });

  it('derives trailingKey exclusively from persisted state so workers with divergent in-memory summaries deduplicate identically even after channel updatedAt changes', async () => {
    const h = makeTestHarness();
    const seenKeys = new Set<string>();
    const debounceLocks = new Set<string>();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    let failNextPut = false;

    const flakyStore = {
      get: h.store.get.bind(h.store),
      async put(w: any) {
        if (failNextPut) {
          failNextPut = false;
          throw new Error('worker_a_clear_failed');
        }
        return h.store.put(w);
      },
      delete: h.store.delete.bind(h.store),
      listIndex: h.store.listIndex.bind(h.store),
    };

    const atomicGate: EventWatchAtomicGate = {
      async claimEventKey(ck, k) {
        const key = `${ck}:${k}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      },
      async hasEventKey(ck, k) { return seenKeys.has(`${ck}:${k}`); },
      async releaseEventKey(ck, k) { seenKeys.delete(`${ck}:${k}`); },
      async claimDebounce(ck) {
        if (debounceLocks.has(ck)) return false;
        debounceLocks.add(ck);
        return true;
      },
      async releaseDebounce(ck) { debounceLocks.delete(ck); },
    };

    const deps: EventWatchDeps = {
      ...h.deps,
      store: flakyStore,
      atomicGate,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    // Event 1 opens debounce window; Event 2 arms Worker A's in-memory timer with summary for Event 2.
    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'div-1', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm1' } }] },
    }, deps);
    h.advanceMs(5_000);
    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'div-2', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm2' } }] },
    }, deps);
    expect(scheduled).toHaveLength(1);

    // Worker B (remote instance) debounces Event 3, updating persisted pendingTrailingSummary & pendingTrailingUpdatedAt
    // while Worker A's in-memory timer still holds Event 2's stale summary.
    h.advanceMs(5_000);
    const persisted = (await h.store.get('microsoft_graph', watch.channelId))!;
    await h.store.put({
      ...persisted,
      suppressedCount: 2,
      pendingTrailingSummary: 'Worker B latest summary (Event 3)',
      pendingTrailingUpdatedAt: new Date(h.deps.nowMs!()).toISOString(),
      updatedAt: new Date(h.deps.nowMs!()).toISOString(),
    });

    // Worker A's timer fires: enqueues using persisted Worker B summary, marks trailingKey delivered, and fails clearing write.
    debounceLocks.clear();
    failNextPut = true;
    h.advanceMs(25_000);
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 25));
    expect(h.wakes).toHaveLength(2);
    expect(h.wakes[1].prompt).toContain('Worker B latest summary (Event 3)');
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(2);

    // Even if unrelated channel metadata bumps `updatedAt` (e.g. renewal), `pendingTrailingUpdatedAt` keeps trailingKey stable!
    h.advanceMs(5_000);
    const rowAfterFail = (await h.store.get('microsoft_graph', watch.channelId))!;
    await h.store.put({ ...rowAfterFail, updatedAt: new Date(h.deps.nowMs!()).toISOString() });

    // Worker B / renewal sweep runs with no matching local timer entry: computes the EXACT same key, clears state, ZERO duplicate wake!
    debounceLocks.clear();
    __resetEventWatchRuntimeForTests();
    await renewExpiringEventWatches(deps);
    expect(h.wakes).toHaveLength(2);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(0);
  });

  it('falls back to at-least-once recovery without dropping wakes when atomicGate is null and post-enqueue clear fails', async () => {
    const h = makeTestHarness();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    let failNextPut = false;

    const flakyStore = {
      get: h.store.get.bind(h.store),
      async put(w: any) {
        if (failNextPut) {
          failNextPut = false;
          throw new Error('null_gate_clear_failed');
        }
        return h.store.put(w);
      },
      delete: h.store.delete.bind(h.store),
      listIndex: h.store.listIndex.bind(h.store),
    };

    const deps: EventWatchDeps = {
      ...h.deps,
      store: flakyStore,
      atomicGate: null,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'ng-1', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm1' } }] },
    }, deps);
    h.advanceMs(5_000);
    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'ng-2', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm2' } }] },
    }, deps);

    failNextPut = true;
    h.advanceMs(25_000);
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 25));
    expect(h.wakes).toHaveLength(2);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(1);

    // With atomicGate: null, restart recovery re-delivers (at-least-once) and clears cleanly once store recovers.
    __resetEventWatchRuntimeForTests();
    await renewExpiringEventWatches(deps);
    expect(h.wakes).toHaveLength(3);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(0);
  });

  it('re-arms trailing timer on attempt budget when store.get transiently rejects inside the timer callback', async () => {
    const h = makeTestHarness();
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    let failNextGet = false;

    const flakyStore = {
      async get(p: any, id: string) {
        if (failNextGet) {
          failNextGet = false;
          throw new Error('transient_store_read_error');
        }
        return h.store.get(p, id);
      },
      put: h.store.put.bind(h.store),
      delete: h.store.delete.bind(h.store),
      listIndex: h.store.listIndex.bind(h.store),
    };

    const deps: EventWatchDeps = {
      ...h.deps,
      store: flakyStore,
      atomicGate: null,
      scheduleTrailingWake: (delayMs, fn) => {
        scheduled.push({ delayMs, fn });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    };

    const { watch, verificationToken } = await registerEventWatch({
      provider: 'microsoft_graph',
      userId: USER_ID,
      targetChatId: CHAT_ID,
      resource: 'mail',
      debounceMs: 30_000,
    }, deps);

    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'get-err-1', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm1' } }] },
    }, deps);
    h.advanceMs(5_000);
    await handleMicrosoftPushWebhook({
      body: { value: [{ id: 'get-err-2', subscriptionId: watch.channelId, changeType: 'created', clientState: verificationToken, resourceData: { id: 'm2' } }] },
    }, deps);
    expect(scheduled).toHaveLength(1);

    // Timer #1 hits store.get failure → must NOT throw unhandled rejection and MUST re-arm Timer #2.
    failNextGet = true;
    h.advanceMs(25_000);
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 25));
    expect(h.wakes).toHaveLength(1);
    expect(scheduled).toHaveLength(2);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(1);

    // Timer #2 succeeds and delivers the coalesced wake cleanly.
    h.advanceMs(5_000);
    scheduled[1].fn();
    await new Promise((r) => setTimeout(r, 25));
    expect(h.wakes).toHaveLength(2);
    expect((await h.store.get('microsoft_graph', watch.channelId))?.suppressedCount).toBe(0);
  });
});
