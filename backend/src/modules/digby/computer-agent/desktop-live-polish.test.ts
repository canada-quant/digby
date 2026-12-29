/**
 * Digby Computer Use Live backend tests:
 *  - Binary WebSocket framing (13-byte DL\x01 codec + bridgeDesktopLiveSocket binary JPEG ingestion)
 *  - `inspect` 4x redacted zoom-crop tool & non-mutating Observe/Guide guarantee
 *  - NativeMacComputerDriver `requestApproval` & `sendTargetPreview`
 *  - StreamActionRebaser line-by-line streaming, speculative target preview & rebase abort
 *  - Opt-in desktop-realtime-adapter (Gemini Live SILENT+inline JPEG, OpenAI Realtime output_item.done, transcript constraint)
 *  - 1-Token Logprobs Calibrated Intent Router (A..F softmax + confidence floor)
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: null,
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {},
}));

import {
  BINARY_LIVE_FRAME_HEADER_BYTES,
  bridgeDesktopLiveSocket,
  decodeBinaryLiveFrame,
  encodeBinaryLiveFrame,
  type DesktopLiveSocket,
} from './desktop-live-ws';
import {
  NATIVE_MAC_EXTRA_ACTION_NAMES,
  NATIVE_MAC_INPUT_ACTIONS,
  StreamActionRebaser,
  populateNativeMacActionFields,
} from './native-mac-tools';
import {
  buildGeminiLiveToolResponse,
  buildOpenAIRealtimeToolResponse,
  enforceTranscriptToolConstraint,
  extractRealtimeToolCalls,
} from './desktop-realtime-adapter';
import {
  buildLogprobsRouterRequest,
  decodeLogprobsRoute,
} from './logprobs-router';
import { NativeMacComputerDriver } from './driver';
import * as relay from './desktop-live-relay';
import type { ComputerAction } from './types';

describe('Digby Computer Use Live (Backend)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Binary WebSocket Frame Codec (13-byte DL v1)', () => {
    it('round-trips metadata + raw JPEG payload cleanly and rejects malformed buffers', () => {
      const meta = { type: 'result', cmdId: 'cmd_42', result: { ok: true, imageWidth: 1280 } };
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
      const wire = encodeBinaryLiveFrame(0x01, meta, jpeg, 0x05);
      expect(wire.length).toBe(BINARY_LIVE_FRAME_HEADER_BYTES + Buffer.byteLength(JSON.stringify(meta)) + jpeg.length);

      const decoded = decodeBinaryLiveFrame(wire);
      expect(decoded).not.toBeNull();
      expect(decoded!.frameType).toBe(0x01);
      expect(decoded!.flags).toBe(0x05);
      expect(decoded!.metadata).toEqual(meta);
      expect(decoded!.payload.equals(jpeg)).toBe(true);

      // Invalid magic & truncated buffer fail closed
      const tampered = Buffer.from(wire);
      tampered[0] = 0x00;
      expect(decodeBinaryLiveFrame(tampered)).toBeNull();
      expect(decodeBinaryLiveFrame(wire.subarray(0, wire.length - 1))).toBeNull();
    });

    it('rehydrates raw binary JPEG frames into screenshotBase64 inside bridgeDesktopLiveSocket', async () => {
      jest.spyOn(relay, 'subscribeDesktopLiveCommands').mockResolvedValue(async () => undefined);
      jest.spyOn(relay, 'registerDesktopLiveDevice').mockResolvedValue(undefined);
      jest.spyOn(relay, 'unregisterDesktopLiveDevice').mockResolvedValue(undefined);
      const publishSpy = jest.spyOn(relay, 'publishDesktopLiveResult').mockResolvedValue(undefined);

      const listeners: Record<string, ((...args: any[]) => void)[]> = {};
      const sent: string[] = [];
      const fakeSocket: DesktopLiveSocket = {
        send: (data: string) => { sent.push(data); },
        close: () => undefined,
        on: (ev: string, fn: (...args: any[]) => void) => {
          listeners[ev] = listeners[ev] || [];
          listeners[ev].push(fn);
        },
      };

      bridgeDesktopLiveSocket(fakeSocket, 'user-bin-1');
      // Handshake
      for (const fn of listeners.message || []) {
        fn(JSON.stringify({ type: 'hello', deviceId: 'mac_bin_1', deviceName: 'Office MacBook', version: '0.2.15' }));
      }
      await Promise.resolve();

      // Send binary screenshot result frame
      const jpeg = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
      const binFrame = encodeBinaryLiveFrame(0x01, {
        type: 'result',
        cmdId: 'cmd_bin_99',
        result: { ok: true, imageWidth: 1280, imageHeight: 800 },
      }, jpeg);

      for (const fn of listeners.message || []) {
        fn(binFrame);
      }
      await Promise.resolve();

      expect(publishSpy).toHaveBeenCalledWith(
        'user-bin-1',
        'cmd_bin_99',
        expect.objectContaining({
          ok: true,
          imageWidth: 1280,
          screenshotBase64: jpeg.toString('base64'),
        }),
      );

      for (const fn of listeners.close || []) fn();
    });
  });

  describe('inspect 4x zoom crop & NativeMacComputerDriver approval/preview', () => {
    it('registers inspect as a read-only native tool and clamps zoom cleanly', () => {
      expect(NATIVE_MAC_EXTRA_ACTION_NAMES.has('inspect')).toBe(true);
      expect(NATIVE_MAC_INPUT_ACTIONS.has('inspect')).toBe(false);

      const action: ComputerAction = { name: 'inspect', x: 640, y: 400 };
      populateNativeMacActionFields(action, { width: 220, height: 140, zoom: 8.0 });
      expect(action.width).toBe(220);
      expect(action.height).toBe(140);
      expect(action.zoom).toBe(4.0);
    });

    it('dispatches inspect, approval_card, and target_preview cleanly over desktop-live-relay', async () => {
      const dispatchSpy = jest.spyOn(relay, 'dispatchDesktopLiveCommand')
        .mockResolvedValueOnce({ ok: true, screenshotBase64: 'abc', imageWidth: 320, imageHeight: 200 })
        .mockResolvedValueOnce({ ok: true, approved: true } as any)
        .mockResolvedValueOnce({ ok: true, approved: false } as any)
        .mockResolvedValueOnce({ ok: true, previewed: true } as any);

      const driver = new NativeMacComputerDriver('user-1', 'mac-1');

      const inspectRes = await driver.execute({ name: 'inspect', x: 512.4, y: 310.7, zoom: 3.5 });
      expect(inspectRes.ok).toBe(true);
      expect(dispatchSpy).toHaveBeenNthCalledWith(
        1,
        'user-1',
        'mac-1',
        expect.objectContaining({ name: 'inspect', x: 512, y: 311, zoom: 3.5 }),
        expect.any(Number),
      );

      const okApproval = await driver.requestApproval({
        title: 'Confirm click',
        detail: 'Payment button',
        x: 300,
        y: 420,
      });
      expect(okApproval.approved).toBe(true);

      const deniedApproval = await driver.requestApproval({
        title: 'Confirm key',
        detail: 'Cmd+Q',
      });
      expect(deniedApproval.approved).toBe(false);

      await driver.sendTargetPreview(410, 290);
      expect(dispatchSpy).toHaveBeenLastCalledWith(
        'user-1',
        'mac-1',
        expect.objectContaining({ name: 'target_preview', x: 410, y: 290, includeScreenshot: false }),
        3000,
      );
    });
  });

  describe('StreamActionRebaser (line-by-line streaming & rebase abort)', () => {
    it('parses streamed JSON lines incrementally, emits speculative target previews, and aborts on major screen change', () => {
      const previews: Array<{ x: number; y: number; name: string }> = [];
      const rebaser = new StreamActionRebaser({
        onTargetPreview: (x, y, name) => previews.push({ x, y, name }),
      });

      const part1 = rebaser.pushDelta('{"name":"click","x":400,"y":250}\n{"name":"ty');
      expect(part1).toHaveLength(1);
      expect(part1[0].action.name).toBe('click');
      expect(previews).toEqual([{ x: 400, y: 250, name: 'click' }]);

      const aborted = rebaser.rebaseAfterAction({ prevApp: 'Safari', nextApp: 'Finder', lastActionName: 'click' });
      expect(aborted).toBe(true);
      expect(rebaser.isAborted).toBe(true);

      // Subsequent streamed tokens after abort are discarded cleanly
      expect(rebaser.pushDelta('pe","text":"stale"}\n')).toEqual([]);
      expect(rebaser.flush()).toEqual([]);
    });
  });

  describe('Opt-in Desktop Realtime Wire Adapter (Gemini Live & OpenAI Realtime)', () => {
    it('builds Gemini Live SILENT toolResponse with inline JPEG and parses function calls', () => {
      const wire = buildGeminiLiveToolResponse({
        callId: 'g1',
        name: 'click',
        ok: true,
        output: { frontmostApp: 'Safari' },
        inlineJpegBase64: 'AAAA',
      });
      const fr = ((wire.toolResponse as any).functionResponses)[0];
      expect(fr.scheduling).toBe('SILENT');
      expect(fr.parts[0].inlineData).toEqual({ mimeType: 'image/jpeg', data: 'AAAA' });

      const calls = extractRealtimeToolCalls('gemini-live', {
        toolCall: { functionCalls: [{ id: 'g2', name: 'scroll', args: { direction: 'down', amount: 6 } }] },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ callId: 'g2', name: 'scroll', earlyDispatch: true });
    });

    it('extracts OpenAI Realtime early tool calls on response.output_item.done and enforces transcript constraints', () => {
      const calls = extractRealtimeToolCalls('openai-realtime', {
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'call_9', name: 'click', arguments: '{"x":120,"y":88}' },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ callId: 'call_9', name: 'click', args: { x: 120, y: 88 }, earlyDispatch: true });

      const resp = buildOpenAIRealtimeToolResponse({ callId: 'call_9', name: 'click', ok: true, output: {} });
      expect(resp).toHaveLength(2);
      expect(resp[0].type).toBe('conversation.item.create');

      const blocked = enforceTranscriptToolConstraint("just show me where the settings button is, don't click", { name: 'click' });
      expect(blocked.allowed).toBe(false);
      const allowedAnnotate = enforceTranscriptToolConstraint("just show me where the settings button is, don't click", { name: 'annotate' });
      expect(allowedAnnotate.allowed).toBe(true);
    });
  });

  describe('1-Token Logprobs Calibrated Intent Router', () => {
    it('builds max_tokens:1 logprobs request and normalizes softmax strictly over legal symbols A..F', () => {
      const req = buildLogprobsRouterRequest({ utterance: 'where do I change my DNS?', frontmostApp: 'System Settings' });
      expect(req.max_tokens).toBe(1);
      expect(req.logprobs).toBe(true);
      expect(req.top_logprobs).toBe(20);

      const guidePick = decodeLogprobsRoute([
        { token: ' E', logprob: -0.08 },
        { token: 'F', logprob: -2.9 },
        { token: 'noise', logprob: -0.01 }, // illegal symbol ignored!
      ]);
      expect(guidePick.calibrated).toBe(true);
      expect(guidePick.route).toBe('guide');
      expect(guidePick.confidence).toBeGreaterThan(0.9);

      // Ambiguous low-confidence distribution fails open to fallback ('chat')
      const ambiguous = decodeLogprobsRoute(
        [
          { token: 'A', logprob: -1.1 },
          { token: 'D', logprob: -1.15 },
          { token: 'F', logprob: -1.2 },
        ],
        { minConfidence: 0.55, fallback: 'chat' },
      );
      expect(ambiguous.calibrated).toBe(false);
      expect(ambiguous.route).toBe('chat');
    });
  });
});
