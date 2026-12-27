/**
 * Ticket 167ae985 — browser-agent open-weight degenerate loop hardening.
 *
 * Pins:
 *  1. reasoningLeakTurns is tracked separately from degenerateTurns: a single
 *     reasoning-style turn followed by a degenerate turn logs strike 1 at info
 *     (never promoted to strike 2 warn).
 *  2. isDegenerate does NOT false-trip on structured markdown tables, checklists,
 *     or repeated short field values ("Status: Not available", "| Field | Value |"),
 *     while genuine repetition walls still trip cleanly.
 *  3. After strike 1 (degenerateTurns === 1), a concise recovery steer is injected
 *     and the recovery turn tightens maxTokens (4096) & temperature (0.2).
 *  4. buildSystemPrompt includes the 1-line no-verbose-prose-on-tool-turns directive.
 *  5. Control-flow fix: a clean terminal `done` call keeps stopReason='done' and
 *     is never overwritten to 'degenerate'.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  stripThink: (s: string | null | undefined) => {
    const text = s || '';
    const m = text.match(/^\s*<think>([\s\S]*?)<\/think>\s*([\s\S]*)$/);
    if (m) return m[2].trim();
    if (/^\s*<think>/.test(text)) return '';
    return text;
  },
}));
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(),
}));

import logger from '../../../utils/logger';
import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { isDegenerate, runBrowserAgentSession } from './glm-loop';

const DEGENERATE_MONOLOGUE = 'Let me check the next button on this form carefully now. '.repeat(12);
const REASONING_LEAK =
  '(Go.) (Act.) (Now.) (Proceed.) (Emit.) Planning pass 1: I need to emit the tool call for get_content now and let me re-read the DOM fields before I proceed to the next block.';

const mkLocalDriver = () => ({
  kind: 'local' as const,
  isAvailable: jest.fn(async () => true),
  execute: jest.fn(async (action: any) => ({
    ok: true,
    driver: 'local',
    action: action.name,
    url: action.url || 'https://example.com/list',
    content: 'Directory loaded cleanly.',
  })),
  close: jest.fn(async () => {}),
});

const toolTurn = (id: string, name: string, args: any, content = '') => ({
  content,
  tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('167ae985 — isDegenerate structured markdown tolerance', () => {
  it('passes structured markdown tables and repeated short field values across varied records', () => {
    const structured = [
      '### Vendor 1: Alpha Photonics',
      '| Field | Value |',
      '| --- | --- |',
      '- Status: Not available',
      '- Website: https://alpha-photonics.example',
      '- Location: Victoria, BC — custom optical sensors and laser interferometers.',
      '',
      '### Vendor 2: Boreal Robotics',
      '| Field | Value |',
      '| --- | --- |',
      '- Status: Not available',
      '- Website: https://boreal-robotics.example',
      '- Location: Vancouver, BC — autonomous marine inspection drones.',
      '',
      '### Vendor 3: Cascade Materials',
      '| Field | Value |',
      '| --- | --- |',
      '- Status: Not available',
      '- Website: https://cascade-materials.example',
      '- Location: Calgary, AB — solid-state battery electrolytes and separators.',
      '',
      '### Vendor 4: Delta Acoustics',
      '| Field | Value |',
      '| --- | --- |',
      '- Status: Not available',
      '- Website: https://delta-acoustics.example',
      '- Location: Montreal, QC — underwater sonar array signal processing.',
    ].join('\n');
    expect(structured.length).toBeGreaterThan(400);
    expect(isDegenerate(structured)).toBe(false);
  });

  it('still flags a pure wall of repeated short field rows', () => {
    const wall = Array(30).fill('- Status: Not available').join('\n');
    expect(wall.length).toBeGreaterThan(400);
    expect(isDegenerate(wall)).toBe(true);
  });
});

describe('167ae985 — separated counters, recovery steer, tightened recovery step, and clean done stopReason', () => {
  it('a reasoning-leak turn followed by a degenerate turn does NOT promote degenerate to strike 2 warn, and injects recovery steer + tightened maxTokens/temperature', async () => {
    const driver = mkLocalDriver();
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver,
      kind: 'local',
      reason: 'driving local browser',
    });

    (glmChat as jest.Mock)
      .mockResolvedValueOnce(toolTurn('t1', 'navigate', { url: 'https://example.com/list' }, REASONING_LEAK))
      .mockResolvedValueOnce(toolTurn('t2', 'get_content', { format: 'text' }, DEGENERATE_MONOLOGUE))
      .mockResolvedValueOnce(toolTurn('t3', 'done', { message: 'Directory shows 4 active vendors.' }));

    const r = await runBrowserAgentSession({
      userId: 'u1',
      message: 'check the vendor directory',
      maxSteps: 6,
      deadlineMs: 120_000,
      sendEvent: () => {},
    } as any);

    expect(r.finalResponse).toBe('Directory shows 4 active vendors.');
    expect(r.stageTiming?.stopReason).toBe('done');
    expect((logger.warn as jest.Mock)).not.toHaveBeenCalled();

    // System prompt carries the 1-line concise tool-calling directive
    const sysPrompt = (glmChat as jest.Mock).mock.calls[0][0].messages[0].content as string;
    expect(sysPrompt).toContain('no verbose assistant prose narration');

    // Step 2 (after reasoning leak) and Step 3 (after degenerate strike 1) tighten maxTokens & temperature
    const recoveryCall = (glmChat as jest.Mock).mock.calls[2][0];
    expect(recoveryCall.reasoningEffort).toBe('low');
    expect(recoveryCall.maxTokens).toBe(4096);
    expect(recoveryCall.temperature).toBe(0.2);
    const toolMsgs = recoveryCall.messages.filter((m: any) => m.role === 'tool');
    expect(toolMsgs.some((m: any) => String(m.content).includes('HARNESS NOTE'))).toBe(true);
  });

  it('clean terminal done call on strike 2 keeps stopReason="done" instead of overwriting to "degenerate"', async () => {
    const driver = mkLocalDriver();
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver,
      kind: 'local',
      reason: 'driving local browser',
    });

    (glmChat as jest.Mock)
      .mockResolvedValueOnce(toolTurn('t1', 'navigate', { url: 'https://example.com/list' }, DEGENERATE_MONOLOGUE))
      .mockResolvedValueOnce(toolTurn('t2', 'done', { message: 'Clean final findings from directory.' }, DEGENERATE_MONOLOGUE));

    const r = await runBrowserAgentSession({
      userId: 'u1',
      message: 'check the vendor directory',
      maxSteps: 6,
      deadlineMs: 120_000,
      sendEvent: () => {},
    } as any);

    expect(r.finalResponse).toBe('Clean final findings from directory.');
    expect(r.stageTiming?.stopReason).toBe('done');
    expect(glmChat).toHaveBeenCalledTimes(2); // no unnecessary wrap-up
  });
});
