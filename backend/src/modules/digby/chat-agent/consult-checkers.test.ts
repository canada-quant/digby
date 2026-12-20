/**
 * Autonomous `consult_checkers` tool tests (2026-12-07):
 * Exercises eligibility, doctrine hygiene, parallel multi-model execution,
 * independent distinct-family enforcement, forgiving single-object arguments,
 * servability fallback, replay caching, round/model caps, timeout handling,
 * source harvesting, card creation, and non-vendor UI labels.
 */
import type { CheckerModelCandidate } from '../../crossmodel/model-endpoints/checker-models.service';
import {
  CONSULT_CHECKERS_TOOL,
  CONSULT_CHECKERS_MAX_MODELS_PER_TURN,
  CONSULT_CHECKERS_MAX_ROUNDS,
  CONSULT_CHECKERS_GUEST_MAX_MODELS,
  CONSULT_CHECKERS_GUEST_MAX_ROUNDS,
  CONSULT_CHECKERS_MAX_MS_DEFAULT,
  CONSULT_CHECKERS_GUEST_MAX_MS,
  CONSULT_CHECKERS_MIN_MS,
  CONSULT_CHECKERS_RESERVE_MS,
  CONSULT_CHECKERS_HARD_GRACE_MS,
  CONSULT_CHECKERS_MAX_STEPS,
  consultCheckersOffer,
  consultCheckersDoctrineRow,
  consultCheckerPeerDoctrine,
  createConsultCheckersTool,
  type ConsultCheckerWorkerRequest,
} from './consult-checkers';

const CANDS: CheckerModelCandidate[] = [
  {
    spec: 'deepseek-flash',
    handle: 'deepseek-flash',
    name: 'DeepSeek V4.1 Flash',
    family: 'deepseek',
    tier: 'strong',
    vision: true,
    contextChars: 4_000_000,
    thinkingOff: false,
    distinctFamilyFromLead: true,
    source: 'pool',
    fallbackSpec: null,
  },
  {
    spec: 'glm-5.3',
    handle: 'glm-5.3',
    name: 'GLM-5.3',
    family: 'glm',
    tier: 'strong',
    vision: false,
    contextChars: 4_000_000,
    thinkingOff: false,
    distinctFamilyFromLead: true,
    source: 'pool',
    fallbackSpec: null,
  },
  {
    spec: 'exampleorg:kimi-k3-fast',
    handle: 'kimi-k3-fast',
    name: 'Kimi K3 Fast',
    family: 'kimi',
    tier: 'fast',
    vision: true,
    contextChars: 256_000,
    thinkingOff: true,
    distinctFamilyFromLead: false,
    source: 'pool',
    fallbackSpec: null,
  },
];

describe('consultCheckersOffer', () => {
  it('offers to signed-in human turns capped by available candidates (up to 4) and 2 rounds', () => {
    const offer = consultCheckersOffer({
      userId: 'user-1', supervisor: false, machine: false, ghost: false, quick: false, council: false,
      candidates: CANDS,
    }, {});
    expect(offer.offered).toBe(true);
    expect(offer.guest).toBe(false);
    expect(offer.maxModelsPerTurn).toBe(3);
    expect(offer.maxRounds).toBe(2);
    expect(offer.candidates).toHaveLength(3);
  });

  it('offers a bounded 1-model/1-round check to guests', () => {
    const offer = consultCheckersOffer({
      userId: null, supervisor: false, machine: false, ghost: false, quick: false, council: false,
      candidates: CANDS,
    }, {});
    expect(offer.offered).toBe(true);
    expect(offer.guest).toBe(true);
    expect(offer.maxModelsPerTurn).toBe(1);
    expect(offer.maxRounds).toBe(1);
  });

  it('offers follow-up checks on council/Dig deeper turns', () => {
    const offer = consultCheckersOffer({
      userId: 'user-1', supervisor: false, machine: false, ghost: false, quick: false, council: true,
      candidates: CANDS,
    }, {});
    expect(offer.offered).toBe(true);
  });

  it('refuses on supervisor, machine, ghost, quick, empty pool, or CALL_IN_DISABLED=1', () => {
    const base = { userId: 'user-1', supervisor: false, machine: false, ghost: false, quick: false, council: false, candidates: CANDS };
    expect(consultCheckersOffer({ ...base, supervisor: true }, {}).offered).toBe(false);
    expect(consultCheckersOffer({ ...base, machine: true }, {}).offered).toBe(false);
    expect(consultCheckersOffer({ ...base, ghost: true }, {}).offered).toBe(false);
    expect(consultCheckersOffer({ ...base, quick: true }, {}).offered).toBe(false);
    expect(consultCheckersOffer({ ...base, candidates: [] }, {}).offered).toBe(false);
    expect(consultCheckersOffer(base, { CALL_IN_DISABLED: '1' }).offered).toBe(false);
  });
});

describe('consultCheckersDoctrineRow & consultCheckerPeerDoctrine', () => {
  it('teaches autonomous judgment without leaking dates, tickets, or env var names', () => {
    const row = consultCheckersDoctrineRow(CANDS, { maxModelsPerTurn: 4 });
    expect(row).toContain(CONSULT_CHECKERS_TOOL);
    expect(row).toContain('Skip checkers');
    expect(row).toContain('NEVER paste your draft');
    expect(row).not.toMatch(/2026-\d\d-\d\d|CALL_IN_DISABLED|ticket/i);

    const peer = consultCheckerPeerDoctrine({
      persona: 'Checker 1',
      mode: 'independent',
      brief: 'Verify the tax threshold',
      windowMs: 120_000,
      maxSteps: 10,
      systemContext: '[PROJECT CONTEXT]',
      webSearchConfigured: true,
    });
    expect(peer).toContain('Checker 1');
    expect(peer).toContain('run_python');
    expect(peer).toContain('list_chat_uploads');
    expect(peer).toContain('search_work_files');
    expect(peer).toContain('[PROJECT CONTEXT]');
  });
});

describe('createConsultCheckersTool — end-to-end execution', () => {
  it('runs multiple heterogeneous checker models in parallel, harvests sources, emits non-vendor labels, and caches replays', async () => {
    const requests: ConsultCheckerWorkerRequest[] = [];
    const sent: Array<{ event: string; data: any }> = [];
    const harvested: Array<{ name: string; result: unknown }> = [];
    const cards: Record<string, any> = {};
    const metrics: Array<Record<string, unknown>> = [];

    const inst = createConsultCheckersTool({
      candidates: CANDS,
      maxModelsPerTurn: 4,
      maxRounds: 2,
      leadModel: () => 'kimi-k3',
      leadBudget: () => ({ startedAt: Date.now(), deadlineMs: 480_000 }),
      unservable: async () => null,
      runPeer: async (req) => {
        requests.push(req);
        req.emit('subagent:tool_call', { name: 'run_python', args: { code: 'print(2+2)' } });
        req.emit('subagent:tool_result', { name: 'run_python', result: '4' });
        req.emit('subagent:tool_call', { name: 'search_engine', args: { query: 'test' } });
        req.emit('subagent:tool_result', { name: 'search_engine', result: 'https://example.com' });
        return {
          finalText: `Verified finding from ${req.persona}`,
          parts: [
            { type: 'tool_call', name: 'run_python' },
            { type: 'tool_call', name: 'search_engine' },
          ],
        };
      },
      imageBlock: async () => '[IMAGE DESCRIPTION]',
      systemContext: '[FULL SYSTEM CONTEXT]',
      send: (event, data) => sent.push({ event, data }),
      onToolResult: (name, result) => harvested.push({ name, result }),
      onCard: (cardKey, card) => { cards[cardKey] = card; },
      record: (meta) => metrics.push(meta),
    });

    const out = await inst.tool.execute({
      checks: [
        { model: 'deepseek-flash', mode: 'independent', brief: 'Double-check the numbers' },
        { model: 'glm-5.3', mode: 'scoped', brief: 'Run Python check on the formula' },
      ],
    });

    expect(requests).toHaveLength(2);
    expect(requests.map((r) => r.model)).toEqual(['deepseek-flash', 'glm-5.3']);
    // Vision peer skips text image description; non-vision peer receives it.
    expect(requests[0].doctrine).not.toContain('[IMAGE DESCRIPTION]');
    expect(requests[1].doctrine).toContain('[IMAGE DESCRIPTION]');
    expect(requests[0].doctrine).toContain('[FULL SYSTEM CONTEXT]');

    // Non-vendor labels only in UI stream & cards.
    expect(Object.keys(cards)).toEqual(['checker_1', 'checker_2']);
    expect(cards.checker_1.persona).toBe('Checker 1');
    expect(cards.checker_2.persona).toBe('Researcher 2');
    expect(cards.checker_1.webSearchUsed).toBe(true);
    const activityLabels = sent.filter((s) => s.event === 'agent-activity').map((s) => s.data.label);
    expect(activityLabels.every((l) => /^(Checker|Researcher) \d+$/.test(l))).toBe(true);
    expect(JSON.stringify(sent)).not.toMatch(/deepseek|glm-5\.3/i);

    // Sources harvested & telemetry recorded.
    expect(harvested.filter((h) => h.name === 'search_engine')).toHaveLength(2);
    expect(inst.records()).toHaveLength(2);
    expect(inst.records()[0]).toMatchObject({ ok: true, webToolCalls: 1, pythonCalls: 1, totalToolCalls: 2 });
    expect(out).toContain('Checker 1');
    expect(out).toContain('Researcher 2');

    // Replay-safety: identical batch returns cached output without running runPeer again!
    const replay = await inst.tool.execute({
      checks: [
        { model: 'deepseek-flash', mode: 'independent', brief: 'Double-check the numbers' },
        { model: 'glm-5.3', mode: 'scoped', brief: 'Run Python check on the formula' },
      ],
    });
    expect(requests).toHaveLength(2);
    expect(replay).toBe(out);
    expect(metrics.some((m) => m.outcome === 'repeat')).toBe(true);
  });

  it('enforces distinctFamilyFromLead on independent checks by substituting a distinct-family candidate', async () => {
    const calledModels: string[] = [];
    const inst = createConsultCheckersTool({
      candidates: CANDS,
      maxModelsPerTurn: 4,
      maxRounds: 2,
      leadModel: () => 'kimi-k3',
      leadBudget: () => ({ startedAt: Date.now(), deadlineMs: 480_000 }),
      unservable: async () => null,
      runPeer: async (req) => { calledModels.push(req.model); return { finalText: 'Independent answer' }; },
      send: () => {},
      record: () => {},
    });

    // Requesting same-family 'kimi-k3-fast' for independent check automatically upgrades to distinct-family candidate.
    await inst.tool.execute({ model: 'kimi-k3-fast', mode: 'independent', brief: 'Check independently' });
    expect(calledModels).toEqual(['deepseek-flash']);
  });

  it('falls back to another servable candidate if the requested model is unservable', async () => {
    const calledModels: string[] = [];
    const inst = createConsultCheckersTool({
      candidates: CANDS,
      maxModelsPerTurn: 4,
      maxRounds: 2,
      leadModel: () => 'kimi-k3',
      leadBudget: () => ({ startedAt: Date.now(), deadlineMs: 480_000 }),
      unservable: async (spec) => (spec === 'deepseek-flash' ? 'missing key' : null),
      runPeer: async (req) => { calledModels.push(req.model); return { finalText: 'Fallback answer' }; },
      send: () => {},
      record: () => {},
    });

    await inst.tool.execute({ checks: [{ model: 'deepseek-flash', mode: 'independent' }] });
    expect(calledModels).toEqual(['glm-5.3']);
  });

  it('enforces maxRounds and maxModelsPerTurn caps', async () => {
    const calledModels: string[] = [];
    const inst = createConsultCheckersTool({
      candidates: CANDS,
      maxModelsPerTurn: 2,
      maxRounds: 1,
      leadModel: () => 'kimi-k3',
      leadBudget: () => ({ startedAt: Date.now(), deadlineMs: 480_000 }),
      unservable: async () => null,
      runPeer: async (req) => { calledModels.push(req.model); return { finalText: 'ok' }; },
      send: () => {},
      record: () => {},
    });

    // Ask for 3 models -> capped at maxModelsPerTurn=2.
    await inst.tool.execute({
      checks: [
        { model: 'deepseek-flash', mode: 'scoped', brief: 'a' },
        { model: 'glm-5.3', mode: 'scoped', brief: 'b' },
        { model: 'kimi-k3-fast', mode: 'scoped', brief: 'c' },
      ],
    });
    expect(calledModels).toHaveLength(2);

    // Second round -> refused cleanly by maxRounds=1.
    const second = await inst.tool.execute({ checks: [{ model: 'kimi-k3-fast', mode: 'scoped', brief: 'd' }] });
    expect(second).toMatch(/round limit reached/i);
    expect(calledModels).toHaveLength(2);
  });

  it('gives guests a 110s soft window + 45s final-turn grace, reserves lead synthesis + grace from leadBudget, and streams live checker tool progress lines', async () => {
    expect(CONSULT_CHECKERS_GUEST_MAX_MS).toBe(110_000);
    expect(CONSULT_CHECKERS_HARD_GRACE_MS).toBe(45_000);
    let capturedWindowMs: number | undefined;
    const progressMsgs: Array<{ message: string; stage?: string }> = [];
    const tNow = 1_000_000;
    const inst = createConsultCheckersTool({
      candidates: CANDS,
      maxModelsPerTurn: 1,
      maxRounds: 1,
      guest: true,
      leadModel: () => 'kimi-k3',
      leadBudget: () => ({ startedAt: tNow - 10_000, deadlineMs: 160_000 }),
      unservable: async () => null,
      runPeer: async (req) => {
        capturedWindowMs = req.windowMs;
        req.emit('subagent:tool_call', { name: 'web_pipe', args: { queries: ['Bank of Canada rate'] } });
        req.emit('subagent:tool_result', { name: 'web_pipe', result: 'https://www.bankofcanada.ca/rates/' });
        req.emit('subagent:tool_call', { name: 'scrape_as_markdown', args: { url: 'https://www.bankofcanada.ca/rates/' } });
        req.emit('subagent:tool_call', { name: 'run_python', args: { code: 'print(17*23)' } });
        return { finalText: 'Verified rate report.' };
      },
      send: (type, data) => { if (type === 'progress') progressMsgs.push(data); },
      record: () => {},
      now: () => tNow,
    });

    await inst.tool.execute({ checks: [{ model: 'auto', mode: 'independent', brief: 'Check rate' }] });
    expect(capturedWindowMs).toBe(160_000 - 10_000 - CONSULT_CHECKERS_RESERVE_MS - CONSULT_CHECKERS_HARD_GRACE_MS);
    expect(progressMsgs.some((p) => p.stage === 'model-searching' && p.message.includes('Checker 1 is searching the web') && p.message.includes('Bank of Canada rate'))).toBe(true);
    expect(progressMsgs.some((p) => p.stage === 'model-searching' && p.message.includes('Checker 1 is reading bankofcanada.ca'))).toBe(true);
    expect(progressMsgs.some((p) => p.message === 'Checker 1 is running Python…')).toBe(true);
    expect(JSON.stringify(progressMsgs)).not.toMatch(/deepseek|glm|kimi/i);
  });
});

describe('window / wedge / Stop — consult path bounds', () => {
  it('the window lives inside the lead\'s budget: too little time left ⇒ an honest refusal with no run, and a viable budget yields the computed window', async () => {
    const telemetry: Array<Record<string, unknown>> = [];
    const inst = createConsultCheckersTool({
      candidates: CANDS,
      maxModelsPerTurn: 4,
      maxRounds: 2,
      leadModel: () => 'kimi-k3',
      leadBudget: () => ({ startedAt: Date.now() - 180_000, deadlineMs: 240_000 }),
      unservable: async () => null,
      runPeer: async () => { throw new Error('must not run'); },
      send: () => {},
      record: (m) => telemetry.push(m),
    });
    await expect(inst.tool.execute({ checks: [{ model: 'deepseek-flash', mode: 'independent', brief: 'x' }] }))
      .resolves.toMatch(/Not enough time remains in this turn/);
    expect(inst.records()).toHaveLength(0);
    expect(telemetry.at(-1)).toMatchObject({ outcome: 'refused', reason: 'no_window' });

    const requests: ConsultCheckerWorkerRequest[] = [];
    const inst2 = createConsultCheckersTool({
      candidates: CANDS,
      maxModelsPerTurn: 4,
      maxRounds: 2,
      leadModel: () => 'kimi-k3',
      leadBudget: () => ({ startedAt: Date.now() - 60_000, deadlineMs: 240_000 }),
      unservable: async () => null,
      runPeer: async (req) => { requests.push(req); return { finalText: 'ok' }; },
      send: () => {},
      record: () => {},
    });
    await inst2.tool.execute({ checks: [{ model: 'deepseek-flash', mode: 'independent', brief: 'x' }] });
    expect(requests[0].windowMs).toBe(240_000 - 60_000 - CONSULT_CHECKERS_RESERVE_MS - CONSULT_CHECKERS_HARD_GRACE_MS);
  });

  it('a wedged peer is cut at the window + hard grace, told to stop (the cancel latch), and recorded as a timeout — never a hang', async () => {
    jest.useFakeTimers();
    try {
      let seenCancel: (() => boolean) | null = null;
      const inst = createConsultCheckersTool({
        candidates: CANDS,
        maxModelsPerTurn: 4,
        maxRounds: 2,
        leadModel: () => 'kimi-k3',
        leadBudget: () => ({ startedAt: Date.now(), deadlineMs: 480_000 }),
        unservable: async () => null,
        runPeer: jest.fn((req: ConsultCheckerWorkerRequest) => { seenCancel = req.isCancelled; return new Promise(() => {}); }) as any,
        send: () => {},
        record: () => {},
      });
      const p = inst.tool.execute({ checks: [{ model: 'deepseek-flash', mode: 'independent', brief: 'x' }] });
      await jest.advanceTimersByTimeAsync(CONSULT_CHECKERS_MAX_MS_DEFAULT + CONSULT_CHECKERS_HARD_GRACE_MS + 10);
      await expect(p).resolves.toMatch(/Timed out before finishing/);
      expect(seenCancel!()).toBe(true);
      expect(inst.records()[0]).toMatchObject({ ok: false, outcome: 'timeout' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('the user\'s Stop reaches the running peer and the record says cancelled (never ok); a second round never starts', async () => {
    let stopped = false;
    const inst = createConsultCheckersTool({
      candidates: CANDS,
      maxModelsPerTurn: 4,
      maxRounds: 2,
      leadModel: () => 'kimi-k3',
      leadBudget: () => ({ startedAt: Date.now(), deadlineMs: 480_000 }),
      unservable: async () => null,
      runPeer: jest.fn(async (req: ConsultCheckerWorkerRequest) => { stopped = true; expect(req.isCancelled()).toBe(true); return { finalText: 'partial' }; }) as any,
      isCancelled: () => stopped,
      send: () => {},
      record: () => {},
    });
    await expect(inst.tool.execute({ checks: [{ model: 'deepseek-flash', mode: 'independent', brief: 'x' }] }))
      .resolves.toMatch(/Returned no usable report \(cancelled\)/);
    expect(inst.records()[0]).toMatchObject({ ok: false, outcome: 'cancelled' });
    await expect(inst.tool.execute({ checks: [{ model: 'deepseek-flash', mode: 'independent', brief: 'y' }] }))
      .resolves.toMatch(/Run was cancelled/);
  });

  it('the bounds are pinned — the window/wedge safety lives in constants, not in prompts', () => {
    expect(CONSULT_CHECKERS_MAX_MODELS_PER_TURN).toBe(4);
    expect(CONSULT_CHECKERS_MAX_ROUNDS).toBe(2);
    expect(CONSULT_CHECKERS_GUEST_MAX_MODELS).toBe(1);
    expect(CONSULT_CHECKERS_GUEST_MAX_ROUNDS).toBe(1);
    expect(CONSULT_CHECKERS_MAX_MS_DEFAULT).toBe(180_000);
    expect(CONSULT_CHECKERS_GUEST_MAX_MS).toBe(110_000);
    expect(CONSULT_CHECKERS_MIN_MS).toBe(30_000);
    expect(CONSULT_CHECKERS_RESERVE_MS).toBe(35_000);
    expect(CONSULT_CHECKERS_HARD_GRACE_MS).toBe(45_000);
    expect(CONSULT_CHECKERS_MAX_STEPS).toBe(10);
  });
});
