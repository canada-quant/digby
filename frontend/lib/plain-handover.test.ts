/**
 * Wave 9C — Unit & wiring tests for:
 *   - Bug 5.1: Turn 1 -> Turn 2 stop / promoteThenStop / runQueuedNow handover
 *   - Bug 1.2 & 1.3: Burst FIFO serialization, monotonic echo ids, coding startRun -> steer race
 *   - Bug 2.3 & 2.5: Zombie EventSource teardown & pendingQuestion reconciliation
 *   - Bug 3.2 & 3.3: Multi-device queue sync, chat.message resync, remotely-cancelled echo cleanup
 *   - Bug 5.2 & 5.3: Coding interruptWithMessage re-entrancy lock + composer clear, pendingQuestion clear
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  ACTIVE_STREAM_GRACE_MS,
  HANDOVER_POLL_DELAYS_MS,
  ZOMBIE_EVENT_SOURCE_STALE_MS,
  countPersistedUserMessages,
  createFifoChain,
  createMonotonicEchoIdGenerator,
  decideHandoverPollStep,
  isZombieEventSource,
  shouldTeardownEventSourceOnIdle,
} from './plain-handover';
import { findOrphanedAckedEchoIds, isPlainQueueEchoId } from './queued-echoes';

describe('countPersistedUserMessages', () => {
  it('counts only server-persisted user rows (excludes tmp-*, steer-*, pending-*, and assistant rows)', () => {
    const msgs = [
      { id: 'u-1', role: 'user' },
      { id: 'a-1', role: 'assistant' },
      { id: 'u-2', role: 'user' },
      { id: 'tmp-1700000000001', role: 'user' },
      { id: 'steer-1700000000002', role: 'user' },
      { id: 'pending-pq1', role: 'user' },
    ];
    expect(countPersistedUserMessages(msgs)).toBe(2);
  });
});

describe('decideHandoverPollStep (Wave 9C Bug 5.1)', () => {
  it('uses escalating delays [250, 500, 1000, 1500, 2500, 4000]', () => {
    expect([...HANDOVER_POLL_DELAYS_MS]).toEqual([250, 500, 1000, 1500, 2500, 4000]);
  });

  it('does NOT re-attach to dying Turn 1 while targetPendingId is still queued and user count has not advanced', () => {
    expect(
      decideHandoverPollStep({
        active: true,
        sawInactive: false,
        targetPendingId: 'pq-2',
        currentPendingRawIds: new Set(['pq-2', 'pq-3']),
        prePersistedUserCount: 1,
        currentPersistedUserCount: 1,
        hasMoreAttempts: true,
      }),
    ).toBe('continue');
  });

  it('attaches immediately once targetPendingId is claimed and Turn 2 is active', () => {
    expect(
      decideHandoverPollStep({
        active: true,
        sawInactive: false,
        targetPendingId: 'pq-2',
        currentPendingRawIds: new Set(['pq-3']),
        prePersistedUserCount: 1,
        currentPersistedUserCount: 2,
        hasMoreAttempts: true,
      }),
    ).toBe('attach');
  });

  it('attaches when targetPendingId is null (stopRun with queue) and persisted user count advanced', () => {
    expect(
      decideHandoverPollStep({
        active: true,
        sawInactive: false,
        targetPendingId: null,
        currentPendingRawIds: new Set(),
        prePersistedUserCount: 2,
        currentPersistedUserCount: 3,
        hasMoreAttempts: true,
      }),
    ).toBe('attach');
  });

  it('attaches once Turn 1 went inactive and a subsequent poll sees active === true', () => {
    expect(
      decideHandoverPollStep({
        active: true,
        sawInactive: true,
        targetPendingId: 'pq-2',
        currentPendingRawIds: new Set(['pq-2']),
        prePersistedUserCount: 1,
        currentPersistedUserCount: 1,
        hasMoreAttempts: true,
      }),
    ).toBe('attach');
  });

  it('continues waiting during brief inactive gap between Turn 1 exit and Turn 2 start, then settles on exhaustion', () => {
    expect(
      decideHandoverPollStep({
        active: false,
        sawInactive: true,
        targetPendingId: 'pq-2',
        currentPendingRawIds: new Set(['pq-2']),
        prePersistedUserCount: 1,
        currentPersistedUserCount: 1,
        hasMoreAttempts: true,
      }),
    ).toBe('continue');

    expect(
      decideHandoverPollStep({
        active: false,
        sawInactive: true,
        targetPendingId: 'pq-2',
        currentPendingRawIds: new Set(['pq-2']),
        prePersistedUserCount: 1,
        currentPersistedUserCount: 1,
        hasMoreAttempts: false,
      }),
    ).toBe('settled');
  });

  it('settles immediately if Turn 2 drained AND finished between two polls', () => {
    expect(
      decideHandoverPollStep({
        active: false,
        sawInactive: true,
        targetPendingId: 'pq-2',
        currentPendingRawIds: new Set(),
        prePersistedUserCount: 1,
        currentPersistedUserCount: 2,
        latestIsAssistant: true,
        hasMoreAttempts: true,
      }),
    ).toBe('settled');
  });

  it('returns gone when the chat was deleted mid-handover', () => {
    expect(
      decideHandoverPollStep({
        active: 'gone',
        sawInactive: false,
        targetPendingId: 'pq-2',
        currentPendingRawIds: new Set(),
        prePersistedUserCount: 1,
        currentPersistedUserCount: 1,
        hasMoreAttempts: true,
      }),
    ).toBe('gone');
  });

  it('fails open to attach on the final attempt if active is still true', () => {
    expect(
      decideHandoverPollStep({
        active: true,
        sawInactive: false,
        targetPendingId: 'pq-2',
        currentPendingRawIds: new Set(['pq-2']),
        prePersistedUserCount: 1,
        currentPersistedUserCount: 1,
        hasMoreAttempts: false,
      }),
    ).toBe('attach');
  });
});

describe('isZombieEventSource (Wave 9C Bug 2.3)', () => {
  it('treats missing or CLOSED EventSource as zombie', () => {
    expect(isZombieEventSource({ hasEs: false, lastEventAtMs: 1000, nowMs: 1500, cameOnline: false })).toBe(true);
    expect(isZombieEventSource({ hasEs: true, readyState: 2, lastEventAtMs: 1000, nowMs: 1500, cameOnline: false })).toBe(true);
  });

  it('treats OPEN or CONNECTING EventSource as zombie immediately on online event', () => {
    expect(isZombieEventSource({ hasEs: true, readyState: 1, lastEventAtMs: 1000, nowMs: 2000, cameOnline: true })).toBe(true);
    expect(isZombieEventSource({ hasEs: true, readyState: 0, lastEventAtMs: 1000, nowMs: 2000, cameOnline: true })).toBe(true);
  });

  it('treats stuck CONNECTING (readyState 0) EventSource as zombie past >35s, but leaves fresh CONNECTING undisturbed', () => {
    expect(
      isZombieEventSource({
        hasEs: true,
        readyState: 0,
        lastEventAtMs: 1000,
        nowMs: 1000 + ZOMBIE_EVENT_SOURCE_STALE_MS,
        cameOnline: false,
      }),
    ).toBe(false);
    expect(
      isZombieEventSource({
        hasEs: true,
        readyState: 0,
        lastEventAtMs: 1000,
        nowMs: 1000 + ZOMBIE_EVENT_SOURCE_STALE_MS + 1,
        cameOnline: false,
      }),
    ).toBe(true);
  });

  it('treats OPEN EventSource receiving named event:heartbeat frames as healthy on multi-minute silent/parked runs, while tearing down genuine half-open sockets (>45s with neither message nor heartbeat)', () => {
    expect(ZOMBIE_EVENT_SOURCE_STALE_MS).toBe(45_000);
    // Healthy quiet/parked run (e.g. ask_user waiting 10 minutes) with recent 20s heartbeat
    expect(
      isZombieEventSource({
        hasEs: true,
        readyState: 1,
        lastEventAtMs: 1_000,
        lastHeartbeatAtMs: 600_000,
        nowMs: 619_000,
        cameOnline: false,
      }),
    ).toBe(false);
    // Genuine half-open zombie socket: no message AND no heartbeat for >45s
    expect(
      isZombieEventSource({
        hasEs: true,
        readyState: 1,
        lastEventAtMs: 1_000,
        lastHeartbeatAtMs: 1_000,
        nowMs: 1_000 + ZOMBIE_EVENT_SOURCE_STALE_MS + 1,
        cameOnline: false,
      }),
    ).toBe(true);
    // Legacy comment-only stream opts out via heartbeatSupported: false
    expect(
      isZombieEventSource({
        hasEs: true,
        readyState: 1,
        lastEventAtMs: 1_000,
        nowMs: 1_000 + 10 * 60_000,
        cameOnline: false,
        heartbeatSupported: false,
      }),
    ).toBe(false);
  });
});

describe('shouldTeardownEventSourceOnIdle (protects actively streaming OPEN socket from transient running===false)', () => {
  it('protects an OPEN EventSource that received an SSE message within ACTIVE_STREAM_GRACE_MS', () => {
    expect(
      shouldTeardownEventSourceOnIdle({
        hasEs: true,
        readyState: 1,
        lastMessageAtMs: 10_000,
        nowMs: 10_000 + ACTIVE_STREAM_GRACE_MS - 1,
        cameOnline: false,
      }),
    ).toBe(false);
  });

  it('tears down when socket is quiet past grace, never received a message, cameOnline, or not OPEN', () => {
    expect(
      shouldTeardownEventSourceOnIdle({
        hasEs: true,
        readyState: 1,
        lastMessageAtMs: 10_000,
        nowMs: 10_000 + ACTIVE_STREAM_GRACE_MS,
        cameOnline: false,
      }),
    ).toBe(true);
    expect(
      shouldTeardownEventSourceOnIdle({
        hasEs: true,
        readyState: 1,
        lastMessageAtMs: 0,
        nowMs: 10_000,
        cameOnline: false,
      }),
    ).toBe(true);
    expect(
      shouldTeardownEventSourceOnIdle({
        hasEs: true,
        readyState: 1,
        lastMessageAtMs: 10_000,
        nowMs: 10_500,
        cameOnline: true,
      }),
    ).toBe(true);
    expect(
      shouldTeardownEventSourceOnIdle({
        hasEs: true,
        readyState: 0,
        lastMessageAtMs: 10_000,
        nowMs: 10_500,
        cameOnline: false,
      }),
    ).toBe(true);
  });
});

describe('createMonotonicEchoIdGenerator & createFifoChain (Wave 9C Bug 1.2)', () => {
  it('generates strictly monotonic unique tmp-* ids even for 20 calls in the same millisecond', () => {
    const gen = createMonotonicEchoIdGenerator('tmp-', () => 1762376400000);
    const ids = Array.from({ length: 20 }, () => gen());
    expect(new Set(ids).size).toBe(20);
    for (let i = 0; i < ids.length; i += 1) {
      expect(isPlainQueueEchoId(ids[i])).toBe(true);
      if (i > 0) expect(ids[i] > ids[i - 1]).toBe(true);
    }
  });

  it('executes Q1 -> Q2 -> Q3 strictly in FIFO order even when Q2/Q3 are faster than Q1', async () => {
    const chain = createFifoChain();
    const order: string[] = [];
    const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

    const p1 = chain.enqueue(async () => {
      order.push('Q1-start');
      await delay(35);
      order.push('Q1-end');
      return 1;
    });
    const p2 = chain.enqueue(async () => {
      order.push('Q2-start');
      await delay(5);
      order.push('Q2-end');
      return 2;
    });
    const p3 = chain.enqueue(async () => {
      order.push('Q3-start');
      order.push('Q3-end');
      return 3;
    });

    expect(await Promise.all([p1, p2, p3])).toEqual([1, 2, 3]);
    expect(order).toEqual(['Q1-start', 'Q1-end', 'Q2-start', 'Q2-end', 'Q3-start', 'Q3-end']);
  });

  it('never wedges subsequent queued items if an earlier task rejects', async () => {
    const chain = createFifoChain();
    const p1 = chain.enqueue(async () => {
      throw new Error('register failed');
    });
    const p2 = chain.enqueue(async () => 'recovered');
    await expect(p1).rejects.toThrow('register failed');
    expect(await p2).toBe('recovered');
  });
});

describe('findOrphanedAckedEchoIds (Wave 9C Bug 3.3)', () => {
  it('releases acked tmp-* echoes when chat is idle and server queue is empty (remotely cancelled)', () => {
    const msgs = [
      { id: 'srv-1' },
      { id: 'tmp-1762376400001' }, // acked -> pq-1, cancelled on phone
      { id: 'tmp-1762376400002' }, // unacked (not in map)
    ];
    const map = new Map([['tmp-1762376400001', 'pq-1']]);
    const orphans = findOrphanedAckedEchoIds(msgs, map, { running: false, pendingCount: 0 });
    expect([...orphans]).toEqual(['tmp-1762376400001']);
  });

  it('never drops acked echoes while run is active or queue is non-empty', () => {
    const msgs = [{ id: 'tmp-1762376400001' }];
    const map = new Map([['tmp-1762376400001', 'pq-1']]);
    expect(findOrphanedAckedEchoIds(msgs, map, { running: true, pendingCount: 0 }).size).toBe(0);
    expect(findOrphanedAckedEchoIds(msgs, map, { running: false, pendingCount: 1 }).size).toBe(0);
  });
});

describe('Wave 9C source-wiring pins (CodeSessionView + page.tsx)', () => {
  const VIEW = readFileSync(fileURLToPath(new URL('../app/digby/components/CodeSessionView.tsx', import.meta.url)), 'utf8');
  const PAGE = readFileSync(fileURLToPath(new URL('../app/digby/page.tsx', import.meta.url)), 'utf8');

  it('Bug 5.1: promoteThenStop, runQueuedNow, and stopRun (with queue) route through handoverToNextPlainTurn with { interrupt: true }', () => {
    expect(VIEW).toContain('digbyApi.promoteChatQueueItemDetailed(sid, pendingId, { interrupt: true })');
    expect(VIEW).toContain('digbyApi.promoteChatQueueItemDetailed(targetSid, pendingId, { interrupt: true })');
    expect(VIEW).toContain('await handoverToNextPlainTurn(');
    expect(VIEW).toContain('const hasQueued = queueItemsRef.current.length > 0 || pendingSteerIdsRef.current.size > 0;');
  });

  it('Bug 1.2 & 1.3: synchronous liveRunningRef, FIFO chain, monotonic echo id, and coding startRunPromiseRef -> steer + 409 reconcile', () => {
    expect(VIEW).toContain('const liveRunningRef = useRef(false);');
    expect(VIEW).toContain('const echoId = nextTmpEchoIdRef.current();');
    expect(VIEW).toContain('plainSendChainRef.current.enqueue(');
    expect(VIEW).toContain('const startRunPromiseRef = useRef<Promise<void> | null>(null);');
    expect(VIEW).toContain('if (startRunPromiseRef.current) {');
    expect(VIEW).toContain('await startRunPromiseRef.current;');
    expect(VIEW).toContain('await codingApi.steerRun(sid, message, images, uploadIds);');
  });

  it('Bug 2.3 & 2.5: resyncActive protects active OPEN streams, listens for named SSE heartbeat frames, tears down zombie EventSource, and reconciles pendingQuestion', () => {
    expect(VIEW).toContain('if (reloaded && reloaded.running === false) {');
    expect(VIEW).toContain('if (!shouldTeardownEventSourceOnIdle({');
    expect(VIEW).toContain("es.addEventListener('heartbeat',");
    expect(VIEW).toContain('lastHeartbeatAtMs: lastHeartbeatAtRef.current,');
    expect(VIEW).toContain('const staleEs = isZombieEventSource({');
    expect(VIEW).toContain('void reconcilePendingQuestion(sid);');
    expect(VIEW).toContain('lastEventAtRef.current = Date.now();');
    expect(VIEW).toContain('lastMessageAtRef.current = now;');
  });

  it('Bug 3.2 & 3.3: page.tsx dispatches chat.message resync, CodeSessionView listens + polls queue every 4s + calls reloadPlain on primary queued + cleans orphans', () => {
    expect(PAGE).toContain('dispatchChatMessageResync(notice.chatId);');
    expect(VIEW).toContain('window.addEventListener(CHAT_MESSAGE_RESYNC_EVENT, onChatMessageResync);');
    expect(VIEW).toContain("if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;");
    expect(VIEW).toContain('findOrphanedAckedEchoIds(');
  });

  it('Bug 5.2: interruptWithMessage holds interruptingRef lock, clears composer on send success, and both question_answered paths clear pendingQuestion', () => {
    expect(VIEW).toContain('if (interruptingRef.current) return;');
    expect(VIEW).toContain('interruptingRef.current = true;');
    expect(VIEW).toContain('interruptingRef.current = false;');
    expect((VIEW.match(/setLive\(l => \(l\.pendingQuestion \? \{ \.\.\.l, pendingQuestion: null \} : l\)\);/g) || []).length).toBeGreaterThanOrEqual(2);
  });
});
