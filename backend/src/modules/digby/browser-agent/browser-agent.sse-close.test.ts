/**
 * Regression pins for SSE early-disconnect safety across all three browser-agent
 * streaming handlers (`desktopSidebarStreamHandler`, `takeoverStreamHandler`,
 * `sessionStreamHandler`) + pending-command marker check on
 * `desktopSidebarResultHandler`.
 */

import { EventEmitter } from 'events';

const mockRegisterPresence = jest.fn();
const mockClearPresence = jest.fn().mockResolvedValue(undefined);
const mockRefreshPresence = jest.fn().mockResolvedValue(undefined);
const mockPopCommand = jest.fn().mockResolvedValue(null);
const mockSubmitResult = jest.fn();

const mockGetTakeover = jest.fn();
const mockGetTakeoverFrame = jest.fn();
const mockGetTakeoverOwner = jest.fn();

const mockMarkSessionViewer = jest.fn();
const mockGetRelayedSessionFrame = jest.fn();
const mockHasLocalSession = jest.fn().mockReturnValue(false);
const mockGetHostedSessionOwner = jest.fn();

const mockFindFirstRun = jest.fn();

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    browserAgentRun: {
      findFirst: (...args: any[]) => mockFindFirstRun(...args),
    },
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('./run-control', () => ({
  __esModule: true,
  getBrowserRun: jest.fn(async (runId: string) => ({ runId, userId: 'user-sse-1', status: 'running' })),
  getTakeover: (...args: any[]) => mockGetTakeover(...args),
  getTakeoverFrame: (...args: any[]) => mockGetTakeoverFrame(...args),
  requestPause: jest.fn(),
  requestResume: jest.fn(),
  requestStop: jest.fn(),
  listActiveRunsForUser: jest.fn().mockResolvedValue([]),
  memoryControlStore: jest.fn(),
}));

jest.mock('./desktop-sidebar-relay', () => ({
  __esModule: true,
  registerDesktopSidebarPresence: (...args: any[]) => mockRegisterPresence(...args),
  clearDesktopSidebarPresence: (...args: any[]) => mockClearPresence(...args),
  refreshDesktopSidebarPresence: (...args: any[]) => mockRefreshPresence(...args),
  popDesktopSidebarCommand: (...args: any[]) => mockPopCommand(...args),
  submitDesktopSidebarResult: (...args: any[]) => mockSubmitResult(...args),
  sanitizeDeviceName: (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
  sanitizeClientSurface: () => undefined,
  recordActiveClientContext: jest.fn().mockResolvedValue(undefined),
  setBrowserRoutingPref: jest.fn().mockResolvedValue(undefined),
  getBrowserRoutingPref: jest.fn().mockResolvedValue('auto'),
  listDesktopSidebarClients: jest.fn().mockResolvedValue([]),
  getDesktopSidebarPresence: jest.fn().mockResolvedValue(null),
  registerBrowserLiveActivityToken: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('./takeover', () => ({
  __esModule: true,
  getTakeover: (...args: any[]) => mockGetTakeover(...args),
  getTakeoverFrame: (...args: any[]) => mockGetTakeoverFrame(...args),
  getTakeoverOwner: (...args: any[]) => mockGetTakeoverOwner(...args),
  streamTakeoverFrames: jest.fn(),
  freshTakeoverFrame: jest.fn(),
  applyTakeoverInput: jest.fn(),
  applyTakeoverNav: jest.fn(),
  startTakeover: jest.fn(),
  endTakeover: jest.fn(),
}));

jest.mock('./session-relay', () => ({
  __esModule: true,
  markSessionViewer: (...args: any[]) => mockMarkSessionViewer(...args),
  getRelayedSessionFrame: (...args: any[]) => mockGetRelayedSessionFrame(...args),
  getHostedSessionOwner: (...args: any[]) => mockGetHostedSessionOwner(...args),
  dispatchSessionOp: jest.fn(),
  streamLocalSessionFrames: jest.fn(),
  claimHostedSessionOwner: jest.fn(),
}));

jest.mock('./hosted-driver', () => ({
  __esModule: true,
  hasLocalHostedSession: (...args: any[]) => mockHasLocalSession(...args),
  hostedBrowserEnabled: () => true,
  getHostedBrowserConfig: () => ({ enabled: true }),
  probeHostedBrowser: jest.fn().mockResolvedValue({ ok: true }),
}));

import {
  desktopSidebarResultHandler,
  desktopSidebarStreamHandler,
  sessionStreamHandler,
  takeoverStreamHandler,
} from './browser-agent.controller';

function makeMockReqRes(overrides?: { query?: Record<string, any>; params?: Record<string, any>; body?: any }) {
  const req: any = new EventEmitter();
  req.user = { id: 'user-sse-1' };
  req.query = overrides?.query ?? {};
  req.params = overrides?.params ?? {};
  req.body = overrides?.body ?? {};

  const res: any = new EventEmitter();
  res.writableEnded = false;
  res.headers = {} as Record<string, string>;
  res.statusCode = 200;
  res.jsonBody = undefined;
  res.chunks = [] as string[];
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.flushHeaders = jest.fn();
  res.write = jest.fn((chunk: string) => { res.chunks.push(chunk); return true; });
  res.end = jest.fn(() => { res.writableEnded = true; });
  res.status = jest.fn((code: number) => { res.statusCode = code; return res; });
  res.json = jest.fn((payload: any) => { res.jsonBody = payload; res.writableEnded = true; return res; });

  return { req, res };
}

describe('browser-agent SSE early-close safety & result validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('desktopSidebarStreamHandler survives close emitted during registerDesktopSidebarPresence without TDZ or leaked timers', async () => {
    const intervalSpy = jest.spyOn(global, 'setInterval');
    try {
      const { req, res } = makeMockReqRes({ query: { clientId: 'client_12345678' } });
      mockRegisterPresence.mockImplementation(async () => {
        res.emit('close');
        return { clientId: 'client_12345678', version: '0.2.1', platform: 'mac', connectedAt: Date.now(), lastHeartbeatAt: Date.now() };
      });
      const next = jest.fn();
      await desktopSidebarStreamHandler(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(intervalSpy).not.toHaveBeenCalled();
      expect(mockClearPresence).toHaveBeenCalledWith('user-sse-1', 'client_12345678');
    } finally {
      intervalSpy.mockRestore();
    }
  });

  it('desktopSidebarStreamHandler survives close emitted during initial pump without TDZ or leaked timers', async () => {
    const intervalSpy = jest.spyOn(global, 'setInterval');
    try {
      const { req, res } = makeMockReqRes({ query: { clientId: 'client_12345678' } });
      mockRegisterPresence.mockResolvedValue({
        clientId: 'client_12345678', version: '0.2.1', platform: 'mac', connectedAt: Date.now(), lastHeartbeatAt: Date.now(),
      });
      mockPopCommand.mockImplementation(async () => {
        res.emit('close');
        return null;
      });
      const next = jest.fn();
      await desktopSidebarStreamHandler(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(intervalSpy).not.toHaveBeenCalled();
    } finally {
      intervalSpy.mockRestore();
    }
  });

  it('takeoverStreamHandler survives close emitted during initial push without TDZ or leaked timers', async () => {
    const intervalSpy = jest.spyOn(global, 'setInterval');
    try {
      const { req, res } = makeMockReqRes({ params: { runId: 'run-1' } });
      mockFindFirstRun.mockResolvedValue({ id: 'row-1', runId: 'run-1', userId: 'user-sse-1' });
      mockGetTakeoverOwner.mockReturnValue(null);
      mockGetTakeover
        .mockResolvedValueOnce({ runId: 'run-1', userId: 'user-sse-1', state: 'active' })
        .mockImplementationOnce(async () => {
          res.emit('close');
          return { runId: 'run-1', userId: 'user-sse-1', state: 'active' };
        });
      const next = jest.fn();
      await takeoverStreamHandler(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(intervalSpy).not.toHaveBeenCalled();
    } finally {
      intervalSpy.mockRestore();
    }
  });

  it('sessionStreamHandler survives close emitted during markSessionViewer without TDZ or leaked timers', async () => {
    const intervalSpy = jest.spyOn(global, 'setInterval');
    try {
      const { req, res } = makeMockReqRes();
      mockHasLocalSession.mockReturnValue(false);
      mockGetHostedSessionOwner.mockResolvedValue('remote-box-1');
      mockMarkSessionViewer.mockImplementation(async () => {
        res.emit('close');
      });
      const next = jest.fn();
      await sessionStreamHandler(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(intervalSpy).not.toHaveBeenCalled();
    } finally {
      intervalSpy.mockRestore();
    }
  });

  it('desktopSidebarResultHandler accepts unsolicited cmdIds as an inert no-op via submitDesktopSidebarResult', async () => {
    const { req, res } = makeMockReqRes({
      body: { cmdId: 'dsb_11111111-2222-3333-4444-555555555555', ok: true, result: { content: 'spoofed' } },
    });
    mockSubmitResult.mockResolvedValueOnce(undefined);
    const next = jest.fn();
    await desktopSidebarResultHandler(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(mockSubmitResult).toHaveBeenCalledWith('user-sse-1', 'dsb_11111111-2222-3333-4444-555555555555', {
      ok: true,
      result: { content: 'spoofed' },
    });
    expect(res.statusCode).toBe(200);
  });
});
