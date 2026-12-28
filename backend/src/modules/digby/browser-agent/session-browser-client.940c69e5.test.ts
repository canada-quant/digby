/**
 * Ticket 940c69e5 — the hosted-browser dependency outage must not be SILENT.
 *
 * Replay of the mishap shape (box-c, 2026-11-25): the coding box's workers
 * carried BROWSER_SERVICE_ENABLED=1 + BROWSER_SERVICE_SECRET but the box had
 * NO browser-service container (its deploy script never provisioned base
 * services). Every session_browser call failed "getaddrinfo EAI_AGAIN
 * browser-service" for 1h+ — and ZERO app_error_logs rows landed, because
 * sessionBrowserAvailable swallowed the probe error: get_fleet_telemetry
 * view 'errors' (which reads app_error_logs with NO default level filter)
 * returned 0 rows, so platform-side the outage did not exist.
 *
 * Pins (DETECTOR-RECALL-shaped replay of the prior silent behavior):
 *  - a probe failure while BROWSER_SERVICE_ENABLED=1 emits a logger.warn
 *    (the DB transport persists warn+ to app_error_logs) carrying the failure
 *    detail — the DNS class stays searchable as "browser-service";
 *  - repeated failures within the throttle window emit ONE row (a per-task
 *    probe must not spam the table during a sustained outage);
 *  - past the window the next failure warns again (the outage stays visible);
 *  - with the flag unset nothing is logged (not a configured dependency);
 *  - a reachable service never warns.
 */

// The logger chain validates env at import (config/env parseEnv exits when
// DATABASE_URL is missing) — mock it like every sibling suite here does.
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// Mocked HTTP for the REAL client code (same shape as session-browser.test.ts):
// axios.create() returns an instance whose .get hits the fake impl.
jest.mock('axios', () => {
  const impl = () => {
    if (process.env.__BSVC_UNREACHABLE === '1') {
      // The exact signature observed on box-c: Docker embedded DNS SERVFAIL —
      // no container answers the name on that network.
      return Promise.reject(new Error('getaddrinfo EAI_AGAIN browser-service'));
    }
    return Promise.resolve({ status: 200, data: { ok: true, service: 'digby-browser-service', contexts: 0 } });
  };
  const mkInstance = () => ({ get: impl, post: impl });
  return { __esModule: true, default: { create: mkInstance } };
});

import logger from '../../../utils/logger';
import {
  sessionBrowserAvailable,
  __resetBrowserServiceWarnForTests,
  __resetTokenCacheForTests,
} from './session-browser-client';

const mockWarn = logger.warn as jest.Mock;

describe('ticket 940c69e5 — unreachable browser-service is observable, throttled', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    process.env.BROWSER_SERVICE_ENABLED = '1';
    process.env.BROWSER_SERVICE_SECRET = 'unit-test-secret';
    delete process.env.__BSVC_UNREACHABLE;
    delete process.env.BROWSER_SERVICE_URL;
    mockWarn.mockClear();
    __resetTokenCacheForTests();
    __resetBrowserServiceWarnForTests();
  });

  afterEach(() => {
    delete process.env.BROWSER_SERVICE_ENABLED;
    delete process.env.BROWSER_SERVICE_SECRET;
    delete process.env.__BSVC_UNREACHABLE;
    __resetTokenCacheForTests();
    __resetBrowserServiceWarnForTests();
  });

  it('a probe failure while enabled warns ONCE with the DNS failure detail', async () => {
    process.env.__BSVC_UNREACHABLE = '1';
    const available = await sessionBrowserAvailable('chat:940c-t1');
    expect(available).toBe(false);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [message, meta] = mockWarn.mock.calls[0];
    // Searchable where errors are triaged (view 'errors' search "browser-service"):
    expect(String(message)).toContain('browser-service unreachable');
    expect(String(message)).toContain('getaddrinfo EAI_AGAIN browser-service');
    // The row carries enough to route it: source, target URL, filing ticket.
    expect(meta).toMatchObject({
      source: 'session-browser-client',
      url: 'http://browser-service:3100',
      ticket: '940c69e5',
    });
  });

  it('a second failure inside the throttle window does NOT warn again', async () => {
    process.env.__BSVC_UNREACHABLE = '1';
    await sessionBrowserAvailable('chat:940c-t2a');
    await sessionBrowserAvailable('chat:940c-t2b');
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('a failure past the throttle window warns again', async () => {
    process.env.__BSVC_UNREACHABLE = '1';
    await sessionBrowserAvailable('chat:940c-t3a');
    expect(mockWarn).toHaveBeenCalledTimes(1);
    // 11 minutes later (> the 10-minute interval) the outage is still visible.
    const spy = jest.spyOn(Date, 'now');
    spy.mockReturnValue(Date.now() + 11 * 60_000);
    await sessionBrowserAvailable('chat:940c-t3b');
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });

  it('the flag unset (not a configured dependency) → probe fails SILENTLY, no warn row', async () => {
    delete process.env.BROWSER_SERVICE_ENABLED;
    process.env.__BSVC_UNREACHABLE = '1';
    const available = await sessionBrowserAvailable('chat:940c-t4');
    expect(available).toBe(false);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('a reachable service never warns', async () => {
    const available = await sessionBrowserAvailable('chat:940c-t5');
    expect(available).toBe(true);
    expect(mockWarn).not.toHaveBeenCalled();
  });
});
