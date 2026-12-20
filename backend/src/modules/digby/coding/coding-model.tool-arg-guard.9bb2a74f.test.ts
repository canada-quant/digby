/**
 * REPLAY — ticket 9bb2a74f: the RUNAWAY TOOL-CALL ARGUMENT guard.
 *
 * THE INCIDENT THIS PINS (prod 2026-12-08, serving build 2a09e8d0, session
 * 9b5c983f / run dd520bab, built-in kimi-k3): the model degenerated mid-turn
 * and streamed 5 352 982 bytes of malformed `update_plan` JSON across 68 149
 * argument fragments. The stream was TOKEN-LIVE the whole time, so:
 *   - the token-idle stall watchdog never fired (every tool_calls delta resets it —
 *     pinned by coding-model.stall-watchdog.test.ts);
 *   - looksReasoningLoop / looksRepetitive read `reasoning` / `content` only;
 *   - nothing bounded the accumulated `tool_calls[].function.arguments`.
 * The worker sat at currentStep 0 with no receipt for 63–69 minutes until
 * `finish=length` finally ended the stream (18/18 EXECUTION STALL rows that
 * day; 4/4 runs kimi-k3, 31–69 min each).
 *
 * The guard under test (coding-model.ts, ticket 9bb2a74f) is UNCONDITIONAL —
 * not `stallMs`-gated, because coding-session turns carry no streamStallMs and
 * the incident class is token-live anyway. On a trip it destroys the stream and
 * ends the turn with `finishReason: 'repetition'` — the agent loop's EXISTING
 * bounded nudge-and-retry lane (agent.ts, MAX_REPETITION_RETRIES = 2) drops the
 * garbage tool calls without dispatching or recording them and re-requests the
 * turn (the same lane the reasoning-loop twin feeds).
 *
 * These tests drive the SHIPPED `runModelTurn` over synthetic SSE byte streams
 * shaped like the incident, so they pin the cut the platform actually makes —
 * not a helper in isolation.
 */
import { EventEmitter } from 'events';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
// Fully mocked (never requireActual): the real service imports config/database →
// config/env, which process.exit(1)s under jest (see coding-model.efdb3d31.discriminator.test.ts).
const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: {
    TOOL_CALL_FINALIZE: 'tool_call_finalize',
    TOOL_ARG_RUNAWAY_GUARD: 'tool_arg_runaway_guard',
  },
}));
jest.mock('../../crossmodel/model-endpoints/model-endpoints.service', () => ({ resolveRegistryModel: jest.fn() }));

import axios from 'axios';
import logger from '../../../utils/logger';
import {
  runModelTurn,
  looksToolArgLoop,
  toolArgCeilingFor,
  toolArgLimits,
  TOOL_ARG_MAX_BYTES_DEFAULT,
  TOOL_ARG_SMALL_MAX_BYTES_DEFAULT,
  TOOL_ARG_REPEAT_CHECK_EVERY_CHARS,
  TOOL_ARG_REPEAT_WINDOW_CHARS,
  type ProviderConfig,
} from './coding-model';

const mockPost = (axios as any).post as jest.Mock;
const mockWarn = (logger as any).warn as jest.Mock;

// The incident seat: a BUILT-IN kimi-k3 coding-session provider (no spec — the
// built-in path, exactly the 18/18 stall population).
const KIMI: ProviderConfig = { url: 'https://api.moonshot.test/v1/chat/completions', apiKey: 'k', model: 'kimi-k3', label: 'Moonshot direct', extra: {} };

/** A synchronous fake SSE body: write() emits 'data' at once; destroy(err) emits 'error' then 'close' like a Readable. */
class FakeStream extends EventEmitter {
  destroyed = false;
  destroyedWith: unknown = undefined;
  write(s: string) { if (!this.destroyed) this.emit('data', Buffer.from(s)); }
  end() { this.emit('end'); this.emit('close'); }
  destroy(err?: Error) {
    if (this.destroyed) return;
    this.destroyed = true;
    this.destroyedWith = err;
    if (err) this.emit('error', err);
    this.emit('close');
  }
}

/** One SSE data line carrying a tool_calls argument fragment (index 0, optional name). */
const tcFrag = (args: string, name?: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, ...(name ? { id: 'call_0' } : {}), function: { ...(name ? { name } : {}), arguments: args } }] } }] })}\n\n`;

const done = () => 'data: [DONE]\n\n';

let stream: FakeStream;
let socket: { setTimeout: jest.Mock };

beforeEach(() => {
  jest.clearAllMocks();
  stream = new FakeStream();
  socket = { setTimeout: jest.fn() };
  mockPost.mockReset().mockResolvedValue({ data: stream, request: { socket } });
});
afterEach(() => {
  delete process.env.TOOL_ARG_RUNAWAY_GUARD_DISABLED;
  delete process.env.TOOL_ARG_MAX_BYTES;
  delete process.env.TOOL_ARG_SMALL_MAX_BYTES;
});

/** Start a turn and let the awaited axios.post settle so the stream listeners are attached. */
async function start(opts?: { stallMs?: number }, timeoutMs = 290_000) {
  const settled: { value?: any; error?: any; done: boolean } = { done: false };
  const p = runModelTurn(KIMI, [{ role: 'user', content: 'fix the guard' }], undefined, {}, timeoutMs, undefined, opts)
    .then((v) => { settled.value = v; settled.done = true; }, (e) => { settled.error = e; settled.done = true; });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return { p, settled };
}

/** The incident's degenerate unit: ~100 chars of update_plan JSON the model re-emits forever. */
const LOOP_UNIT = '"steps":[{"text":"Fix the guard in coding-model.ts","status":"pending"},{"text":"Verify the cut","statu';

/** Unique-content generator for NON-repeating large payloads (the false-positive class). */
function uniqueBlock(from: number, chars: number): string {
  const parts: string[] = [];
  let n = from, total = 0;
  while (total < chars) {
    const line = `"line ${n}: ${'x'.repeat(60)}",\n`;
    parts.push(line); total += line.length; n += 1;
  }
  return parts.join('').slice(0, chars);
}

describe('runModelTurn — runaway tool-call argument guard (ticket 9bb2a74f)', () => {
  it('REPLAY 9b5c983f: a repeating update_plan argument stream is cut at the FIRST repetition probe (≈2k chars, not 5.35 MB / 63 min), the stream destroyed, the turn resolved as repetition', async () => {
    const { p, settled } = await start();
    // The incident shape: name fragment first, then the same unit re-emitted fragment after fragment.
    stream.write(tcFrag('{"goal":"Fix the guard","', 'update_plan'));
    let written = 0;
    while (!settled.done && written < 200) { stream.write(tcFrag(LOOP_UNIT)); written += 1; }
    await p;
    expect(settled.error).toBeUndefined();
    expect(settled.value.finishReason).toBe('repetition');
    expect(stream.destroyed).toBe(true);
    // Cut WELL under the 128 KB update_plan ceiling — at the first probe window.
    const argsLen = (settled.value.toolCalls?.[0]?.arguments ?? '').length;
    expect(argsLen).toBeGreaterThan(0);
    expect(argsLen).toBeLessThan(TOOL_ARG_REPEAT_CHECK_EVERY_CHARS + LOOP_UNIT.length * 4);
    // The diagnostic names the guard and the ticket.
    const warnMsg = mockWarn.mock.calls.map((c: any[]) => String(c[0])).find((m: string) => m.includes('RUNAWAY-ARG-GUARD'));
    expect(warnMsg).toBeTruthy();
    expect(warnMsg).toContain('update_plan');
    expect(warnMsg).toContain('9bb2a74f');
    expect(warnMsg).toContain('argument repetition');
    // Durable row: the cut, the reason, the tool.
    const guardRow = mockRecordLoopMetric.mock.calls.find((c: any[]) => c[0]?.kind === 'tool_arg_runaway_guard');
    expect(guardRow).toBeTruthy();
    expect(guardRow?.[0]?.meta).toMatchObject({ seam: 'tool_arg_runaway_guard', state: 'cut', reason: 'repetition', tool: 'update_plan', slot: 0 });
  });

  it('the guard is UNCONDITIONAL — it cuts with stallMs set too, and leaves NO dangling timers (the stall interval is cleared by the cut)', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-08T00:55:00.000Z') });
    try {
      const { p, settled } = await start({ stallMs: 60_000 });
      expect(socket.setTimeout).toHaveBeenCalledWith(0); // watchdog owns idleness, as pinned by the stall-watchdog suite
      stream.write(tcFrag('{"goal":"g","', 'update_plan'));
      let written = 0;
      while (!settled.done && written < 200) { stream.write(tcFrag(LOOP_UNIT)); written += 1; }
      await p;
      expect(settled.value.finishReason).toBe('repetition');
      expect(stream.destroyed).toBe(true);
      // No dangling timers: advancing far past any watchdog window must not change the settled turn.
      const timersBefore = jest.getTimerCount();
      jest.advanceTimersByTime(10 * 60_000);
      expect(settled.value.finishReason).toBe('repetition');
      expect(settled.error).toBeUndefined();
      expect(jest.getTimerCount()).toBe(timersBefore);
      expect(timersBefore).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('CEILING (non-repeating garbage): a unique update_plan payload past the 128 KB small-tool ceiling is cut at the ceiling and resolved as repetition', async () => {
    const { p, settled } = await start();
    stream.write(tcFrag('{"steps":[{"text":"', 'update_plan'));
    // Unique content: never byte-repeats, so ONLY the ceiling can trip.
    const CHUNK = 4_096;
    for (let i = 0; i < 40 && !settled.done; i++) stream.write(tcFrag(uniqueBlock(i * CHUNK, CHUNK)));
    await p;
    expect(settled.value.finishReason).toBe('repetition');
    expect(stream.destroyed).toBe(true);
    const argsLen = (settled.value.toolCalls?.[0]?.arguments ?? '').length;
    expect(argsLen).toBeGreaterThanOrEqual(TOOL_ARG_SMALL_MAX_BYTES_DEFAULT);
    expect(argsLen).toBeLessThan(TOOL_ARG_SMALL_MAX_BYTES_DEFAULT + 2 * CHUNK); // cut on the first fragment past the ceiling
    const guardRow = mockRecordLoopMetric.mock.calls.find((c: any[]) => c[0]?.kind === 'tool_arg_runaway_guard');
    expect(guardRow?.[0]?.meta).toMatchObject({ reason: 'ceiling', tool: 'update_plan', ceiling: TOOL_ARG_SMALL_MAX_BYTES_DEFAULT });
  });

  it('CEILING (general tools): a unique payload past the env-tuned general ceiling is cut — the ops knob works (TOOL_ARG_MAX_BYTES)', async () => {
    process.env.TOOL_ARG_MAX_BYTES = String(8_192); // tuned down for speed; the general ceiling path is what is under test
    const { p, settled } = await start();
    stream.write(tcFrag('{"content":"', 'write_file'));
    const CHUNK = 2_048;
    for (let i = 0; i < 12 && !settled.done; i++) stream.write(tcFrag(uniqueBlock(i * CHUNK, CHUNK)));
    await p;
    expect(settled.value.finishReason).toBe('repetition');
    const argsLen = (settled.value.toolCalls?.[0]?.arguments ?? '').length;
    expect(argsLen).toBeGreaterThanOrEqual(8_192);
    expect(argsLen).toBeLessThan(8_192 + 2 * CHUNK);
    const guardRow = mockRecordLoopMetric.mock.calls.find((c: any[]) => c[0]?.kind === 'tool_arg_runaway_guard');
    expect(guardRow?.[0]?.meta).toMatchObject({ reason: 'ceiling', tool: 'write_file', ceiling: 8_192 });
  });

  it('KILL SWITCH: TOOL_ARG_RUNAWAY_GUARD_DISABLED=1 restores the unguarded path exactly — the same runaway stream assembles to completion', async () => {
    process.env.TOOL_ARG_RUNAWAY_GUARD_DISABLED = '1';
    const { p, settled } = await start();
    const firstFrag = '{"goal":"g","';
    stream.write(tcFrag(firstFrag, 'update_plan'));
    for (let i = 0; i < 60; i++) stream.write(tcFrag(LOOP_UNIT));
    stream.write(done());
    stream.end();
    await p;
    expect(settled.error).toBeUndefined();
    expect(settled.value.finishReason).toBeNull(); // the stream ended on OUR terms, not the guard's
    expect(stream.destroyed).toBe(false);
    // No guard row, no guard warn — the disabled path emits NOTHING of its own.
    expect(mockRecordLoopMetric.mock.calls.find((c: any[]) => c[0]?.kind === 'tool_arg_runaway_guard')).toBeUndefined();
    expect(mockWarn.mock.calls.map((c: any[]) => String(c[0])).find((m: string) => m.includes('RUNAWAY-ARG-GUARD'))).toBeUndefined();
    // And the payload assembled to exactly what was written.
    const total = firstFrag.length + LOOP_UNIT.length * 60;
    expect((settled.value.toolCalls[0].arguments ?? '').length).toBe(total);
  });

  describe('FALSE-POSITIVE regression — legitimate large tool-call payloads are NEVER cut', () => {
    it('a padding-run update_canvas payload (the a63a0c1f live shape) streams to completion uncut even at size', async () => {
      // The regression that reshaped the guard: the a63a0c1f suite's legitimate
      // update_canvas content is 'x'.repeat(2048); scaled up, repetition alone must
      // never cut a CONTENT tool — only the hard ceiling bounds it.
      const { p, settled } = await start();
      stream.write(tcFrag('{"canvasId":"cv1","content":"', 'update_canvas'));
      const PAD = 'x'.repeat(100_000);
      const CHUNK = 4_096;
      for (let i = 0; i * CHUNK < PAD.length && !settled.done; i++) {
        stream.write(tcFrag(PAD.slice(i * CHUNK, (i + 1) * CHUNK)));
      }
      stream.write(tcFrag('"}'));
      stream.write(done());
      stream.end();
      await p;
      expect(settled.error).toBeUndefined();
      expect(settled.value.finishReason).toBeNull();
      expect(mockWarn.mock.calls.map((c: any[]) => String(c[0])).find((m: string) => m.includes('RUNAWAY-ARG-GUARD'))).toBeUndefined();
    });

    it('a 400 KB unique update_canvas payload (the largest legitimate single-call argument) streams to completion uncut', async () => {
      const { p, settled } = await start();
      stream.write(tcFrag('{"content":"', 'update_canvas'));
      const TOTAL = 400_000, CHUNK = 4_096;
      for (let i = 0; i * CHUNK < TOTAL && !settled.done; i++) {
        const take = Math.min(CHUNK, TOTAL - i * CHUNK);
        stream.write(tcFrag(uniqueBlock(i * CHUNK, take)));
      }
      stream.write(done());
      stream.end();
      await p;
      expect(settled.error).toBeUndefined();
      expect(settled.value.finishReason).toBeNull();
      expect(stream.destroyed).toBe(false);
      expect(settled.value.toolCalls[0].name).toBe('update_canvas');
      expect(settled.value.toolCalls[0].arguments.length).toBe('{"content":"'.length + TOTAL);
      expect(mockRecordLoopMetric.mock.calls.find((c: any[]) => c[0]?.kind === 'tool_arg_runaway_guard')).toBeUndefined();
    });

    it('a write_file payload with repeated JSON keys / indentation but unique values streams to completion uncut', async () => {
      const { p, settled } = await start();
      stream.write(tcFrag('{"path":"src/big.json","content":"', 'write_file'));
      // JSON array rows: same KEYS and indentation every row, unique VALUES — the classic
      // "legitimately repetitive structure" shape the ticket warns about.
      const rows: string[] = [];
      for (let i = 0; i < 2_600; i++) rows.push(`        {"id": ${i}, "name": "row ${i}", "tags": ["a", "b"]},\n`);
      const body = rows.join('');
      const CHUNK = 4_096;
      for (let i = 0; i * CHUNK < body.length && !settled.done; i++) {
        stream.write(tcFrag(body.slice(i * CHUNK, (i + 1) * CHUNK)));
      }
      stream.write(done());
      stream.end();
      await p;
      expect(settled.error).toBeUndefined();
      expect(settled.value.finishReason).toBeNull();
      expect(settled.value.toolCalls[0].arguments.length).toBe('{"path":"src/big.json","content":"'.length + body.length);
      expect(mockWarn.mock.calls.map((c: any[]) => String(c[0])).find((m: string) => m.includes('RUNAWAY-ARG-GUARD'))).toBeUndefined();
    });

    it('an apply_patch payload with deep repeated indentation and repeated hunk scaffolding streams to completion uncut', async () => {
      const { p, settled } = await start();
      stream.write(tcFrag('{"edits":[{"path":"a.ts","old_string":"', 'apply_patch'));
      const lines: string[] = [];
      for (let i = 0; i < 1_800; i++) lines.push(`                    "key ${i}": "value ${i} line with unique index ${i}",\n`);
      const body = lines.join('');
      const CHUNK = 4_096;
      for (let i = 0; i * CHUNK < body.length && !settled.done; i++) {
        stream.write(tcFrag(body.slice(i * CHUNK, (i + 1) * CHUNK)));
      }
      stream.write(done());
      stream.end();
      await p;
      expect(settled.error).toBeUndefined();
      expect(settled.value.finishReason).toBeNull();
      expect(mockRecordLoopMetric.mock.calls.find((c: any[]) => c[0]?.kind === 'tool_arg_runaway_guard')).toBeUndefined();
    });

    it('tracks repetition probe watermarks per slot so a large parallel slot 0 never starves slot 1 repetition detection', async () => {
      const { p, settled } = await start();
      const slotFrag = (index: number, args: string, name?: string) =>
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index, ...(name ? { id: `call_${index}`, type: 'function', function: { name, arguments: args } } : { function: { arguments: args } }) }] } }],
        })}\n\n`;
      // Slot 0 advances its own update_plan watermark to ~12 KB first (unique items, not repeating)
      stream.write(slotFrag(0, '{"items":[', 'update_plan'));
      for (let i = 0; i < 60 && !settled.done; i++) {
        stream.write(slotFrag(0, `{"id":"step-${i}","title":"unique step ${i} ${'a'.repeat(160)}"},`));
      }
      // Slot 1 starts a small-schema repeating loop (far below slot 0's ~12 KB watermark).
      // Per-slot watermarks probe slot 1 promptly at ~1–3 KB and cut immediately.
      stream.write(slotFrag(1, '{"items":[', 'update_plan'));
      let slot1Chars = '{"items":['.length;
      for (let i = 0; i < 50 && !settled.done; i++) {
        stream.write(slotFrag(1, LOOP_UNIT));
        slot1Chars += LOOP_UNIT.length;
      }
      stream.end();
      await p;
      expect(settled.value.finishReason).toBe('repetition');
      expect(stream.destroyed).toBe(true);
      expect(slot1Chars).toBeLessThan(6_000);
    });
  });
});

describe('looksToolArgLoop / ceilings (pure, ticket 9bb2a74f)', () => {
  it('does not fire on a padding-shaped unit (the a63a0c1f live payload class): no JSON/code delimiter ⇒ never a loop', () => {
    // Regression pin: the a63a0c1f suite streams a legitimate update_canvas whose
    // content is 'x'.repeat(2048). The original guard cut it as repetition — the
    // exact false-positive class this detector now structurally excludes.
    expect(looksToolArgLoop('{"content":"' + 'x'.repeat(2_500) + '"}')).toBe(false);
    expect(looksToolArgLoop('---'.repeat(3_000))).toBe(false);
    expect(looksToolArgLoop('    '.repeat(3_000))).toBe(false);
  });
  it('fires on the incident shape: a ~100-char unit repeated in the tail window', () => {
    expect(looksToolArgLoop(LOOP_UNIT.repeat(250))).toBe(true);
  });
  it('does not fire on a payload too short to judge (mirrors looksReasoningLoop guards)', () => {
    expect(looksToolArgLoop(LOOP_UNIT)).toBe(false);
    expect(looksToolArgLoop(LOOP_UNIT.repeat(3))).toBe(false); // tail exists but cannot appear 6× in 200-char-window arithmetic
  });
  it('does not fire on unique content at 400 KB (update_canvas worst case)', () => {
    expect(looksToolArgLoop(uniqueBlock(0, 400_000))).toBe(false);
  });
  it('does not fire on JSON-key-repetitive unique-value rows', () => {
    const rows: string[] = [];
    for (let i = 0; i < 2_600; i++) rows.push(`        {"id": ${i}, "name": "row ${i}", "tags": ["a", "b"]},\n`);
    expect(looksToolArgLoop(rows.join(''))).toBe(false);
  });
  it('toolArgCeilingFor: update_plan gets the small ceiling; unnamed/other tools the general one', () => {
    expect(toolArgCeilingFor('update_plan', 1, 2)).toBe(2);
    expect(toolArgCeilingFor('update_canvas', 1, 2)).toBe(1);
    expect(toolArgCeilingFor('write_file', 1, 2)).toBe(1);
    expect(toolArgCeilingFor('', 1, 2)).toBe(1); // name fragment not yet arrived — generous ceiling
  });
  it('toolArgLimits: defaults; env tuning; kill switch yields Infinity + disabled', () => {
    expect(toolArgLimits({})).toEqual({ general: TOOL_ARG_MAX_BYTES_DEFAULT, small: TOOL_ARG_SMALL_MAX_BYTES_DEFAULT, disabled: false });
    expect(toolArgLimits({ TOOL_ARG_MAX_BYTES: '4096', TOOL_ARG_SMALL_MAX_BYTES: '2048' })).toEqual({ general: 4096, small: 2048, disabled: false });
    expect(toolArgLimits({ TOOL_ARG_MAX_BYTES: 'NaN', TOOL_ARG_SMALL_MAX_BYTES: '-5' }).general).toBe(TOOL_ARG_MAX_BYTES_DEFAULT);
    expect(toolArgLimits({ TOOL_ARG_RUNAWAY_GUARD_DISABLED: '1' })).toEqual({ general: Infinity, small: Infinity, disabled: true });
  });
  it('the repetition window arithmetic: the probe unit is 200 chars and the window 24 000 (mirrors the reasoning twin)', () => {
    // 6× a 200-char STRUCTURED unit inside the window is the trip bar — 5× is not
    // (mirrors REASONING_REPEAT_MIN_OCCURRENCES; the unit must carry JSON delimiters).
    const unit = '{"k":"' + 'u'.repeat(193) + '"}';
    expect(looksToolArgLoop(unit.repeat(6))).toBe(true);
    expect(looksToolArgLoop(unit.repeat(5) + 'z'.repeat(200))).toBe(false);
    expect(TOOL_ARG_REPEAT_WINDOW_CHARS).toBe(24_000);
  });
});
