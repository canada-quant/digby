/**
 * view/disclosure-scrub — a non-admin user never reads which models,
 * endpoints, seats or providers Digby runs on (owner 2026-11-24: "we never
 * want the user to know the models being used or endpoints or anything
 * architecture wise … the goal is to feel digby is an app and its all one
 * unified framework").
 *
 * The first test is the owner's own report, byte for byte.
 */
import {
  USER_ERROR_LINE,
  USER_FAILURE_LINE,
  USER_STATUS_LINE,
  leaksArchitecture,
  scrubErrorMessage,
  scrubStatusLine,
  scrubUserFacingText,
  stripMachineryKeys,
} from './disclosure-scrub';
import { minimalEvent, minimalMessages, minimalParts, minimalText } from './minimal-view';

const REPORTED = '⚠︎ SEAT FAILOVER: the model moonshot-plan (custom endpoint) (moonshot-plan:k3.1-pro) is rate-limited (its plan quota is spent — the provider itself stamped when the window resets) — this run starts on glm-5.3; moonshot-plan (custom endpoint) is retried once the cooldown lapses.';
const ANSWER = 'Last verified 8 days ago it was all green — let me probe the live box right now before I answer.';

/** Nothing in a string a user reads may name the machinery. */
const expectClean = (text: string) => {
  expect(text).not.toMatch(/moonshot|glm|kimi|deepseek|qwen|k3\.1|custom endpoint|SEAT FAILOVER|plan quota|cooldown|provider|API_KEY|LiteLLM|vLLM/i);
};

describe('the reported leak — "⚠︎ SEAT FAILOVER … this run starts on glm-5.3"', () => {
  it('is removed from the stored answer parts a minimal viewer receives; the answer itself stays', () => {
    const parts = minimalParts([
      { type: 'text', text: REPORTED },
      { type: 'text', text: ANSWER },
      { type: 'tool_call', name: 'browser_task', args: { task: 'check the box' } },
    ]) as any[];
    expect(parts.map(p => p.type)).toEqual(['text', 'tool_call']);
    expect(parts[0].text).toBe(ANSWER);
    expectClean(JSON.stringify(parts));
  });

  it('is removed from a stored row whose CONTENT carries the notice above the answer', () => {
    const rows = minimalMessages([
      { id: 'u', role: 'user', content: 'is it working now ?' },
      { id: 'a', role: 'assistant', content: `${REPORTED}\n\n${ANSWER}`, parts: [{ type: 'text', text: REPORTED }, { type: 'text', text: ANSWER }] },
    ]) as any[];
    expect(rows[1].content).toBe(ANSWER);
    expectClean(JSON.stringify(rows));
  });

  it('is removed from the coding `complete` event (finalText + parts)', () => {
    const out = minimalEvent('complete', { finalText: `${REPORTED}\n\n${ANSWER}`, parts: [{ type: 'text', text: REPORTED }, { type: 'text', text: ANSWER }], model: 'glm-5.3' })!;
    expect(out.data.finalText).toBe(ANSWER);
    expectClean(JSON.stringify(out));
  });

  it('its live twin — the operator progress line — becomes the generic status line', () => {
    const out = minimalEvent('progress', { stage: 'seat-fallback', message: 'Coding seat moonshot-plan (custom endpoint) is rate-limited (a spent plan quota — the provider itself stamped the reset; it is not retried until then) — starting on glm-5.3; moonshot-plan (custom endpoint) is retried after 21:40Z' })!;
    expect(out.data).toEqual({ stage: 'seat-fallback', message: USER_STATUS_LINE });
  });
});

describe('scrubUserFacingText — shapes the HARNESS writes, never the words of an answer', () => {
  it('drops every ⚠︎ notice of the family (non-terminal: the run carried on)', () => {
    for (const notice of [
      REPORTED,
      "⚠︎ SEAT FAILOVER: the model kimi-k3 (kimi-k3) is unusable — tool list too long — so this run uses glm-5.3 (the admin's custom fallback).",
      '⚠︎ SEAT FAILOVER: the coding model llm-exampleorg (llm-exampleorg:glm-5.3) kept failing transiently (HTTP 502) through every backoff retry — continuing THIS run on glm-5.3; the swap is telemetered (seat_fallback).',
      '⚠︎ PROVIDER CONTENT FILTER: the model kimi-k3 (kimi-k3) refused this request (provider said: high risk) — no retry of the same seat; this run uses glm-5.3.',
      '⚠︎ The coding model kept degenerating into a repeated line; the run was stopped.',
    ]) {
      expect(scrubUserFacingText(`${notice}\n\nHere is the answer.`)).toBe('Here is the answer.');
    }
  });

  it('REPLACES a 🛑 failure notice with one plain sentence — the user is never left with an empty bubble', () => {
    for (const notice of [
      '🛑 PROVIDER BILLING OUTAGE: the model provider rejected this turn because the account is suspended for insufficient balance — retries cannot help; the OWNER must recharge the provider account. Provider said: insufficient balance',
      '🛑 MODEL ENDPOINT REJECTED THE REQUEST SHAPE (HTTP 400): the seat\'s endpoint (llm-exampleorg:glm-5.3) cannot serve this request as sent — usually tool calling is not enabled on the server (vLLM: --enable-auto-tool-choice).',
      '🛑 MODEL REJECTED THE MESSAGE ORDER (HTTP 400): the endpoint serving llm-exampleorg:qwen requires every system message to come BEFORE the first user turn.',
      '🛑 PROVIDER CONTENT FILTER: the model provider of kimi-k3 refused this request again (after a seat failover).',
    ]) {
      const out = scrubUserFacingText(notice);
      expect(out).toBe(USER_FAILURE_LINE);
      expectClean(out);
    }
    // With real work before it, the work stays and the plain sentence follows.
    expect(scrubUserFacingText('I updated the two files.\n\n🛑 PROVIDER BILLING OUTAGE: the model provider rejected this turn.')).toBe(`I updated the two files.\n\n${USER_FAILURE_LINE}`);
  });

  it('replaces the OPERATOR terminal note and an operator-worded abort detail; keeps the plain user note', () => {
    expect(scrubUserFacingText('The model kept rejecting the request (HTTP 429, transcript ~48k chars vs ~100k context budget, 3 backoff-and-retry attempts exhausted). Seat failover was kimi-k3 / glm-5.3.')).toBe(USER_FAILURE_LINE);
    expect(scrubUserFacingText('Sorry — I couldn\'t get an answer out this time: This instance cannot run the lead "Digby" seat: its model "kimi-k3" needs the MOONSHOT_API_KEY environment variable. Fix it in Account → Admin → Endpoints → Model roles.')).toBe(USER_FAILURE_LINE);
    const plain = 'Sorry — I couldn\'t get an answer out this time: the run stopped before it could finish. Please try again.';
    expect(scrubUserFacingText(plain)).toBe(plain);
  });

  it('drops a "seat X unusable … running on Y" line from a status card and keeps the rest of the card', () => {
    const card = 'Project status\n- 3 sessions running\n⚠︎ Lead seat llm-exampleorg:kimi-k3 unusable: 400 tool list too long — running on glm-5.3 since 2026-11-24 20:10Z (retried after 2026-11-24 20:40Z)\n- 2 goals active';
    expect(scrubUserFacingText(card)).toBe('Project status\n- 3 sessions running\n- 2 goals active');
  });

  it('drops a cross-check reflection block (it names a second model\'s diagnosis)', () => {
    expect(scrubUserFacingText('Tests still fail.\n\n[CROSS-CHECK REFLECTION — independent second-model diagnosis]\nThe mock is wrong.')).toBe('Tests still fail.');
  });

  it('NEVER touches an answer\'s own prose — a user may ask about models, limits or warnings', () => {
    for (const prose of [
      'ChatGPT and Gemini both support function calling; GLM-5.3 does too.',
      'Your API key is rate-limited by the provider — the quota resets hourly, so add a fallback endpoint.',
      '⚠️ IMPORTANT NOTE: back up the database first.',
      '🛑 DO NOT RUN THIS in production.',
      '⚠️ WARNING: mixing bleach and ammonia is dangerous.',
      'The back seat was unusable after the spill.',
      'Seat failover is a pattern where a standby takes over.',
    ]) {
      expect(scrubUserFacingText(prose)).toBe(prose);
    }
  });

  it('is BYTE-PRESERVING for what it keeps — an answer\'s code block is never re-indented or collapsed', () => {
    const code = 'Here is the fix:\n\n```python\ndef f(x):\n    if x:\n        return 1\n\n\n    return 2\n```\n\n   Indented closing note.\n';
    // No notice shape at all → the very same string back.
    expect(scrubUserFacingText(code)).toBe(code);
    // A notice in front: only the notice (and its separator) goes; every byte after it is intact.
    expect(scrubUserFacingText(`${REPORTED}\n\n${code}`)).toBe(code);
    // A notice in the middle: the paragraphs around it keep their own spacing.
    expect(scrubUserFacingText(`First.\n\n\n${REPORTED}\n\n    indented line\n`)).toBe('First.\n\n    indented line\n');
  });

  it('is idempotent and leaves empty input alone', () => {
    const once = scrubUserFacingText(`${REPORTED}\n\n🛑 PROVIDER BILLING OUTAGE: x`);
    expect(scrubUserFacingText(once)).toBe(once);
    expect(scrubUserFacingText('')).toBe('');
  });
});

describe('leaksArchitecture / scrubStatusLine — harness-authored lines only', () => {
  it('flags operator lines', () => {
    for (const line of [
      "Tool list trimmed to api-optimize-moonshot-kimi-k3's 128-tool limit",
      'Independent review by deepseek-flash done',
      'Provider hiccup (HTTP 429) — backing off',
      'The coding-plan key for moonshot-plan hit its quota',
      'Ghost mode — answering on the private endpoint (ghost:qwen3)',
      'lead seat is cooling down',
    ]) {
      expect(leaksArchitecture(line)).toBe(true);
      expect(scrubStatusLine(line)).toBe(USER_STATUS_LINE);
    }
  });
  it('an internal role name in a status line reads as Digby — to a user there is one assistant', () => {
    expect(scrubStatusLine('Double Checker is going through what it found…')).toBe('Digby is going through what it found…');
    expect(scrubStatusLine('Triple Checker is looking over the output')).toBe('Digby is looking over the output');
    expect(scrubStatusLine('The Helper is reading 3 sources…')).toBe('Digby is reading 3 sources…');
  });
  it("keeps Digby's own status voice and a Kids status line, and never judges the user's own quoted query", () => {
    for (const line of [
      'Digby is thinking it through…',
      'Hit a snag — switching to a backup…',
      'Digby is searching for "openai api pricing rate limit"…',
      'Digby is reading 4 sources…',
      'Zooming through the dinosaur books!',
      '',
    ]) {
      expect(scrubStatusLine(line)).toBe(line);
    }
  });
});

describe('scrubErrorMessage', () => {
  it('replaces a raw failure string', () => {
    expect(scrubErrorMessage('This instance cannot run the lead "Digby" seat: its model "kimi-k3" needs the MOONSHOT_API_KEY environment variable')).toBe(USER_ERROR_LINE);
    expect(scrubErrorMessage('429 {"error":{"message":"rate limit reached for moonshot-v1"}}')).toBe(USER_ERROR_LINE);
    expect(scrubErrorMessage(undefined)).toBe(USER_ERROR_LINE);
  });
  it('keeps an error that was written for the user (it carries a code) unless it names a model', () => {
    const quota = 'Daily deep research limit reached (5/5). Resets at midnight UTC.';
    expect(scrubErrorMessage(quota, { coded: true })).toBe(quota);
    const slow = 'Too many requests — the rate limit for this account was reached, try again in a minute.';
    expect(scrubErrorMessage(slow, { coded: true })).toBe(slow);
    expect(scrubErrorMessage('kimi-k3 is unavailable', { coded: true })).toBe(USER_ERROR_LINE);
  });
});

describe('minimalEvent — nothing on the wire names the machinery', () => {
  it('error: the raw message is replaced, a coded one kept, model keys dropped', () => {
    expect(minimalEvent('error', { message: 'its model "kimi-k3" needs the MOONSHOT_API_KEY environment variable', model: 'kimi-k3' })!.data).toEqual({ message: USER_ERROR_LINE });
    expect(minimalEvent('error', { message: 'Daily deep research limit reached (5/5). Resets at midnight UTC.', code: 'RATE_LIMIT_DEEP_RESEARCH' })!.data).toEqual({ message: 'Daily deep research limit reached (5/5). Resets at midnight UTC.', code: 'RATE_LIMIT_DEEP_RESEARCH' });
  });
  it('routing: the level only — never the model that routed the turn or its reasoning', () => {
    expect(minimalEvent('routing', { level: 'thinking', reason: 'decision gate: jev-1.13.0 (confidence 0.91; heuristic said thinking)', backend: 'jev', source: 'gate', confidence: 0.91, reasonKey: 'default_ensemble' })!.data).toEqual({ level: 'thinking', reasonKey: 'default_ensemble' });
  });
  it('progress: a plain line and its key pass; plugin / isolation stages stay dropped', () => {
    expect(minimalEvent('progress', { message: 'Digby is thinking it through…', key: 'thinking' })!.data).toEqual({ message: 'Digby is thinking it through…', key: 'thinking' });
    expect(minimalEvent('progress', { stage: 'plugins', message: 'x' })).toBeNull();
  });
  it('agent-activity: an inter-agent note is not a row label, and a vendor persona reads as Digby', () => {
    const note = minimalEvent('agent-activity', { kind: 'tool', label: 'Double Checker', detail: '→ double_checker: the lead missed the 2025 figure', model: 'deepseek-flash' })!;
    // …and to a user there is ONE assistant: the internal role names read as Digby,
    // while `concurrent: true` preserves the opaque parallel-seat framing hint so the
    // client never splits mid-word / mid-canvas lead prose across a checker's tool call.
    expect(note.data).toEqual({ kind: 'tool', label: 'Digby', concurrent: true });
    const done = minimalEvent('agent-activity', { kind: 'tool_done', label: 'Double Checker', name: 'search_memory', size: 120 })!;
    expect(done.data).toEqual({ kind: 'tool_done', label: 'Digby', concurrent: true, name: 'search_memory', size: 120 });
    expect(minimalEvent('agent-activity', { kind: 'status', label: 'Triple Checker' })!.data.label).toBe('Digby');
    expect(minimalEvent('agent-activity', { kind: 'status', label: 'Gemini consult' })!.data.label).toBe('Digby');
    const leadTool = minimalEvent('agent-activity', { kind: 'tool', label: 'Digby', detail: 'weather in Victoria' })!;
    expect(leadTool.data.detail).toBe('weather in Victoria');
    expect(leadTool.data.concurrent).toBeUndefined();
  });
  it('an event type with no rule of its own still loses every model-naming key', () => {
    expect(minimalEvent('some_future_event', { ok: true, model: 'glm-5.3', nested: { leadModel: 'kimi-k3', keep: 1 }, list: [{ modelUsed: 'x', v: 2 }] })!.data).toEqual({ ok: true, nested: { keep: 1 }, list: [{ v: 2 }] });
    // …and a generic key that is NOT a model stays (an OAuth provider on a connect card).
    expect(minimalEvent('connect_card', { provider: 'google', decision: 'allow' })!.data).toEqual({ provider: 'google', decision: 'allow' });
  });
  it('init: model labels go with the model fields', () => {
    expect(minimalEvent('init', { mode: 'open_source', webSearch: true, model: 'glm-5.3', modelLabels: { 'glm-5.3': 'GLM' }, background: true })!.data).toEqual({ mode: 'open_source', webSearch: true, background: true });
  });
});

describe('stored metadata', () => {
  it('opaque model keys, a level-only routing record, no decision / spend / provider fields', () => {
    const rows = minimalMessages([
      { id: 'u', role: 'user', content: 'hi' },
      {
        id: 'a', role: 'assistant', content: 'hello',
        metadata: {
          models: { 'kimi-k3': { webSearchUsed: true, response: 'x' }, 'deepseek-flash': { webSearchUsed: false }, qwen_kid: { webSearchUsed: true } },
          routing: { level: 'thinking', backend: 'jev', reason: 'decision gate: …' },
          routingSource: 'gate',
          providerError: { status: 402, kind: 'billing' },
          depth: { plan: { lane: 'standard' }, decision: { backend: 'jev', backendSpec: 'exampleorg-litellm:exampleaccel-laya' }, spentUsd: 0.04 },
          check: { state: 'checked', draftsAgree: { agreed: true, decision: { backend: 'jev', modelId: 'jev-1.13.0' } } },
          ux: { effortArm: 'high', ttftMs: 900 },
        },
      },
    ]) as any[];
    expect(rows[1].metadata).toEqual({
      models: { m1: { webSearchUsed: true }, m2: { webSearchUsed: false }, kid: { webSearchUsed: true } },
      routing: { level: 'thinking' },
      depth: { plan: { lane: 'standard' } },
      check: { state: 'checked', draftsAgree: { agreed: true } },
      ux: { ttftMs: 900 },
    });
  });
});

describe('stripMachineryKeys', () => {
  it('is bounded, array-safe and leaves primitives alone', () => {
    expect(stripMachineryKeys(null)).toBeNull();
    expect(stripMachineryKeys('glm-5.3')).toBe('glm-5.3');
    expect(stripMachineryKeys([{ model: 'a', x: 1 }])).toEqual([{ x: 1 }]);
    expect(stripMachineryKeys({ models: { a: 1 }, x: 1 }, new Set(['models']))).toEqual({ models: { a: 1 }, x: 1 });
  });
});

describe('minimalText keeps working for the chrome it already knew', () => {
  it('still withholds a guard-replaced final and still strips harness notes', () => {
    expect(minimalText('[HARNESS EVIDENCE GUARD — replaced] …')).toBe('This update was withdrawn.');
    expect(minimalText('Done.\n\n⏳ HARNESS NOTE: the model provider\'s rate limit ended this run')).toBe('Done.');
  });
});
