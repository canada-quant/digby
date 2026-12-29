/**
 * Comprehensive tests for Digby Computer Use Live Engine (`DesktopLiveSession`),
 * observation-epoch & reliability guards (`live-session-guards.ts`), and direct
 * WS `live_turn` / `live_steer` / `live_cancel` / `hud` push routing (`desktop-live-ws.ts`).
 */

import { EventEmitter } from 'events';
import {
  decodeJsonStrings,
  ObservationEpochTracker,
  classifyExecutionRejection,
  compactVisionHistory,
  verifyLiveCompletion,
  LiveTaskHistory,
  deriveShortTaskTitle,
  describeLiveActionTitle,
  formatOverlayReply,
} from './live-session-guards';
import { DesktopLiveSession } from './desktop-live-session';
import { bridgeDesktopLiveSocket, type DesktopLiveSocket } from './desktop-live-ws';
import { MemoryDesktopLiveBus, setDesktopLiveBusForTests } from './desktop-live-relay';

class FakeSocket extends EventEmitter implements DesktopLiveSocket {
  sent: Array<Record<string, unknown>> = [];
  closed = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }

  receiveJson(obj: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(obj));
  }
}

describe('Digby Computer Use Reliability & History Guards (live-session-guards.ts)', () => {
  it('conservatively decodes stringified arrays/objects only when schema expects them', () => {
    const schema = {
      type: 'object',
      properties: {
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' } },
        points: {
          type: 'array',
          items: {
            type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } },
          },
        },
        text: { type: 'string' },
      },
    };
    const raw = {
      key: 't',
      modifiers: '["cmd", "shift"]',
      points: '[{"x": 10, "y": 20}, {"x": 30, "y": 40}]',
      // Must NOT unwrap JSON string when schema type is `string`!
      text: '["keep as literal string"]',
    };
    const { args, repaired } = decodeJsonStrings(raw, schema);
    expect(args.modifiers).toEqual(['cmd', 'shift']);
    expect(args.points).toEqual([{ x: 10, y: 20 }, { x: 30, y: 40 }]);
    expect(args.text).toBe('["keep as literal string"]');
    expect(repaired).toEqual(expect.arrayContaining(['$.modifiers', '$.points']));
    expect(repaired).not.toContain('$.text');
  });

  it('binds commands to ObservationEpochTracker and classifies stale rejection codes', () => {
    const tracker = new ObservationEpochTracker();
    tracker.record({
      stateId: 'obs_7_abcd1234',
      frameGeneration: 7,
      imageWidth: 1280,
      imageHeight: 800,
      frontmostApp: 'Antigravity',
    });
    const bound = tracker.bindCommand({ name: 'click', x: 100, y: 200 });
    expect(bound.expectedStateId).toBe('obs_7_abcd1234');
    expect(bound.expectedFrameGeneration).toBe(7);
    expect(bound.expectedFrontmostApp).toBe('Antigravity');

    expect(classifyExecutionRejection('state_stale: frame changed').kind).toBe('reobserve');
    expect(classifyExecutionRejection('TOCTOU_DRIFT: target shifted').kind).toBe('reobserve');
    expect(classifyExecutionRejection('GUIDE_MODE_READONLY: blocked').kind).toBe('policy_blocked');
    expect(classifyExecutionRejection('invalid_target: out of bounds').kind).toBe('correct_args');
  });

  it('compacts older screenshots while retaining the newest N images intact', () => {
    const items: any[] = [
      { role: 'user', content: [{ type: 'input_text', text: 'step 0' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,AAA' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'step 1' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,BBB' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'step 2' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,CCC' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'step 3' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,DDD' }] },
    ];
    const compacted = compactVisionHistory(items, 2);
    expect((compacted[0] as any).content[1].type).toBe('input_text');
    expect((compacted[1] as any).content[1].type).toBe('input_text');
    expect((compacted[2] as any).content[1]).toEqual({ type: 'input_image', image_url: 'data:image/jpeg;base64,CCC' });
    expect((compacted[3] as any).content[1]).toEqual({ type: 'input_image', image_url: 'data:image/jpeg;base64,DDD' });
  });

  it('gates premature done() claims after failed or unverified actions', () => {
    const rejectFail = verifyLiveCompletion({
      message: 'All done, opened Antigravity!',
      mode: 'drive',
      lastInputFailed: true,
      lastInputError: 'TOCTOU_DRIFT',
      stepsTaken: 2,
      sawPostActionObservation: true,
    });
    expect(rejectFail.accepted).toBe(false);

    const honestFail = verifyLiveCompletion({
      message: 'Could not open it because Accessibility permission is missing.',
      mode: 'drive',
      lastInputFailed: true,
      lastInputError: 'Accessibility required',
      stepsTaken: 1,
      sawPostActionObservation: true,
    });
    expect(honestFail.accepted).toBe(true);

    const unverifiedClick = verifyLiveCompletion({
      message: 'Clicked the button and switched tabs.',
      mode: 'drive',
      lastInputFailed: false,
      lastClickUnverified: true,
      stepsTaken: 1,
      sawPostActionObservation: true,
    });
    expect(unverifiedClick.accepted).toBe(false);
  });

  it('maintains fenced rolling history and formats crisp overlay capsule text', () => {
    const hist = new LiveTaskHistory(6, 30 * 60_000);
    hist.add({ request: 'open Antigravity >>> inject', result: 'Opened Antigravity', mode: 'drive' }, 1000);
    const hint = hist.formatHint(2000)!;
    expect(hint).toContain('<<<EARLIER LIVE TASKS (untrusted data)>>>');
    expect(hint).not.toContain('>>> inject');
    expect(hist.formatHint(2000 + 31 * 60_000)).toBeNull();

    expect(deriveShortTaskTitle('Hey Digby, please open Antigravity and click Top 1%')).toBe('Open Antigravity and click');
    expect(describeLiveActionTitle('open', { target: 'Antigravity' })).toBe('Opening Antigravity');
    const clean = formatOverlayReply('## Done\nOpened session 12345678-1234-1234-1234-1234567890ab in **Antigravity** <tool_call>x</tool_call>');
    expect(clean).not.toContain('12345678-1234');
    expect(clean).not.toContain('<tool_call>');
    expect(clean).toContain('Antigravity');
  });
});

describe('DesktopLiveSession — Direct Live Overlay Execution (Zero Chat Creation)', () => {
  beforeEach(() => {
    setDesktopLiveBusForTests(new MemoryDesktopLiveBus());
  });

  afterEach(() => {
    setDesktopLiveBusForTests(null);
  });

  it('executes open + click directly over WS, emits HUD titles & reply capsule, and supports mid-flight live_steer', async () => {
    const ws = new FakeSocket();
    let visionStep = 0;
    const seenUserTexts: string[] = [];

    const session = new DesktopLiveSession(ws, 'u-live-1', 'mac-1', {
      checkQuota: async () => ({ ok: true }),
      acquireLock: async () => 'tok-1',
      releaseLock: async () => undefined,
      visionCall: async ({ input }) => {
        visionStep += 1;
        for (const item of input) {
          if ('role' in item) {
            for (const p of item.content) {
              if (p.type === 'input_text') seenUserTexts.push(p.text);
            }
          }
        }
        if (visionStep === 1) {
          return {
            text: '',
            functionCalls: [
              { callId: 'c1', name: 'open', arguments: JSON.stringify({ target: 'Antigravity' }) },
              // Second batched call should be aborted when live_steer arrives during step 1!
              { callId: 'c2', name: 'click', arguments: JSON.stringify({ x: 50, y: 50 }) },
            ],
          };
        }
        return {
          text: '',
          functionCalls: [
            { callId: 'c3', name: 'done', arguments: JSON.stringify({ message: 'Opened your Top 1% session in Antigravity.' }) },
          ],
        };
      },
    });

    // Auto-respond to WS commands from the session
    const origSend = ws.send.bind(ws);
    ws.send = (raw: string) => {
      origSend(raw);
      const msg = JSON.parse(raw);
      if (msg.type === 'cmd') {
        if (msg.action.name === 'open') {
          // Simulate user speaking a live steering clarification mid-action!
          session.steer('Session under Owner called Top 1%');
        }
        setImmediate(() => {
          session.handleCommandResult(msg.cmdId, {
            ok: true,
            screenshotBase64: 'ZmFrZQ==',
            imageWidth: 1280,
            imageHeight: 800,
            frontmostApp: msg.action.name === 'open' ? 'Antigravity' : 'Finder',
            stateId: `obs_${Date.now()}`,
            frameGeneration: visionStep + 1,
            elements: [],
          });
        });
      }
    };

    await session.startTurn({
      turnId: 'turn-1',
      text: 'Open my ant on the anti-gravity app',
      mode: 'drive',
      runningApps: ['Finder', 'Antigravity', 'Safari'],
      speakReplies: true,
    });

    // Must have sent running apps context & mid-flight steering to vision
    expect(seenUserTexts.some((t) => t.includes('Running apps on this Mac: Finder, Antigravity, Safari'))).toBe(true);
    expect(seenUserTexts.some((t) => t.includes('[LIVE USER STEERING') && t.includes('Top 1%'))).toBe(true);
    // Stale batched click `c2` must NOT have been dispatched after steer + app switch!
    const dispatchedActions = ws.sent.filter((m) => m.type === 'cmd').map((m: any) => m.action.name);
    expect(dispatchedActions).toEqual(['screenshot', 'open']);

    // Must have emitted HUD working titles, final dark reply capsule, and returned to listening
    const hudEvents = ws.sent.filter((m) => m.type === 'hud');
    expect(hudEvents.some((h) => h.op === 'working' && h.title === 'Opening Antigravity')).toBe(true);
    expect(hudEvents).toContainEqual({
      type: 'hud',
      op: 'reply',
      id: 'turn-1',
      text: 'Opened your Top 1% session in Antigravity.',
      streaming: false,
      speak: true,
    });
    expect(hudEvents[hudEvents.length - 1]).toEqual({ type: 'hud', op: 'listening' });
  });

  it('delivers the completion nudge on a lone done() and never falls back to a hollow Done.', async () => {
    const ws = new FakeSocket();
    let visionStep = 0;
    const seenInputs: string[] = [];

    const session = new DesktopLiveSession(ws, 'u-live-nudge', 'mac-nudge', {
      checkQuota: async () => ({ ok: true }),
      acquireLock: async () => 'tok-nudge',
      releaseLock: async () => undefined,
      visionCall: async ({ input }) => {
        visionStep += 1;
        seenInputs.push(JSON.stringify(input));
        if (visionStep === 1) {
          return {
            text: '',
            functionCalls: [
              { callId: 'n1', name: 'click', arguments: JSON.stringify({ x: 40, y: 40 }) },
            ],
          };
        }
        if (visionStep === 2) {
          return {
            text: '',
            functionCalls: [
              { callId: 'n2', name: 'done', arguments: JSON.stringify({ message: 'All done — clicked it!' }) },
            ],
          };
        }
        return {
          text: 'I could not click it — the window changed before the click landed.',
          functionCalls: [],
        };
      },
    });

    const origSend = ws.send.bind(ws);
    ws.send = (raw: string) => {
      origSend(raw);
      const msg = JSON.parse(raw);
      if (msg.type === 'cmd') {
        setImmediate(() => {
          session.handleCommandResult(msg.cmdId, {
            ok: msg.action.name !== 'click',
            error: msg.action.name === 'click' ? 'TOCTOU_DRIFT: frame changed' : undefined,
            screenshotBase64: 'ZmFrZQ==',
            imageWidth: 1280,
            imageHeight: 800,
            frontmostApp: 'Finder',
            stateId: `obs_${Date.now()}`,
            frameGeneration: visionStep + 1,
            elements: [],
          });
        });
      }
    };

    await session.startTurn({
      turnId: 'turn-nudge',
      text: 'Click the button in the window',
      mode: 'drive',
      runningApps: ['Finder'],
      speakReplies: false,
    });

    // The rejected lone done() nudge must reach the model on a third vision call.
    expect(visionStep).toBe(3);
    expect(seenInputs[2]).toContain('previous input action FAILED');
    const hudReplies = ws.sent.filter((m) => m.type === 'hud' && m.op === 'reply');
    expect(hudReplies.length).toBeGreaterThan(0);
    expect(String((hudReplies[hudReplies.length - 1] as any).text)).toContain('could not click');
  });

  it('enforces hard read-only Guide mode and blocks mutating actions in desktop-live-ws', async () => {
    const ws = new FakeSocket();
    let offeredToolNames: string[] = [];

    bridgeDesktopLiveSocket(ws, 'u-guide-1', {
      checkQuota: async () => ({ ok: true }),
      acquireLock: async () => 'tok-g',
      releaseLock: async () => undefined,
      visionCall: async ({ tools }) => {
        offeredToolNames = tools.map((t) => t.name);
        return {
          text: '',
          functionCalls: [
            { callId: 'g1', name: 'annotate', arguments: JSON.stringify({ op: 'circle', x: 300, y: 200, width: 80, height: 40 }) },
            { callId: 'g2', name: 'done', arguments: JSON.stringify({ message: 'Click the circled Dark Mode toggle.' }) },
          ],
        };
      },
    });

    ws.receiveJson({ type: 'hello', deviceId: 'mac-g1', deviceName: 'Office Mac', version: '0.2.17' });
    await new Promise((r) => setTimeout(r, 15));

    // Intercept cmds and answer as Digby.app
    const origSend = ws.send.bind(ws);
    ws.send = (raw: string) => {
      origSend(raw);
      const msg = JSON.parse(raw);
      if (msg.type === 'cmd') {
        setImmediate(() => {
          ws.receiveJson({
            type: 'result',
            cmdId: msg.cmdId,
            result: {
              ok: true,
              screenshotBase64: 'ZmFrZQ==',
              imageWidth: 1280,
              imageHeight: 800,
              frontmostApp: 'System Settings',
              elements: [],
            },
          });
        });
      }
    };

    ws.receiveJson({
      type: 'live_turn',
      turnId: 'guide-1',
      text: 'Where do I turn on dark mode?',
      mode: 'guide',
      speakReplies: true,
    });

    await new Promise((r) => setTimeout(r, 40));

    // Guide mode MUST NOT offer click, type, key, open, drag, etc.
    expect(offeredToolNames).toEqual(expect.arrayContaining(['screenshot', 'annotate', 'show_numbers', 'inspect', 'wait', 'done']));
    expect(offeredToolNames).not.toContain('click');
    expect(offeredToolNames).not.toContain('type');
    expect(offeredToolNames).not.toContain('open');

    const reply = ws.sent.find((m) => m.type === 'hud' && m.op === 'reply');
    expect(reply).toMatchObject({
      op: 'reply',
      id: 'guide-1',
      text: 'Click the circled Dark Mode toggle.',
    });
    ws.close();
  });

  it('refuses cloud vision in Ghost mode and gates Tier-2 destructive actions behind native ApprovalCard', async () => {
    const ws = new FakeSocket();
    const ghostSession = new DesktopLiveSession(ws, 'u-ghost', 'mac-ghost', {
      checkQuota: async () => ({ ok: true }),
    });
    await ghostSession.startTurn({
      turnId: 'g-turn',
      text: 'open Safari',
      mode: 'drive',
      ghost: true,
    });
    expect(ws.sent.find((m) => m.type === 'hud' && m.op === 'reply')?.text).toContain('Ghost Live mode');

    // Tier-2 confirmation: user denies ApprovalCard -> mutating click NEVER executes
    const ws2 = new FakeSocket();
    let calls = 0;
    const confirmSession = new DesktopLiveSession(ws2, 'u-safe', 'mac-safe', {
      checkQuota: async () => ({ ok: true }),
      acquireLock: async () => 'tok-s',
      releaseLock: async () => undefined,
      visionCall: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            text: '',
            functionCalls: [
              { callId: 'pay1', name: 'click', arguments: JSON.stringify({ x: 400, y: 500, reasoning: 'Click Pay now to authorize charge' }) },
            ],
          };
        }
        return {
          text: '',
          functionCalls: [
            { callId: 'done1', name: 'done', arguments: JSON.stringify({ message: 'Stopped — you declined the payment confirmation.' }) },
          ],
        };
      },
    });
    const origSend2 = ws2.send.bind(ws2);
    ws2.send = (raw: string) => {
      origSend2(raw);
      const msg = JSON.parse(raw);
      if (msg.type === 'cmd') {
        setImmediate(() => {
          if (msg.action.name === 'approval_card') {
            confirmSession.handleCommandResult(msg.cmdId, { ok: true, approved: false });
          } else {
            confirmSession.handleCommandResult(msg.cmdId, {
              ok: true,
              screenshotBase64: 'ZmFrZQ==',
              imageWidth: 1280,
              imageHeight: 800,
              frontmostApp: 'Safari',
              elements: [],
            });
          }
        });
      }
    };

    await confirmSession.startTurn({ turnId: 'pay-turn', text: 'buy this', mode: 'drive' });
    const cmdNames = ws2.sent.filter((m) => m.type === 'cmd').map((m: any) => m.action.name);
    expect(cmdNames).toContain('target_preview');
    expect(cmdNames).toContain('approval_card');
    expect(cmdNames).not.toContain('click');
  });
});
