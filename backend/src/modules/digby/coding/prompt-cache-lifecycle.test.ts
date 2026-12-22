import {
  CACHE_TTL_MS,
  CANONICAL_TOOL_ARGS_LRU_MAX,
  PromptCacheClock,
  PromptPrefixDivergenceDetector,
  SKILLS_INDEX_DELTA_PREFIX,
  canonicalizeMessageToolCalls,
  canonicalizeToolCallArgs,
  computeSkillsIndexDelta,
  findPrefixDivergence,
  getCanonicalToolArgsCacheSizeForTests,
  hashRequestPrefixPieces,
  resetCanonicalToolArgsCacheForTests,
} from './prompt-cache-lifecycle';

beforeEach(() => {
  resetCanonicalToolArgsCacheForTests();
});

describe('PromptCacheClock', () => {
  it('tracks Anthropic 5m and 1h TTL windows, renews on reads, and detects cold expiration', () => {
    const clock = new PromptCacheClock();
    const t0 = 1_700_000_000_000;

    // Brand-new unobserved session is neither warm nor expired-cold
    expect(clock.isCacheWarm('s1', 'anthropic:claude', t0)).toBe(false);
    expect(clock.isCacheCold('s1', 'anthropic:claude', t0)).toBe(false);

    // 5m write
    const w1 = clock.recordTurn({
      sessionKey: 's1',
      providerRoute: 'anthropic:claude',
      strategy: 'anthropic',
      requestedTtl: '5m',
      cacheWriteTokens: 4_000,
      nowMs: t0,
    });
    expect(w1.ttlTier).toBe('5m');
    expect(w1.guaranteedUntil).toBe(t0 + CACHE_TTL_MS['5m']);
    expect(w1.estimatedUntil).toBe(t0 + CACHE_TTL_MS['5m']);
    expect(clock.isCacheWarm('s1', 'anthropic:claude', t0 + 120_000)).toBe(true);
    expect(clock.isCacheCold('s1', 'anthropic:claude', t0 + 120_000)).toBe(false);

    // Pure cache read at t0 + 4m restarts Anthropic 5m TTL
    const t1 = t0 + 4 * 60_000;
    const w2 = clock.recordTurn({
      sessionKey: 's1',
      providerRoute: 'anthropic:claude',
      strategy: 'anthropic',
      requestedTtl: '5m',
      cacheReadTokens: 4_000,
      nowMs: t1,
    });
    expect(w2.guaranteedUntil).toBe(t1 + CACHE_TTL_MS['5m']);
    expect(clock.isCacheWarm('s1', 'anthropic:claude', t0 + 6 * 60_000)).toBe(true);

    // Past t1 + 5m -> cold
    expect(clock.isCacheCold('s1', 'anthropic:claude', t1 + CACHE_TTL_MS['5m'] + 1)).toBe(true);

    // 1h proven tier via writeByTier
    const w3 = clock.recordTurn({
      sessionKey: 's2',
      providerRoute: 'anthropic:claude',
      strategy: 'anthropic',
      writeByTier: { '1h': 12_000 },
      cacheWriteTokens: 12_000,
      nowMs: t0,
    });
    expect(w3.ttlTier).toBe('1h');
    expect(w3.confidence).toBe('proven');
    expect(clock.isCacheWarm('s2', 'anthropic:claude', t0 + 45 * 60_000)).toBe(true);
    expect(clock.isCacheCold('s2', 'anthropic:claude', t0 + 61 * 60_000)).toBe(true);
  });

  it('tracks OpenAI 30m automatic prefix cache and detects route / upstream switches', () => {
    const clock = new PromptCacheClock();
    const t0 = 1_700_000_000_000;

    const w1 = clock.recordTurn({
      sessionKey: 's-oai',
      providerRoute: 'openai:gpt-5',
      strategy: 'openai',
      cacheReadTokens: 2_500,
      upstream: 'chatcmpl',
      nowMs: t0,
    });
    expect(w1.ttlTier).toBe('30m');
    expect(w1.guaranteedUntil).toBe(t0 + CACHE_TTL_MS['30m']);
    expect(w1.routeSwitched).toBe(false);
    expect(clock.isCacheCold('s-oai', 'openai:gpt-5', t0 + 10 * 60_000)).toBe(false);
    expect(clock.isCacheCold('s-oai', 'openai:gpt-5', t0 + 31 * 60_000)).toBe(true);

    // Route switch immediately reports cold on the new route
    expect(clock.didRouteSwitch('s-oai', 'anthropic:claude')).toBe(true);
    expect(clock.isCacheCold('s-oai', 'anthropic:claude', t0 + 60_000)).toBe(true);

    // Upstream switch on same route is detected too
    expect(clock.didRouteSwitch('s-oai', 'openai:gpt-5', 'gen')).toBe(true);
    const wSwitched = clock.recordTurn({
      sessionKey: 's-oai',
      providerRoute: 'openai:gpt-5',
      strategy: 'openai',
      cacheWriteTokens: 2_500,
      upstream: 'gen',
      nowMs: t0 + 60_000,
    });
    expect(wSwitched.routeSwitched).toBe(true);

    // Session invalidation marks cache cold
    clock.invalidateSession('s-oai');
    expect(clock.isCacheCold('s-oai', 'openai:gpt-5', t0 + 65_000)).toBe(true);
  });
});

describe('PromptPrefixDivergenceDetector', () => {
  it('ignores cache_control markers, lone text-part wrappers, and JSON key order while pinpointing exact divergence', () => {
    const detector = new PromptPrefixDivergenceDetector();

    const turn1 = {
      model: 'claude-sonnet-4-5',
      tools: [
        { type: 'function', function: { name: 'read_file', parameters: { b: 2, a: 1 } } },
      ],
      messages: [
        { role: 'system', content: 'Static system doctrine' },
        { role: 'user', content: 'Inspect package.json' },
        { role: 'assistant', content: 'Checking package.json.' },
      ],
    };

    // Turn 2: adds cache_control breakpoints, wraps string content in lone text part, reorders keys, appends new user turn
    const turn2 = {
      model: 'claude-sonnet-4-5',
      tools: [
        {
          cache_control: { type: 'ephemeral' },
          function: { parameters: { a: 1, b: 2 }, name: 'read_file' },
          type: 'function',
        },
      ],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Static system doctrine', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: 'Inspect package.json' },
        { role: 'assistant', content: [{ type: 'text', text: 'Checking package.json.', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: 'Now run tests' },
      ],
    };

    const r1 = detector.inspectTurn('sess-1', turn1, { cachedTokens: 8_000 });
    expect(r1.divergence.piece).toBe('unknown');

    const r2 = detector.inspectTurn('sess-1', turn2, { cachedTokens: 8_500 });
    expect(r2.divergence).toEqual({ piece: 'none', index: -1 });
    expect(r2.unexpectedCacheDrop).toBe(false);

    // Turn 3: mutates the system message (piece index 2: model=0, tools=1, system=2) and cachedTokens drops sharply
    const turn3 = {
      ...turn2,
      messages: [
        { role: 'system', content: 'Mutated system doctrine with timestamp' },
        ...turn2.messages.slice(1),
      ],
    };
    const r3 = detector.inspectTurn('sess-1', turn3, { cachedTokens: 1_000 });
    expect(r3.divergence).toMatchObject({ piece: 'system', index: 2, messageIndex: 0 });
    expect(r3.unexpectedCacheDrop).toBe(true);
    expect(r3.previousCachedTokens).toBe(8_500);
  });

  it('detects tools mutation and history truncation cleanly', () => {
    const p1 = hashRequestPrefixPieces({
      model: 'gpt-5',
      tools: [{ type: 'function', function: { name: 'a' } }],
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
    });
    const pChangedTools = hashRequestPrefixPieces({
      model: 'gpt-5',
      tools: [{ type: 'function', function: { name: 'b' } }],
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
    });
    expect(findPrefixDivergence(p1, pChangedTools)).toMatchObject({ piece: 'tools', index: 1 });

    const pTruncated = hashRequestPrefixPieces({
      model: 'gpt-5',
      tools: [{ type: 'function', function: { name: 'a' } }],
      messages: [{ role: 'system', content: 'sys' }],
    });
    expect(findPrefixDivergence(p1, pTruncated)).toMatchObject({ piece: 'truncated', index: 3 });
  });
});

describe('canonicalizeToolCallArgs & bounded LRU', () => {
  it('deterministically sorts nested JSON object keys and leaves malformed JSON untouched', () => {
    const a = canonicalizeToolCallArgs('{"z":1,"a":{"d":4,"b":2},"arr":[{"y":9,"x":8}]}');
    const b = canonicalizeToolCallArgs('{ "a": { "b": 2, "d": 4 }, "arr": [ { "x": 8, "y": 9 } ], "z": 1 }');
    expect(a).toBe('{"a":{"b":2,"d":4},"arr":[{"x":8,"y":9}],"z":1}');
    expect(b).toBe(a);
    expect(canonicalizeToolCallArgs({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(canonicalizeToolCallArgs('{not valid json')).toBe('{not valid json');
    expect(canonicalizeToolCallArgs(null)).toBe('{}');
  });

  it('bounds the internal LRU cache strictly at CANONICAL_TOOL_ARGS_LRU_MAX (2,048 entries)', () => {
    for (let i = 0; i < CANONICAL_TOOL_ARGS_LRU_MAX + 250; i++) {
      canonicalizeToolCallArgs(`{"b":${i},"a":1}`);
    }
    expect(getCanonicalToolArgsCacheSizeForTests()).toBe(CANONICAL_TOOL_ARGS_LRU_MAX);
  });

  it('canonicalizeMessageToolCalls rewrites non-canonical assistant tool calls without mutating inputs', () => {
    const msgs = [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'edit_file', arguments: '{"path":"a.ts","end":5,"begin":1}' } }],
      },
    ];
    const out = canonicalizeMessageToolCalls(msgs);
    expect(out).not.toBe(msgs);
    expect(out[0]).toBe(msgs[0]);
    expect(out[1].tool_calls![0].function.arguments).toBe('{"begin":1,"end":5,"path":"a.ts"}');
    expect(msgs[1].tool_calls![0].function.arguments).toBe('{"path":"a.ts","end":5,"begin":1}');
    // Already canonical -> returns exact same array reference
    expect(canonicalizeMessageToolCalls(out)).toBe(out);
  });
});

describe('computeSkillsIndexDelta', () => {
  it('emits compact added/updated/removed user-channel delta notes and suppresses repeats via alreadyAnnounced', () => {
    const frozen = new Map<string, string>([
      ['deploy', 'Ship the service.'],
      ['lint', 'Run lint checks.'],
    ]);
    const current = [
      { name: 'deploy', description: 'Ship the service with canary verification.' }, // updated
      { name: 'triage', description: 'Triage incoming tickets.' }, // added
      // lint removed
    ];

    const first = computeSkillsIndexDelta(frozen, current, null);
    expect(first.changed).toBe(true);
    expect(first.added).toEqual(['triage']);
    expect(first.updated).toEqual(['deploy']);
    expect(first.removed).toEqual(['lint']);
    expect(first.note).not.toBeNull();
    expect(first.note!.startsWith(SKILLS_INDEX_DELTA_PREFIX)).toBe(true);
    expect(first.note).toContain('added: triage');
    expect(first.note).toContain('updated: deploy');
    expect(first.note).toContain('removed: lint');

    // Same state on next turn -> suppressed (note: null)
    const second = computeSkillsIndexDelta(frozen, current, first.nextAnnounced);
    expect(second.changed).toBe(false);
    expect(second.note).toBeNull();

    // Reverting back to the frozen baseline announces that system prompt is accurate again
    const reverted = computeSkillsIndexDelta(
      frozen,
      [
        { name: 'deploy', description: 'Ship the service.' },
        { name: 'lint', description: 'Run lint checks.' },
      ],
      first.nextAnnounced,
    );
    expect(reverted.changed).toBe(true);
    expect(reverted.note).toContain('accurate again');
  });
});
