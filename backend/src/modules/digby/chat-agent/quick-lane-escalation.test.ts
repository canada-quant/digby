import {
  evaluateQuickLaneEscalation,
  hasReplayUnsafeToolCall,
  resolveQuickEscalationTarget,
} from './quick-lane-escalation';

describe('evaluateQuickLaneEscalation', () => {
  it('never escalates when a replay-unsafe side-effect tool has already fired', () => {
    expect(evaluateQuickLaneEscalation({
      finalText: 'I could not find the quote. A deeper look is one tap away.',
      parts: [{ type: 'tool_call', name: 'send_telegram', args: { text: 'hi' } }],
      webCapRefused: 1,
      explicitEscalationRequested: true,
      replayUnsafeToolFired: true,
    })).toEqual({ escalate: false });
  });

  it('escalates immediately on explicit escalation request or Quick web-cap refusal', () => {
    expect(evaluateQuickLaneEscalation({
      finalText: 'Partial answer',
      parts: [],
      webCapRefused: 0,
      explicitEscalationRequested: true,
      replayUnsafeToolFired: false,
    })).toEqual({ escalate: true, reason: 'explicit_escalate' });

    expect(evaluateQuickLaneEscalation({
      finalText: 'Here is what the first search showed.',
      parts: [{ type: 'tool_call', name: 'search_engine', args: { query: 'q' } }],
      webCapRefused: 1,
      replayUnsafeToolFired: false,
    })).toEqual({ escalate: true, reason: 'web_cap_exhausted' });
  });

  it('escalates a Quick-lane shrug after unproductive/thin web receipts', () => {
    expect(evaluateQuickLaneEscalation({
      finalText: "I couldn't pin down the exact quote from this quick search. A deeper look is one tap away (\"Dig deeper\").",
      parts: [
        { type: 'tool_call', name: 'search_engine', args: { query: 'quote' } },
        { type: 'tool_result', name: 'search_engine', result: '{"organic":[]}' },
      ],
      webCapRefused: 0,
      replayUnsafeToolFired: false,
    })).toEqual({ escalate: true, reason: 'unproductive_retrieval_shrug' });

    expect(evaluateQuickLaneEscalation({
      finalText: "Je n'ai pas pu vérifier l'horaire exact à partir de cette recherche rapide.",
      parts: [
        { type: 'tool_call', name: 'scrape_as_markdown', args: { url: 'https://example.test' } },
        { type: 'tool_result', name: 'scrape_as_markdown', result: 'HTTP 403 Forbidden' },
      ],
      webCapRefused: 0,
      replayUnsafeToolFired: false,
    })).toEqual({ escalate: true, reason: 'unproductive_retrieval_shrug' });
  });

  it('does NOT escalate a complete verified Quick-lane answer', () => {
    expect(evaluateQuickLaneEscalation({
      finalText: 'The next sailing departs at 9:00 PM and arrives at 10:35 PM (source: Ferry Schedule).',
      parts: [
        { type: 'tool_call', name: 'search_engine', args: { query: 'ferry timetable' } },
        { type: 'tool_result', name: 'search_engine', result: '{"organic":[{"title":"Ferry Schedule","snippet":"Last sailing 9:00 PM daily arriving 10:35 PM."}]}' + ' '.repeat(200) },
      ],
      webCapRefused: 0,
      replayUnsafeToolFired: false,
    })).toEqual({ escalate: false });
  });

  it('hasReplayUnsafeToolCall distinguishes read-only tools from side-effect/write tools', () => {
    expect(hasReplayUnsafeToolCall([
      { type: 'tool_call', name: 'search_engine' },
      { type: 'tool_call', name: 'scrape_as_markdown' },
      { type: 'tool_call', name: 'search_memory' },
    ])).toBe(false);
    expect(hasReplayUnsafeToolCall([
      { type: 'tool_call', name: 'search_engine' },
      { type: 'tool_call', name: 'send_telegram' },
    ])).toBe(true);
    expect(hasReplayUnsafeToolCall([
      { type: 'tool_call', name: 'create_canvas' },
    ])).toBe(true);
  });

  it('hasReplayUnsafeToolCall catches <connector>_<verb>_<noun> write tools while keeping read-only connector tools safe', () => {
    for (const writeTool of [
      'gmail_send_email',
      'slack_post_message',
      'calendar_create_event',
      'discord_send_message',
      'discord_send_dm',
      'github_create_pull_request',
      'asana_create_task',
      'mcp_linear_create_issue',
      'mcp_jira_post_comment',
    ]) {
      expect(hasReplayUnsafeToolCall([{ type: 'tool_call', name: writeTool }])).toBe(true);
    }
    for (const readTool of [
      'gmail_search_messages',
      'slack_get_reply_thread',
      'get_post_details',
      'read_reply',
      'list_send_history',
      'x_get_post_metrics',
    ]) {
      expect(hasReplayUnsafeToolCall([{ type: 'tool_call', name: readTool }])).toBe(false);
    }
  });

  it('does NOT escalate honest non-web refusals (0 web calls and 0 webCapRefused)', () => {
    expect(evaluateQuickLaneEscalation({
      finalText: "I cannot access your private bank account balance — you'll need to visit the official website or your banking app to check it.",
      parts: [],
      webCapRefused: 0,
      replayUnsafeToolFired: false,
    })).toEqual({ escalate: false });
  });

  it('does NOT escalate cited substantive partial web answers even with a minor caveat or a secondary 403 scrape', () => {
    const productivePayload = 'Verified release summary from primary source. '.repeat(10);
    expect(evaluateQuickLaneEscalation({
      finalText: "According to the [Bank of Canada](https://www.bankofcanada.ca/rates) the overnight rate is 2.75% and [StatCan](https://www.statcan.gc.ca/cpi) reports headline CPI at 2.1%. I couldn't confirm the exact afternoon 5-year bond yield, but the policy rate and CPI numbers are directly verified.",
      parts: [
        { type: 'tool_call', name: 'web_pipe', args: { query: 'Bank of Canada rate CPI' } },
        { type: 'tool_result', name: 'web_pipe', result: productivePayload },
      ],
      webCapRefused: 0,
      replayUnsafeToolFired: false,
    })).toEqual({ escalate: false });

    const richBody = 'Primary central bank policy data from [Bank of Canada](https://www.bankofcanada.ca/rates) shows all key series clearly verified. '.repeat(8);
    expect(evaluateQuickLaneEscalation({
      finalText: `${richBody} I couldn't access one secondary commentary article due to a paywall, though the primary central bank data is complete above.`,
      parts: [
        { type: 'tool_call', name: 'web_pipe', args: { query: 'Bank of Canada rates' } },
        { type: 'tool_result', name: 'web_pipe', result: productivePayload },
        { type: 'tool_call', name: 'scrape_as_markdown', args: { url: 'https://paywall.example.test/op-ed' } },
        { type: 'tool_result', name: 'scrape_as_markdown', result: '403 Forbidden' },
      ],
      webCapRefused: 0,
      replayUnsafeToolFired: false,
    })).toEqual({ escalate: false });
  });
});

describe('resolveQuickEscalationTarget', () => {
  const BUILTINS = ['kimi-k3', 'deepseek-flash', 'glm-5.3'] as const;

  it('accepts seatOrchestrator even when it equals quickModel (in-place Quick→Lead profile upgrade)', async () => {
    const unservableReason = jest.fn(async () => null);
    const target = await resolveQuickEscalationTarget({
      quickModel: 'gateway-primary:fast-model-a',
      seatOrchestrator: 'gateway-primary:fast-model-a',
      orchestratorCustomFallback: 'gateway-backup:fast-model-b',
      builtinFallbackOrder: BUILTINS,
      unservableReason,
    });
    expect(target).toBe('gateway-primary:fast-model-a');
    // Never falls through to custom fallback or built-ins when primary Lead is servable
    expect(unservableReason).toHaveBeenCalledTimes(1);
    expect(unservableReason).toHaveBeenCalledWith('gateway-primary:fast-model-a');
  });

  it('falls through to orchestratorCustomFallback only when seatOrchestrator is unservable or missing', async () => {
    const unservableReason = jest.fn(async (spec: string) =>
      spec === 'gateway-primary:fast-model-a' ? 'endpoint disabled' : null,
    );
    const target = await resolveQuickEscalationTarget({
      quickModel: 'gateway-primary:fast-model-a',
      seatOrchestrator: 'gateway-primary:fast-model-a',
      orchestratorCustomFallback: 'gateway-backup:fast-model-b',
      builtinFallbackOrder: BUILTINS,
      unservableReason,
    });
    expect(target).toBe('gateway-backup:fast-model-b');
    expect(unservableReason).toHaveBeenNthCalledWith(1, 'gateway-primary:fast-model-a');
    expect(unservableReason).toHaveBeenNthCalledWith(2, 'gateway-backup:fast-model-b');

    // Missing seatOrchestrator falls through directly to custom fallback
    unservableReason.mockClear();
    const targetNoLead = await resolveQuickEscalationTarget({
      quickModel: 'gateway-primary:quick-model',
      seatOrchestrator: '',
      orchestratorCustomFallback: 'gateway-backup:fast-model-b',
      builtinFallbackOrder: BUILTINS,
      unservableReason,
    });
    expect(targetNoLead).toBe('gateway-backup:fast-model-b');
    expect(unservableReason).toHaveBeenCalledTimes(1);
  });

  it('fails closed when unservableReason throws and walks builtinFallbackOrder without duplicate probes', async () => {
    const unservableReason = jest.fn(async (spec: string) => {
      if (spec === 'gateway-primary:fast-model-a') throw new Error('probe boom');
      if (spec === 'gateway-backup:fast-model-b') return 'no key';
      if (spec === 'kimi-k3') return 'missing provider credential';
      return null;
    });
    const target = await resolveQuickEscalationTarget({
      quickModel: 'gateway-primary:fast-model-a',
      seatOrchestrator: 'gateway-primary:fast-model-a',
      orchestratorCustomFallback: 'gateway-backup:fast-model-b',
      builtinFallbackOrder: BUILTINS,
      unservableReason,
    });
    expect(target).toBe('deepseek-flash');
    expect(unservableReason.mock.calls.map((c) => c[0])).toEqual([
      'gateway-primary:fast-model-a',
      'gateway-backup:fast-model-b',
      'kimi-k3',
      'deepseek-flash',
    ]);
  });

  it('prefers distinct built-ins when Lead and custom fallback are unservable, and returns null if none are servable', async () => {
    const unservableReason = jest.fn(async (spec: string) => (spec === 'glm-5.3' ? null : 'unservable'));
    const target = await resolveQuickEscalationTarget({
      quickModel: 'deepseek-flash',
      seatOrchestrator: null,
      orchestratorCustomFallback: null,
      builtinFallbackOrder: BUILTINS,
      unservableReason,
    });
    expect(target).toBe('glm-5.3');

    // Last-resort same-model built-in profile upgrade if only quickModel is servable
    const onlyQuickServable = jest.fn(async (spec: string) => (spec === 'deepseek-flash' ? null : 'no key'));
    expect(await resolveQuickEscalationTarget({
      quickModel: 'deepseek-flash',
      seatOrchestrator: null,
      orchestratorCustomFallback: null,
      builtinFallbackOrder: BUILTINS,
      unservableReason: onlyQuickServable,
    })).toBe('deepseek-flash');

    // Everything unservable → null
    const noneServable = jest.fn(async (_spec: string) => 'no key');
    expect(await resolveQuickEscalationTarget({
      quickModel: 'gateway-primary:fast-model-a',
      seatOrchestrator: 'gateway-primary:fast-model-a',
      orchestratorCustomFallback: 'gateway-primary:fast-model-a',
      builtinFallbackOrder: BUILTINS,
      unservableReason: noneServable,
    })).toBeNull();
    // Deduplicates identical seatOrchestrator and orchestratorCustomFallback
    expect(noneServable.mock.calls.filter((c) => c[0] === 'gateway-primary:fast-model-a')).toHaveLength(1);
  });
});
