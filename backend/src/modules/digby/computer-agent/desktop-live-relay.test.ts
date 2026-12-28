import { EventEmitter } from 'events';
import {
  MemoryDesktopLiveBus,
  dispatchDesktopLiveCommand,
  listDesktopLiveDevices,
  publishDesktopLiveResult,
  registerDesktopLiveDevice,
  sendDesktopLiveCancel,
  setDesktopLiveBusForTests,
  subscribeDesktopLiveCommands,
  unregisterDesktopLiveDevice,
} from './desktop-live-relay';
import {
  DESKTOP_LIVE_WS_PATH_RE,
  DesktopLiveSocket,
  bridgeDesktopLiveSocket,
  extractBearerToken,
} from './desktop-live-ws';
import { NativeMacComputerDriver, selectComputerDriver } from './driver';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../imessage/agent-link', () => ({
  agentBroker: { dispatch: jest.fn() },
}));
jest.mock('../imessage/imessage.service', () => ({
  listAgents: jest.fn(),
  agentDisplayName: (a: any) => a.label || a.deviceName || a.id,
  isOnline: () => true,
}));

import { listAgents } from '../imessage/imessage.service';
const mockedListAgents = listAgents as jest.Mock;

class FakeSocket extends EventEmitter implements DesktopLiveSocket {
  sent: Array<Record<string, unknown>> = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.emit('close');
  }
}

describe('Desktop Live Relay & WebSocket (Digby Live Phase 1)', () => {
  let bus: MemoryDesktopLiveBus;

  beforeEach(() => {
    bus = new MemoryDesktopLiveBus();
    setDesktopLiveBusForTests(bus);
    mockedListAgents.mockReset();
  });

  afterEach(() => {
    setDesktopLiveBusForTests(null);
  });

  it('registers, lists, isolates per user, and unregisters connected macOS devices', async () => {
    await registerDesktopLiveDevice({
      userId: 'user-a',
      deviceId: 'mac_1',
      deviceName: 'Office MacBook Pro',
      platform: 'darwin',
      version: '0.3.0',
      capabilities: ['computer', 'screen_stream'],
      accessibility: true,
      screenRecording: true,
      connectedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
    });
    await registerDesktopLiveDevice({
      userId: 'user-b',
      deviceId: 'mac_2',
      deviceName: 'Other Mac',
      platform: 'darwin',
      version: '0.3.0',
      capabilities: ['computer'],
      accessibility: true,
      screenRecording: true,
      connectedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
    });

    const aDevices = await listDesktopLiveDevices('user-a');
    expect(aDevices).toHaveLength(1);
    expect(aDevices[0].deviceId).toBe('mac_1');

    const bDevices = await listDesktopLiveDevices('user-b');
    expect(bDevices).toHaveLength(1);
    expect(bDevices[0].deviceId).toBe('mac_2');

    await unregisterDesktopLiveDevice('user-a', 'mac_1');
    expect(await listDesktopLiveDevices('user-a')).toHaveLength(0);
  });

  it('dispatches commands over Pub/Sub and returns results in a single round-trip', async () => {
    let cancelCount = 0;
    const unsub = await subscribeDesktopLiveCommands(
      'user-a',
      'mac_1',
      (cmd) => {
        void publishDesktopLiveResult('user-a', cmd.cmdId, {
          ok: true,
          screenshotBase64: 'ZmFrZQ==',
          imageWidth: 1280,
          imageHeight: 800,
          frontmostApp: 'Safari',
        });
      },
      () => {
        cancelCount += 1;
      },
    );

    const res = await dispatchDesktopLiveCommand('user-a', 'mac_1', { name: 'click', x: 100, y: 200 }, 2000);
    expect(res.ok).toBe(true);
    expect(res.frontmostApp).toBe('Safari');
    expect(res.screenshotBase64).toBe('ZmFrZQ==');

    await sendDesktopLiveCancel('user-a', 'mac_1');
    await new Promise((r) => setImmediate(r));
    expect(cancelCount).toBe(1);

    await unsub();
  });

  it('bridges an authenticated WebSocket lifecycle (hello -> cmd -> result -> heartbeat -> close)', async () => {
    const ws = new FakeSocket();
    bridgeDesktopLiveSocket(ws, 'user-ws');

    ws.emit(
      'message',
      JSON.stringify({
        type: 'hello',
        deviceId: 'mac_ws_1',
        deviceName: 'Studio Mac',
        version: '0.3.0',
        capabilities: ['computer', 'secure_field_mask'],
        accessibility: true,
        screenRecording: true,
      }),
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(ws.sent.some((m) => m.type === 'hello_ack' && m.deviceId === 'mac_ws_1')).toBe(true);
    expect(await listDesktopLiveDevices('user-ws')).toHaveLength(1);

    const pending = dispatchDesktopLiveCommand('user-ws', 'mac_ws_1', { name: 'screenshot' }, 2000);
    await new Promise((r) => setTimeout(r, 20));

    const cmdFrame = ws.sent.find((m) => m.type === 'cmd');
    expect(cmdFrame).toBeDefined();
    ws.emit(
      'message',
      JSON.stringify({
        type: 'result',
        cmdId: cmdFrame!.cmdId,
        result: { ok: true, screenshotBase64: 'YWJj', driver: 'macos-native' },
      }),
    );

    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.screenshotBase64).toBe('YWJj');

    ws.close(1000, 'bye');
    await new Promise((r) => setTimeout(r, 20));
    expect(await listDesktopLiveDevices('user-ws')).toHaveLength(0);
  });

  it('matches canonical WS paths and extracts only Bearer Authorization tokens', () => {
    expect(DESKTOP_LIVE_WS_PATH_RE.test('/api/digby/desktop-live/ws')).toBe(true);
    expect(DESKTOP_LIVE_WS_PATH_RE.test('/api/digby/desktop-live/ws')).toBe(true);
    expect(DESKTOP_LIVE_WS_PATH_RE.test('/api/digby/telephony/media/twilio')).toBe(false);

    expect(extractBearerToken({ headers: { authorization: 'Bearer tok.123' } })).toBe('tok.123');
    expect(extractBearerToken({ headers: { authorization: 'Basic abc' } })).toBeNull();
    expect(extractBearerToken({ headers: {} })).toBeNull();
  });

  it('NativeMacComputerDriver validates and dispatches rich Phase 1 actions in one round-trip', async () => {
    const received: Array<Record<string, unknown>> = [];
    const unsub = await subscribeDesktopLiveCommands('user-d', 'mac_d', (cmd) => {
      received.push(cmd.action);
      void publishDesktopLiveResult('user-d', cmd.cmdId, {
        ok: true,
        screenshotBase64: 'b2s=',
        imageWidth: 1280,
        imageHeight: 720,
      });
    });

    const driver = new NativeMacComputerDriver('user-d', 'mac_d');
    const dragObs = await driver.execute({ name: 'drag', x: 10, y: 20, toX: 300, toY: 400 });
    expect(dragObs.ok).toBe(true);
    expect(received[0]).toMatchObject({ name: 'drag', x: 10, y: 20, toX: 300, toY: 400 });

    const winObs = await driver.execute({ name: 'window', app: 'Safari', x: 0, y: 0, width: 640, height: 720 });
    expect(winObs.ok).toBe(true);
    expect(received[1]).toMatchObject({ name: 'window', app: 'Safari', width: 640, height: 720 });

    const annObs = await driver.execute({ name: 'annotate', op: 'arrow', x: 50, y: 60, toX: 180, toY: 220, text: 'Click Dark Mode' });
    expect(annObs.ok).toBe(true);
    expect(received[2]).toMatchObject({ name: 'annotate', op: 'arrow', toX: 180, toY: 220, text: 'Click Dark Mode' });

    const numObs = await driver.execute({ name: 'show_numbers', ttlSeconds: 12 });
    expect(numObs.ok).toBe(true);
    expect(received[3]).toMatchObject({ name: 'show_numbers', ttlSeconds: 12 });

    const badDrag = await driver.execute({ name: 'drag', x: 10, y: 20 });
    expect(badDrag.ok).toBe(false);
    expect(badDrag.error).toContain('drag requires');

    await unsub();
  });

  it('selectComputerDriver uses NativeMacComputerDriver with zero paired imessage-agents and safely upgrades matching paired Macs without cross-binding', async () => {
    await registerDesktopLiveDevice({
      userId: 'user-sel',
      deviceId: 'mac_mbp',
      deviceName: 'Pauls-MBP',
      platform: 'darwin',
      version: '0.3.0',
      capabilities: ['computer'],
      accessibility: true,
      screenRecording: true,
      connectedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
    });

    // Case 1: Zero imessage-agents paired — Digby.app WS alone enables computer use!
    mockedListAgents.mockResolvedValueOnce([]);
    const solo = await selectComputerDriver('user-sel');
    expect(solo.driver).toBeInstanceOf(NativeMacComputerDriver);
    expect(solo.device).toBe('Pauls-MBP');
    expect(solo.platform).toBe('macos');

    // Case 2: Multi-Mac paired fleet — targeting Mac B MUST NOT cross-bind Pauls-MBP's Digby.app!
    const now = new Date();
    mockedListAgents.mockResolvedValueOnce([
      {
        id: 'ag-mbp',
        label: 'Pauls-MBP',
        deviceName: 'Pauls-MBP',
        agentVersion: '0.9.46',
        platform: 'darwin',
        online: true,
        isDefault: true,
        lastSeenAt: now,
      },
      {
        id: 'ag-mini',
        label: 'Office-Mini',
        deviceName: 'Office-Mini',
        agentVersion: '0.9.46',
        platform: 'darwin',
        online: true,
        isDefault: false,
        lastSeenAt: now,
      },
    ]);
    const pickMini = await selectComputerDriver('user-sel', 'Office-Mini');
    expect(pickMini.driver).not.toBeNull();
    expect(pickMini.driver).not.toBeInstanceOf(NativeMacComputerDriver);
    expect(pickMini.device).toBe('Office-Mini');

    // Case 3: Targeting Pauls-MBP upgrades transparently to NativeMacComputerDriver!
    mockedListAgents.mockResolvedValueOnce([
      {
        id: 'ag-mbp',
        label: 'Pauls-MBP',
        deviceName: 'Pauls-MBP',
        agentVersion: '0.9.46',
        platform: 'darwin',
        online: true,
        isDefault: true,
        lastSeenAt: now,
      },
      {
        id: 'ag-mini',
        label: 'Office-Mini',
        deviceName: 'Office-Mini',
        agentVersion: '0.9.46',
        platform: 'darwin',
        online: true,
        isDefault: false,
        lastSeenAt: now,
      },
    ]);
    const pickMbp = await selectComputerDriver('user-sel', 'Pauls-MBP');
    expect(pickMbp.driver).toBeInstanceOf(NativeMacComputerDriver);
    expect(pickMbp.device).toBe('Pauls-MBP');
  });
});
