/**
 * INPUT BUDGET GUARD — the pre-send measurement of a provider request
 * (input-budget.ts). Every over-budget case asserts its premise (the payload
 * really exceeded the allowance, i.e. it would have been sent as-is before) and
 * the ceiling after the guard, so a guard that stops bounding fails here.
 */
import {
  enforceInputBudget, resolveInputBudget, seatInputWindow, estimateTokens, messagesTokens, toolsTokens,
  clipHeadTail, toolShedRank, INPUT_BUDGET_CHARS_PER_TOKEN, type ResolvedInputBudget,
} from './input-budget';

const system = (text: string) => ({ role: 'system', content: text });
const user = (text: string) => ({ role: 'user', content: text });
const assistant = (text: string) => ({ role: 'assistant', content: text });
const bigTool = (name: string, n = 1) => ({
  type: 'function',
  function: {
    name,
    description: `Tool ${n} — ${'x'.repeat(600)}`,
    parameters: { type: 'object', properties: { q: { type: 'string', description: 'y'.repeat(400) } } },
  },
});
const names = (tools: any[] | undefined) => (tools ?? []).map((t: any) => t.function.name);
const exact = (inputTokens: number): ResolvedInputBudget => ({ inputTokens, windowTokens: inputTokens, outputReserveTokens: 0 });

describe('token estimate', () => {
  it('ASCII at INPUT_BUDGET_CHARS_PER_TOKEN chars/token', () => {
    expect(estimateTokens('a'.repeat(400))).toBe(Math.ceil(400 / INPUT_BUDGET_CHARS_PER_TOKEN));
  });
  it('a CJK run at ~1 token per char — never under-counts a Unicode prompt', () => {
    const cjk = '中文查询'.repeat(100);
    expect(estimateTokens(cjk)).toBe(400);
  });
  it('image parts at a fixed tile budget, not their URL length; tool-call arguments counted', () => {
    expect(messagesTokens([{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }])).toBeGreaterThan(1_200);
    expect(messagesTokens([{ role: 'assistant', content: null, tool_calls: [{ function: { name: 'x', arguments: JSON.stringify({ q: 'z'.repeat(4_000) }) } }] }])).toBeGreaterThan(1_000);
  });
  it('tool schemas are measured', () => {
    expect(toolsTokens([bigTool('a'), bigTool('b')])).toBeGreaterThan(500);
    expect(toolsTokens(undefined)).toBe(0);
  });
});

describe('seatInputWindow — only a KNOWN window counts', () => {
  it('no stated window and nothing learned → undefined (never a default floor)', () => {
    expect(seatInputWindow({})).toBeUndefined();
    expect(seatInputWindow({ contextWindowTokens: 0 })).toBeUndefined();
  });
  it('a stated window carries its source', () => {
    expect(seatInputWindow({ contextWindowTokens: 32_768, contextWindowSource: 'probed' })).toEqual({ tokens: 32_768, measured: false, source: 'probed' });
    expect(seatInputWindow({ contextWindowTokens: 200_000, contextWindowSource: 'vendor' })).toEqual({ tokens: 200_000, measured: false, source: 'vendor' });
  });
  it('a window the provider NAMED in a rejection wins when smaller, and is marked measured', () => {
    expect(seatInputWindow({ contextWindowTokens: 131_072, contextWindowSource: 'declared' }, 32_768)).toEqual({ tokens: 32_768, measured: true, source: 'provider_error' });
    expect(seatInputWindow({}, 65_536)).toEqual({ tokens: 65_536, measured: true, source: 'provider_error' });
    expect(seatInputWindow({ contextWindowTokens: 32_768, contextWindowSource: 'declared' }, 131_072)?.tokens).toBe(32_768);
  });
});

describe('resolveInputBudget', () => {
  it('window − 5 % margin − output reserve (8 %, clamped 4k..64k)', () => {
    expect(resolveInputBudget({ tokens: 100_000, measured: false })).toEqual({ inputTokens: 100_000 - 5_000 - 8_000, windowTokens: 100_000, outputReserveTokens: 8_000 });
    expect(resolveInputBudget({ tokens: 10_000, measured: false }).outputReserveTokens).toBe(4_096);
    expect(resolveInputBudget({ tokens: 2_000_000, measured: false }).outputReserveTokens).toBe(65_536);
  });
  it('a measured window holds the tighter 2 % margin', () => {
    expect(resolveInputBudget({ tokens: 100_000, measured: true }).inputTokens)
      .toBeGreaterThan(resolveInputBudget({ tokens: 100_000, measured: false }).inputTokens);
  });
});

describe('tool shed ranking', () => {
  it('appended extras before connector writes before connector reads; pinned core never in the first pass', () => {
    expect(toolShedRank({ function: { name: 'finish_run' } })).toBe(5);
    expect(toolShedRank({ function: { name: 'gmail_send_email' } })).toBe(4);
    expect(toolShedRank({ function: { name: 'gmail_search' } })).toBe(3);
    expect(toolShedRank({ function: { name: 'read_file' } })).toBe(-1);
    // Model-facing spellings rank as the pinned internal tool they are.
    expect(toolShedRank({ function: { name: 'triage_ticket' } })).toBe(-1);
    expect(toolShedRank({ function: { name: 'save_supervisor_state' } })).toBe(-1);
  });
});

describe('enforceInputBudget', () => {
  it('under budget: the SAME references come back (byte-identical request)', () => {
    const messages = [system('short'), user('hello')];
    const tools = [bigTool('a')];
    const r = enforceInputBudget(messages, tools, resolveInputBudget({ tokens: 200_000, measured: false }));
    expect(r.changed).toBe(false);
    expect(r.messages).toBe(messages);
    expect(r.tools).toBe(tools);
  });

  it('a fresh chat whose composed system context alone overflows is clipped; the request survives', () => {
    const messages = [system('You are an assistant. ' + 'Doctrine. '.repeat(40_000)), user('What did we decide about the pricing page?')];
    const budget = resolveInputBudget({ tokens: 100_000, measured: false });
    expect(messagesTokens(messages)).toBeGreaterThan(budget.inputTokens); // premise
    const r = enforceInputBudget(messages, undefined, budget);
    expect(r.afterTokens).toBeLessThanOrEqual(budget.inputTokens);
    expect(r.overBudget).toBe(false);
    expect(String(r.messages.find((m) => m.role === 'system')?.content)).toContain('clipped');
    expect(r.messages[r.messages.length - 1].content).toContain('pricing page');
  });

  it('a long chat sheds its OLDEST history; the newest turns and the current request survive', () => {
    const messages: any[] = [system('sys')];
    for (let i = 0; i < 40; i += 1) { messages.push(user(`question ${i} ${'q'.repeat(2_000)}`)); messages.push(assistant(`answer ${i} ${'a'.repeat(2_000)}`)); }
    messages.push(user('and finally: what is the price?'));
    const budget = resolveInputBudget({ tokens: 60_000, measured: false });
    expect(messagesTokens(messages)).toBeGreaterThan(budget.inputTokens);
    const r = enforceInputBudget(messages, undefined, budget);
    expect(r.afterTokens).toBeLessThanOrEqual(budget.inputTokens);
    expect(r.shedReasons).toEqual(['history']);
    const kept = r.messages.map((m) => String(m.content ?? '')).join('\n');
    expect(kept).toContain('and finally: what is the price?');
    expect(kept).toContain('answer 39');
    expect(kept).not.toContain('question 0 ');
    expect(r.messages[0]).toEqual(system('sys'));
  });

  it('tool schemas are SHED before any conversation, cheapest tier first, stopping once it fits', () => {
    const core = ['read_file', 'run_command', 'update_plan'].map((n, i) => bigTool(n, i));
    const extras = ['finish_run', 'consult_frontier_council'].map((n, i) => bigTool(n, 10 + i));
    const writes = [0, 1, 2].map((i) => bigTool(`gmail_send_${i}`, 20 + i));
    const reads = [0, 1, 2].map((i) => bigTool(`gmail_search_${i}`, 30 + i));
    // Extras placed mid-list: array position is not priority.
    const tools = [core[0], extras[0], ...reads, core[1], ...writes, extras[1], core[2]];
    const messages = [system('sys'), user('older'), assistant('older answer'), user('q')];
    // Room for the messages, the core and the connector READS — only extras and writes must go.
    const room = messagesTokens(messages) + toolsTokens([...core, ...reads]);
    const r = enforceInputBudget(messages, tools, exact(room));
    expect(r.shedReasons).toEqual(['tools']);
    expect(r.droppedMessages).toBe(0); // conversation untouched
    expect(names(r.tools)).toEqual(['read_file', 'gmail_search_0', 'gmail_search_1', 'gmail_search_2', 'run_command', 'update_plan']);
    expect(r.afterTokens).toBeLessThanOrEqual(room);
  });

  it('the pinned core is shed only as the last resort, after clipping; a list that cannot fit at all goes', () => {
    const tools = [{ type: 'function', function: { name: 'read_file', description: 'x'.repeat(30_000), parameters: { type: 'object', properties: {} } } }];
    const messages = [system('sys'), user('hi')];
    const budget = resolveInputBudget({ tokens: 8_000, measured: false });
    expect(toolsTokens(tools)).toBeGreaterThan(budget.inputTokens); // premise: one schema exceeds the allowance
    const r = enforceInputBudget(messages, tools, budget);
    expect(r.tools).toBeUndefined();
    expect(r.shedReasons).toEqual(['core_tools']);
    expect(r.afterTokens).toBeLessThanOrEqual(budget.inputTokens);
  });

  it('an oversized attachment on the current request is BOUNDED; the ask survives verbatim', () => {
    const messages = [system('sys'), { role: 'user', content: [{ type: 'text', text: 'summarise this log' }, { type: 'text', text: 'E'.repeat(300_000) }] }];
    const budget = resolveInputBudget({ tokens: 20_000, measured: false });
    expect(messagesTokens(messages)).toBeGreaterThan(budget.inputTokens);
    const r = enforceInputBudget(messages, undefined, budget);
    expect(r.afterTokens).toBeLessThanOrEqual(budget.inputTokens);
    const sent = JSON.stringify(r.messages);
    expect(sent).toContain('summarise this log');
    expect(sent).toContain('EEEEEEEE');
    expect(sent).not.toContain('E'.repeat(300_000));
  });

  it('never breaks a tool-call / tool-result pair while dropping history — and really sheds', () => {
    const messages: any[] = [system('sys'), user('do the task ' + 'q'.repeat(2_000))];
    for (let i = 0; i < 10; i += 1) {
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read', arguments: '{}' } }, { id: `d${i}`, type: 'function', function: { name: 'grep', arguments: '{}' } }] });
      messages.push({ role: 'tool', tool_call_id: `c${i}`, content: 'r'.repeat(6_000) });
      messages.push({ role: 'tool', tool_call_id: `d${i}`, content: 's'.repeat(6_000) });
    }
    const budget = resolveInputBudget({ tokens: 20_000, measured: false });
    expect(messagesTokens(messages)).toBeGreaterThan(budget.inputTokens);
    const r = enforceInputBudget(messages, undefined, budget);
    expect(r.droppedMessages).toBeGreaterThan(0);
    expect(r.afterTokens).toBeLessThanOrEqual(budget.inputTokens);
    const callIds = new Set<string>();
    const resultIds = new Set<string>();
    for (const m of r.messages) {
      if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) callIds.add(String(c.id));
      if (m.role === 'tool') resultIds.add(String(m.tool_call_id));
    }
    for (const id of resultIds) expect(callIds.has(id)).toBe(true);
    for (const id of callIds) expect(resultIds.has(id)).toBe(true);
    // The task (the only user turn) survives, and the NEWEST pair is the one kept.
    expect(r.messages[1].content).toContain('do the task');
    expect(callIds.has('c9')).toBe(true);
    expect(callIds.has('c0')).toBe(false);
  });

  it('a payload with no clip / drop / tool surface is REPORTED over budget, never silently "fixed"', () => {
    const imgs = Array.from({ length: 40 }, () => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }));
    const messages = [system('sys'), { role: 'user', content: [{ type: 'text', text: 'describe' }, ...imgs] }];
    const r = enforceInputBudget(messages, undefined, resolveInputBudget({ tokens: 16_000, measured: false }));
    expect(r.overBudget).toBe(true);
    expect(r.messages.some((m) => m.role === 'user')).toBe(true);
  });

  it('inputs are never mutated', () => {
    const messages = [system('s'.repeat(200_000)), user('go')];
    const tools = [bigTool('gmail_send_x')];
    const snapshot = JSON.stringify({ messages, tools });
    enforceInputBudget(messages, tools, resolveInputBudget({ tokens: 8_000, measured: false }));
    expect(JSON.stringify({ messages, tools })).toBe(snapshot);
  });

  it('accounting is incremental: a 4,000-message transcript is bounded in one pass, quickly', () => {
    const messages: any[] = [system('sys'), user('task')];
    for (let i = 0; i < 2_000; i += 1) {
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'read', arguments: '{}' } }] });
      messages.push({ role: 'tool', tool_call_id: `t${i}`, content: 'x'.repeat(2_000) });
    }
    const budget = resolveInputBudget({ tokens: 50_000, measured: false });
    const t0 = Date.now();
    const r = enforceInputBudget(messages, undefined, budget);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.afterTokens).toBeLessThanOrEqual(budget.inputTokens);
    expect(r.afterTokens).toBe(messagesTokens(r.messages)); // the running total is exact
  });
});

describe('clipHeadTail', () => {
  it('keeps head and tail and names the cut; short text untouched', () => {
    const out = clipHeadTail('A'.repeat(1_000) + 'Z'.repeat(1_000), 800);
    expect(out).toContain('clipped');
    expect(out.startsWith('A')).toBe(true);
    expect(out.endsWith('Z')).toBe(true);
    expect(clipHeadTail('short', 800)).toBe('short');
  });
});
