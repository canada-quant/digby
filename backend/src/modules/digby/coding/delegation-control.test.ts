/**
 * Tests for Live Subagent Control (`delegateControl` — steer / stop / continue),
 * caller-defined `outputSchema` validation + 1 bounded correction retry,
 * optional `group` delivery bucketing, and 5m `childCacheTtl` downgrade helper.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));

import {
  DEFAULT_CHILD_CACHE_TTL,
  appendOutputSchemaContract,
  applyChildCacheTtl,
  buildSchemaRetryMessage,
  coerceWorkerOutputSchema,
  runWithOutputSchemaRetry,
  validateWorkerOutputSchema,
  type JsonSchemaObject,
} from './delegation';
import {
  BackgroundWorkerPool,
  delegateControl,
  registerSessionBackgroundPool,
} from './background-delegation';

describe('caller outputSchema validation & bounded 1x retry', () => {
  const schema: JsonSchemaObject = {
    type: 'object',
    required: ['verdict', 'issues'],
    additionalProperties: false,
    properties: {
      verdict: { type: 'string', enum: ['pass', 'fail'] },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      issues: {
        type: 'array',
        items: {
          type: 'object',
          required: ['file', 'severity'],
          properties: {
            file: { type: 'string', minLength: 1 },
            severity: { type: 'string', enum: ['low', 'high'] },
          },
        },
      },
    },
  };

  it('coerces object and JSON-stringified schemas and rejects non-objects', () => {
    expect(coerceWorkerOutputSchema(schema)).toEqual({ schema, error: null });
    expect(coerceWorkerOutputSchema(JSON.stringify(schema))).toEqual({ schema, error: null });
    expect(coerceWorkerOutputSchema('not-json').error).toMatch(/non-JSON string/);
    expect(coerceWorkerOutputSchema([1, 2]).error).toMatch(/JSON Schema object/);
    expect(appendOutputSchemaContract('Review PR #42', schema)).toContain('OUTPUT CONTRACT (machine-validated)');
  });

  it('validates fenced or bare JSON objects and arrays accurately', () => {
    const valid = '```json\n{"verdict":"pass","confidence":0.9,"issues":[{"file":"a.ts","severity":"low"}]}\n```';
    expect(validateWorkerOutputSchema(valid, schema)).toMatchObject({ schemaValid: true, schemaErrors: [] });

    const invalid = '{"verdict":"maybe","issues":[{"file":"","severity":"critical"}],"extra":true}';
    const res = validateWorkerOutputSchema(invalid, schema);
    expect(res.schemaValid).toBe(false);
    expect(res.schemaErrors.join('\n')).toContain('$.verdict');
    expect(res.schemaErrors.join('\n')).toContain('$.issues[0].file');
    expect(res.schemaErrors.join('\n')).toContain('$.issues[0].severity');
    expect(res.schemaErrors.join('\n')).toContain('$.extra');

    // Array schema extracts outermost [...] without slicing into inner object
    const arrSchema: JsonSchemaObject = { type: 'array', items: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } } };
    expect(validateWorkerOutputSchema('Result: [{"id":1},{"id":2}]', arrSchema)).toMatchObject({ schemaValid: true });
  });

  it('runs at most ONE bounded correction retry and always preserves raw output', async () => {
    const retryPass = jest.fn(async (prompt: string) => {
      expect(prompt).toContain('missing required property "issues"');
      return '{"verdict":"pass","issues":[]}';
    });
    const fixed = await runWithOutputSchemaRetry({
      initialText: '{"verdict":"pass"}',
      schema,
      retry: retryPass,
    });
    expect(retryPass).toHaveBeenCalledTimes(1);
    expect(fixed.schemaValid).toBe(true);
    expect(fixed.retriesUsed).toBe(1);

    // Still invalid after retry → raw output preserved alongside schemaValid: false & schemaErrors
    const retryFail = jest.fn(async () => 'still plain prose, not json');
    const kept = await runWithOutputSchemaRetry({
      initialText: 'not json',
      schema,
      retry: retryFail,
    });
    expect(retryFail).toHaveBeenCalledTimes(1);
    expect(kept.schemaValid).toBe(false);
    expect(kept.finalText).toBe('still plain prose, not json');
    expect(kept.schemaErrors.length).toBeGreaterThan(0);

    expect(buildSchemaRetryMessage(['$.verdict: missing'])).toContain('- $.verdict: missing');
  });
});

describe('applyChildCacheTtl (5m child cache downgrade)', () => {
  it('downgrades 1h ephemeral cache_control breakpoints to 5m without mutating original payload', () => {
    expect(DEFAULT_CHILD_CACHE_TTL).toBe('5m');
    const original = {
      promptCacheTtl: '1h',
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      tools: [{ type: 'function', function: { name: 'read_file' }, cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
      ],
    };

    const downgraded = applyChildCacheTtl(original);
    expect(downgraded.promptCacheTtl).toBe('5m');
    expect(downgraded.childCacheTtl).toBe('5m');
    expect(downgraded.system[0].cache_control.ttl).toBe('5m');
    expect(downgraded.tools[0].cache_control.ttl).toBe('5m');
    expect(downgraded.messages[0].content[0].cache_control.ttl).toBe('5m');

    // Non-mutating check
    expect(original.promptCacheTtl).toBe('1h');
    expect(original.system[0].cache_control.ttl).toBe('1h');
  });
});

describe('BackgroundWorkerPool: delegateControl (steer / stop / continue), outputSchema & group bucketing', () => {
  function makePool(continueRunner?: any) {
    return new BackgroundWorkerPool(
      {
        metric: jest.fn(),
        postLate: jest.fn(async () => true),
        idSuffix: 'test',
        ...(continueRunner ? { continueRunner } : {}),
      },
      4,
    );
  }

  it('steers a running worker via mailbox, gracefully stops capturing partial output, and continues with prior context', async () => {
    let releaseW1!: (text: string) => void;
    const steerHook = jest.fn();
    const pool = makePool(async (ctx: any) => `Continued after: ${ctx.prior.id} | instruction: ${ctx.message}`);
    const unreg = registerSessionBackgroundPool('sess-ctrl', pool);

    const w1 = pool.start(
      {
        role: 'explorer',
        title: 'Scan auth module',
        task: 'Inspect JWT verification',
        worktreePath: '/tmp/wt-auth',
        childCacheTtl: '5m',
        onSteer: steerHook,
      },
      (_isCancelled, w) => new Promise<string>((resolve) => {
        pool.notePartialOutput(w.id, 'Partial finding: jwt.verify uses HS256');
        releaseW1 = resolve;
      }),
    );

    // 1. Live steer while running
    const steerRes = await delegateControl({
      sessionId: 'sess-ctrl',
      handle: w1.id,
      action: 'steer',
      message: 'Also inspect refresh token rotation',
    });
    expect(steerRes).toMatchObject({ ok: true, action: 'steer', status: 'steered', queuedCount: 1 });
    expect(steerHook).toHaveBeenCalledWith('Also inspect refresh token rotation');
    expect(pool.drainWorkerSteers(w1.id)).toEqual(['Also inspect refresh token rotation']);
    expect(pool.drainWorkerSteers(w1.id)).toEqual([]);

    // Cannot continue while still running
    const badCont = await delegateControl({
      sessionId: 'sess-ctrl',
      handle: w1.id,
      action: 'continue',
      message: 'next step',
    });
    expect(badCont.ok).toBe(false);
    expect(badCont.status).toBe('running');

    // 2. Graceful stop captures partial output
    const stopPromise = delegateControl({
      sessionId: 'sess-ctrl',
      handle: w1.id,
      action: 'stop',
      message: 'user narrowed scope',
    });
    releaseW1('aborted');
    const stopRes = await stopPromise;
    expect(stopRes.ok).toBe(true);
    expect(stopRes.partialOutput).toContain('Partial finding: jwt.verify uses HS256');
    expect(w1.state).toBe('cancelled');

    // 3. Continue stopped worker with prior summary & worktree context
    const contRes = await delegateControl({
      sessionId: 'sess-ctrl',
      handle: w1.id,
      action: 'continue',
      message: 'Verify expiry checks only',
    });
    expect(contRes.ok).toBe(true);
    expect(contRes.status).toBe('continued');
    expect(contRes.newHandle).toBeTruthy();
    expect(contRes.continuationPrompt).toContain('/tmp/wt-auth');
    expect(contRes.continuationPrompt).toContain('Partial finding: jwt.verify uses HS256');
    expect(contRes.continuationPrompt).toContain('Verify expiry checks only');

    const w2 = pool.get(contRes.newHandle!)!;
    await w2.settled;
    expect(w2.state).toBe('done');
    expect(w2.continuationOf).toBe(w1.id);
    expect(w2.report).toContain('Verify expiry checks only');

    unreg();
  });

  it('holds grouped workers in takeReady() until the entire group settles while ungrouped workers deliver immediately', async () => {
    let finishGroupB!: (s: string) => void;
    const pool = makePool();

    const wSolo = pool.start({ role: 'explorer', title: 'Solo' }, async () => 'solo report');
    const wGrpA = pool.start({ role: 'reviewer', title: 'Grp A', group: 'audit-batch' }, async () => 'group A report');
    const wGrpB = pool.start(
      { role: 'reviewer', title: 'Grp B', group: 'audit-batch' },
      () => new Promise<string>((r) => { finishGroupB = r; }),
    );

    await Promise.all([wSolo.settled, wGrpA.settled]);

    // Solo delivers immediately; Grp A waits for Grp B!
    const firstBatch = pool.takeReady();
    expect(firstBatch.map((w) => w.id)).toEqual([wSolo.id]);

    finishGroupB('group B report');
    await wGrpB.settled;

    // Now BOTH Grp A and Grp B deliver together in one batch!
    const secondBatch = pool.takeReady();
    expect(secondBatch.map((w) => w.id)).toEqual([wGrpA.id, wGrpB.id]);
  });

  it('validates worker outputSchema on settle with 1 bounded retry', async () => {
    const pool = makePool();
    const outputSchema: JsonSchemaObject = {
      type: 'object',
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    };
    const w = pool.start(
      {
        role: 'verifier',
        title: 'Schema check',
        outputSchema,
        schemaRetry: async () => '{"ok":true}',
      },
      async () => 'bad non-json output',
    );
    await w.settled;
    expect(w.state).toBe('done');
    expect(w.schemaValid).toBe(true);
    expect(w.schemaErrors).toEqual([]);
    expect(w.report).toBe('{"ok":true}');
  });
});
