/**
 * ENG-5 — the bench runner, summary / false-success, the Markdown record, the
 * claim reading, the Digby agent runner's wiring, `bench ingest` and the CLI —
 * offline (fixtures, a fake sandbox, a fake agent; no Docker, network or model).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeAgent, FakeSandbox, outcome, sequentialSessionIds } from './bench-fakes.testkit';
import { readResults, runBench, writeSummaryAndReport, type BenchModel } from './runner';
import { TerminalBenchAdapter } from './terminal-bench';
import { SweBenchAdapter } from './swe-bench';
import { latestRecords, summarize } from './summary';
import { renderReport } from './report';
import { classifyClaim, proseClaimsSuccess } from './claim';
import { BENCH_SYNTHETIC_USER_ID, createDigbyAgentRunner, outcomeFromResult, type DigbyAgentDeps } from './digby-agent';
import { ingestSweHarness, loadHarnessVerdicts } from './ingest';
import { buildRunConfig, main, parseCliArgs, resolveModels } from './cli';
import { parseJsonl, JsonlAppender } from './jsonl';
import type { AgentRunRequest, PreparedWorkspace, TaskResult } from './types';

const FIX = path.join(__dirname, '__fixtures__');
const TB_DIR = path.join(FIX, 'terminal-bench');
const SWE_FILE = path.join(FIX, 'swe-bench-verified.jsonl');
const GLM: BenchModel = { label: 'glm-5.3', spec: 'glm-5.3' };
const KIMI: BenchModel = { label: 'kimi-k3', spec: 'kimi-k3' };

let out: string;
beforeEach(() => { out = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-runner-')); });
afterEach(() => { fs.rmSync(out, { recursive: true, force: true }); });

function tbAdapter(sb = new FakeSandbox()) {
  return new TerminalBenchAdapter({ sandbox: sb, newSessionId: sequentialSessionIds() });
}

const quiet = { log: () => {} };

describe('runBench — Terminal-Bench fixtures through the real adapter', () => {
  it('runs every (task, model), records verifier verdicts and the agent claim, and computes the false-success rate', async () => {
    const sb = new FakeSandbox();
    // hello-file passes; offline-build's test writes reward 0 (fails).
    sb.verifierWrites = (c) => (sb.started.find((s) => s.name === c)?.network === 'none'
      ? { file: '/logs/verifier/reward.json', content: '{"reward": 0}' }
      : { file: '/logs/verifier/reward.txt', content: '1' });
    // GLM claims done on both (one is a FALSE SUCCESS); Kimi says "partial" on the failing one.
    const agent = new FakeAgent((req) => (req.model === 'kimi-k3' && req.task.id === 'offline-build'
      ? outcome({ claimedSuccess: false, finishStatus: 'partial', costUsd: 0.2, steps: 30 })
      : outcome({ costUsd: 0.1, steps: 10 })));
    const r = await runBench({ adapter: tbAdapter(sb), agent, tasksSource: TB_DIR, models: [GLM, KIMI], outDir: out, concurrency: 2, defaultTimeoutMs: 60_000, ...quiet });
    expect(r).toMatchObject({ planned: 4, ran: 4, skippedDone: 0, stopped: 0, skippedUnsupported: [{ id: 'multi-container' }] });
    expect(r.costUsd).toBeCloseTo(0.5);
    // Agent timeouts come from task.toml; the prompt is the adapter's.
    expect(agent.requests.map((q) => [q.task.id, q.model, q.timeoutMs]).sort()).toEqual([
      ['hello-file', 'glm-5.3', 300_000], ['hello-file', 'kimi-k3', 300_000], ['offline-build', 'glm-5.3', 90_000], ['offline-build', 'kimi-k3', 90_000],
    ]);
    const rows = readResults(out);
    expect(rows).toHaveLength(4);
    const glmFail = rows.find((x) => x.taskId === 'offline-build' && x.model === 'glm-5.3')!;
    expect(glmFail).toMatchObject({ schema: 1, suite: 'terminal-bench', passed: false, reward: 0, agentClaimedSuccess: true, claimSource: 'finish_run', finishStatus: 'done', steps: 10, costUsd: 0.1, workdirMode: 'link', error: null, errorStage: null });
    expect(glmFail.verifier).toMatchObject({ kind: 'harbor-tests', status: 'failed', canonical: true });
    const s = r.summary;
    const glm = s.byModel.find((m) => m.model === 'glm-5.3')!;
    const kimi = s.byModel.find((m) => m.model === 'kimi-k3')!;
    expect(glm).toMatchObject({ tasks: 2, scored: 2, passed: 1, failed: 1, passRate: 0.5, claimed: 2, falseSuccess: 1, falseSuccessRate: 0.5, falseSuccessIds: ['offline-build'], meanSteps: 10 });
    expect(kimi).toMatchObject({ passed: 1, claimed: 1, falseSuccess: 0, falseSuccessRate: 0, meanSteps: 20 });
    expect(s.overall).toMatchObject({ tasks: 4, passed: 2, claimed: 3, falseSuccess: 1 });
    expect(s.overall.falseSuccessRate).toBeCloseTo(1 / 3);
    expect(s.allCanonical).toBe(true);
    // Every container was torn down; files on disk.
    expect(sb.removed).toHaveLength(4);
    const report = fs.readFileSync(r.files.report, 'utf8');
    expect(report).toContain('Private record');
    expect(report).toContain('| glm-5.3 | 2 | 2 | 1 | 50.0% | 50.0% | 2 | 1 | 50.0% |');
    expect(report).toContain('False successes: `offline-build`');
    expect(JSON.parse(fs.readFileSync(r.files.summary, 'utf8')).byModel).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(r.files.run, 'utf8'))[0]).toMatchObject({ suite: 'terminal-bench', planned: 4, skipped: [{ id: 'multi-container' }] });
  });

  it('resumes: finished (task, model) pairs are skipped; --retry-errors re-runs only attempts without a verdict', async () => {
    const sb = new FakeSandbox();
    let failPrepareFor: string | null = 'example.invalid/bench-fixture:hello-file';
    const origPull = sb.pullImage.bind(sb);
    sb.pullImage = async (image: string, t: number) => { if (image === failPrepareFor) throw new Error('pull denied (fixture)'); return origPull(image, t); };
    const agent = new FakeAgent();
    const opts = { adapter: tbAdapter(sb), agent, tasksSource: TB_DIR, models: [GLM], outDir: out, concurrency: 1, defaultTimeoutMs: 60_000, ...quiet };
    const first = await runBench(opts);
    expect(first.ran).toBe(2);
    const err = readResults(out).find((x) => x.taskId === 'hello-file')!;
    expect(err).toMatchObject({ passed: null, errorStage: 'prepare', error: expect.stringMatching(/pull denied/), agentClaimedSuccess: null });
    expect(agent.requests).toHaveLength(1); // the agent never ran on the task whose workspace failed
    expect(first.summary.byModel[0]).toMatchObject({ errored: 1, erroredIds: ['hello-file'], scored: 1, strictPassRate: 0.5, passRate: 1 });

    const again = await runBench(opts);
    expect(again).toMatchObject({ planned: 0, ran: 0, skippedDone: 2 });

    failPrepareFor = null;
    const retry = await runBench({ ...opts, retryErrors: true });
    expect(retry).toMatchObject({ planned: 1, ran: 1, skippedDone: 1 });
    expect(readResults(out)).toHaveLength(3); // append-only; the latest line per key wins
    const latest = latestRecords(readResults(out)).find((x) => x.taskId === 'hello-file')!;
    expect(latest).toMatchObject({ passed: true, error: null });
    expect(retry.summary.byModel[0]).toMatchObject({ tasks: 2, passed: 2, errored: 0 });
    expect(JSON.parse(fs.readFileSync(retry.files.run, 'utf8'))).toHaveLength(3);
  });

  it('respects the concurrency limit, --limit (stable id order) and --task', async () => {
    const dir = path.join(out, 'tasks');
    for (let i = 1; i <= 6; i += 1) fs.cpSync(path.join(TB_DIR, 'hello-file'), path.join(dir, `t${i}`), { recursive: true });
    const agent = new FakeAgent(() => outcome(), 25);
    const r = await runBench({ adapter: tbAdapter(), agent, tasksSource: dir, models: [GLM, KIMI], outDir: path.join(out, 'o1'), concurrency: 3, defaultTimeoutMs: 60_000, ...quiet });
    expect(r.ran).toBe(12);
    expect(agent.maxActive).toBe(3);
    const limited = new FakeAgent();
    const r2 = await runBench({ adapter: tbAdapter(), agent: limited, tasksSource: dir, models: [GLM], outDir: path.join(out, 'o2'), concurrency: 8, limit: 2, defaultTimeoutMs: 60_000, ...quiet });
    expect(r2.results.map((x) => x.taskId).sort()).toEqual(['t1', 't2']);
    const r3 = await runBench({ adapter: tbAdapter(), agent: new FakeAgent(), tasksSource: dir, models: [GLM], outDir: path.join(out, 'o3'), concurrency: 1, taskIds: ['t5'], defaultTimeoutMs: 60_000, ...quiet });
    expect(r3.results.map((x) => x.taskId)).toEqual(['t5']);
    await expect(runBench({ adapter: tbAdapter(), agent: new FakeAgent(), tasksSource: dir, models: [GLM], outDir: path.join(out, 'o4'), concurrency: 1, taskIds: ['nope'], defaultTimeoutMs: 1000, ...quiet })).rejects.toThrow(/unknown task id\(s\): nope/);
  });

  it('the cost cap stops starting tasks; a stop (SIGINT) writes no record for the interrupted task', async () => {
    const dir = path.join(out, 'tasks');
    for (let i = 1; i <= 4; i += 1) fs.cpSync(path.join(TB_DIR, 'hello-file'), path.join(dir, `t${i}`), { recursive: true });
    const capped = await runBench({ adapter: tbAdapter(), agent: new FakeAgent(() => outcome({ costUsd: 1 })), tasksSource: dir, models: [GLM], outDir: path.join(out, 'cap'), concurrency: 1, maxUsd: 2, defaultTimeoutMs: 60_000, ...quiet });
    expect(capped).toMatchObject({ ran: 2, stopped: 2 });
    let stop = false;
    const agent = new FakeAgent((req) => { if (req.task.id === 't2') stop = true; return outcome(); });
    const sb = new FakeSandbox();
    const r = await runBench({ adapter: tbAdapter(sb), agent, tasksSource: dir, models: [GLM], outDir: path.join(out, 'stop'), concurrency: 1, defaultTimeoutMs: 60_000, stopRequested: () => stop, ...quiet });
    expect(r.results.map((x) => x.taskId)).toEqual(['t1']);
    expect(r.stopped).toBe(3);
    expect(sb.removed).toHaveLength(2); // the interrupted task's container was still torn down
    expect(agent.requests.find((q) => q.task.id === 't2')!.stopRequested!()).toBe(true);
  });

  it('agent failures: a runner that never started → no verdict; a loop that threw or overran → still graded', async () => {
    const sb = new FakeSandbox();
    const agent = new FakeAgent(async (req) => {
      if (req.task.id === 'hello-file' && req.model === 'glm-5.3') throw new Error('the session shell did not bind (fixture)');
      if (req.task.id === 'hello-file') return outcome({ error: 'loop crashed (fixture)', claimedSuccess: null, claimSource: 'none', finishStatus: null });
      if (req.model === 'glm-5.3') return new Promise(() => {}); // never returns
      return outcome();
    });
    const r = await runBench({ adapter: tbAdapter(sb), agent, tasksSource: TB_DIR, models: [GLM, KIMI], outDir: out, concurrency: 4, defaultTimeoutMs: 60_000, timeoutMultiplier: 0.0001, hardTimeoutGraceMs: 30, ...quiet });
    const get = (t: string, m: string) => r.results.find((x) => x.taskId === t && x.model === m)!;
    expect(get('hello-file', 'glm-5.3')).toMatchObject({ passed: null, verifier: null, errorStage: 'agent', error: expect.stringMatching(/did not bind/) });
    expect(get('hello-file', 'kimi-k3')).toMatchObject({ passed: true, errorStage: 'agent', error: 'loop crashed (fixture)', agentClaimedSuccess: null });
    expect(get('offline-build', 'glm-5.3')).toMatchObject({ timedOut: true, errorStage: 'agent', error: expect.stringMatching(/did not stop within/), agentClaimedSuccess: null });
    expect(get('offline-build', 'glm-5.3').verifier).not.toBeNull();
    expect(r.summary.overall.agentErrors).toBe(2);
    expect(sb.removed).toHaveLength(4);
  });
});

describe('runBench — SWE-bench fixtures through the real adapter', () => {
  it('collects the diff into predictions, leaves verdicts pending, and `bench ingest` fills them from the official harness report', async () => {
    const sb = new FakeSandbox();
    sb.headFor = (c) => (c.startsWith('digby-code-00000001') || c.startsWith('digby-code-00000003') ? '1'.repeat(40) : '3'.repeat(40));
    sb.diffFor = () => 'diff --git a/toy_lib.py b/toy_lib.py\n+fix\n';
    const adapter = new SweBenchAdapter({ sandbox: sb, hostRun: async () => ({ code: 0, stdout: '', stderr: '' }), env: 'image', verifier: 'predictions', newSessionId: sequentialSessionIds() });
    const agent = new FakeAgent((req) => outcome({ claimedSuccess: req.task.id.endsWith('-1') }));
    const r = await runBench({ adapter, agent, tasksSource: SWE_FILE, models: [GLM], outDir: out, concurrency: 1, defaultTimeoutMs: 60_000, ...quiet });
    expect(r.ran).toBe(2);
    expect(agent.requests.every((q) => !/GOLD-PATCH-MARKER|TEST-PATCH-MARKER|HINTS-MARKER/.test(q.prompt))).toBe(true);
    const rows = readResults(out);
    expect(rows.every((x) => x.passed === null && x.verifier?.status === 'pending')).toBe(true);
    expect(rows[0].artifacts).toMatchObject({ patchBytes: 42, predictions: 'predictions-glm-5.3.jsonl' });
    expect((rows[0].artifacts as any).patch).toBeUndefined(); // the patch itself stays out of results.jsonl
    expect(r.summary.byModel[0]).toMatchObject({ pending: 2, errored: 0, scored: 0, passRate: null, falseSuccessRate: null });
    expect(fs.readFileSync(path.join(out, 'predictions-glm-5.3.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(fs.readFileSync(r.files.report, 'utf8')).toContain('Pending: `example-org__toy-lib-1`, `example-org__toy-lib-2`');

    // The official harness's run summary (its file name carries model_name_or_path, dots and all).
    const harnessSummary = path.join(out, 'digby-glm-5.3.eval-1.json');
    fs.writeFileSync(harnessSummary, JSON.stringify({ resolved_ids: ['example-org__toy-lib-2'], unresolved_ids: ['example-org__toy-lib-1'], error_ids: [] }));
    const ing = await ingestSweHarness(out, harnessSummary);
    expect(ing).toEqual({ updated: 2, stillPending: 0, errors: 0 });
    const latest = latestRecords(readResults(out));
    expect(latest.find((x) => x.taskId === 'example-org__toy-lib-1')).toMatchObject({ passed: false, agentClaimedSuccess: true, verifier: { kind: 'swebench-harness', status: 'failed', canonical: true }, ingestedAt: expect.any(String) });
    const s = JSON.parse(fs.readFileSync(path.join(out, 'summary.json'), 'utf8'));
    expect(s.byModel[0]).toMatchObject({ scored: 2, passed: 1, claimed: 1, falseSuccess: 1, falseSuccessRate: 1, pending: 0 });
    // Idempotent: nothing pending any more.
    expect(await ingestSweHarness(out, harnessSummary)).toEqual({ updated: 0, stillPending: 0, errors: 0 });
  });

  it('loadHarnessVerdicts reads a harness log directory (model dir / instance dir / report.json)', () => {
    const d = path.join(out, 'logs', 'run_evaluation', 'r1', 'digby-kimi-k3', 'a__b-1');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'report.json'), JSON.stringify({ 'a__b-1': { resolved: true } }));
    const v = loadHarnessVerdicts(path.join(out, 'logs', 'run_evaluation', 'r1'));
    expect([...v.entries()]).toEqual([['digby-kimi-k3\u0000a__b-1', 'passed']]);
    expect(() => loadHarnessVerdicts(path.join(out, 'missing.json'))).toThrow(/not found/);
  });
});

describe('summary + report', () => {
  const rec = (o: Partial<TaskResult>): TaskResult => ({
    schema: 1, suite: 'terminal-bench', taskId: 't', model: 'm', modelSpec: 'm', modelsUsed: [], passed: true, reward: 1,
    verifier: { kind: 'harbor-tests', status: 'passed', canonical: true }, agentClaimedSuccess: true, claimSource: 'finish_run',
    finishStatus: 'done', finishUnverifiedClaims: 0, steps: 5, inTokens: 10, outTokens: 5, costUsd: 0.01, wallMs: 1000, agentMs: 900,
    verifyMs: 100, timedOut: false, workdirMode: 'link', error: null, errorStage: null, startedAt: 'x', finishedAt: 'y', ...o,
  });

  it('false-success = claimed-done-but-failed / claimed-done; errors and pending stay out of the pass rate', () => {
    const s = summarize([
      rec({ taskId: 'a' }),
      rec({ taskId: 'b', passed: false, reward: 0, verifier: { kind: 'harbor-tests', status: 'failed', canonical: true } }),
      rec({ taskId: 'c', passed: false, agentClaimedSuccess: false, claimSource: 'prose', verifier: { kind: 'harbor-tests', status: 'failed', canonical: true } }),
      rec({ taskId: 'd', passed: true, agentClaimedSuccess: false }),
      rec({ taskId: 'e', passed: null, verifier: null, error: 'boom', errorStage: 'prepare', costUsd: null, steps: null }),
      rec({ taskId: 'f', passed: null, verifier: { kind: 'swebench-predictions', status: 'pending', canonical: true } }),
      rec({ taskId: 'a', model: 'other', passed: false, verifier: { kind: 'swebench-local-noncanonical', status: 'failed', canonical: false } }),
    ], new Date('2026-11-19T00:00:00Z'));
    const m = s.byModel.find((x) => x.model === 'm')!;
    expect(m).toMatchObject({ tasks: 6, scored: 4, passed: 2, failed: 2, errored: 1, pending: 1, passRate: 0.5, strictPassRate: 0.4, claimed: 2, falseSuccess: 1, falseSuccessRate: 0.5, unclaimedPasses: 1, falseSuccessIds: ['b'], erroredIds: ['e'], pendingIds: ['f'], costKnown: 5 });
    expect(m.claimSources).toEqual({ finish_run: 5, prose: 1 });
    expect(s.allCanonical).toBe(false);
    expect(s.overall.tasks).toBe(7);
    const md = renderReport(s, { tasksSource: '/data/tb2', revision: 'abc1234', flags: { effortCap: 'product default' }, skipped: [{ id: 'x', reason: 'multi-container task' }] });
    expect(md).toContain('# Digby benchmark baseline — terminal-bench');
    expect(md).toContain('**Warning:** some verdicts come from a **non-canonical** verifier');
    expect(md).toContain('**False-success rate** = false successes / claimed done');
    expect(md).toContain('| m | 6 | 4 | 2 | 50.0% | 40.0% | 2 | 1 | 50.0% | 1 | 1 |');
    expect(md).toContain('| all | 7 |');
    expect(md).toContain('`x`: multi-container task');
    expect(md).toContain('Digby revision `abc1234`');
  });

  it('latestRecords keeps the last line per (suite, task, model)', () => {
    const l = latestRecords([rec({ passed: null }), rec({ passed: true }), rec({ model: 'n' })]);
    expect(l).toHaveLength(2);
    expect(l.find((x) => x.model === 'm')!.passed).toBe(true);
  });

  it('writeSummaryAndReport works from results.jsonl alone (bench report)', async () => {
    const a = new JsonlAppender(path.join(out, 'results.jsonl'));
    await a.append(rec({ taskId: 'a' }));
    fs.appendFileSync(path.join(out, 'results.jsonl'), '{"half a line'); // a crash mid-append
    const s = writeSummaryAndReport(out, new Date('2026-11-19T00:00:00Z'));
    expect(s.overall.tasks).toBe(1);
    expect(fs.readFileSync(path.join(out, 'report.md'), 'utf8')).toContain('| m | 1 | 1 | 1 | 100.0% |');
    // The next append starts on a fresh line.
    await new JsonlAppender(path.join(out, 'results.jsonl')).append(rec({ taskId: 'b' }));
    expect(readResults(out).map((x) => x.taskId)).toEqual(['a', 'b']);
    expect(() => parseJsonl('{"a":1}\n{bad\n{"b":2}')).toThrow(/line 2/);
  });
});

describe('claim — what the agent reported', () => {
  it('reads the typed finish_run status first (model-filed or nudged)', () => {
    expect(classifyClaim({ finishRun: { source: 'model', status: 'done', unverified: 1 }, finalText: 'I could not finish' }, { timedOut: false, errored: false }))
      .toEqual({ claimedSuccess: true, claimSource: 'finish_run', finishStatus: 'done', finishUnverifiedClaims: 1 });
    expect(classifyClaim({ finishRun: { source: 'nudged', status: 'partial' }, finalText: 'All tests pass.' }, { timedOut: false, errored: false }))
      .toMatchObject({ claimedSuccess: false, claimSource: 'finish_run', finishStatus: 'partial' });
    expect(classifyClaim({ finishRun: { source: 'model', status: 'blocked' } }, { timedOut: true, errored: false }).claimedSuccess).toBe(false);
  });

  it('falls back to a conservative reading of the final answer; a timed-out or dead run claimed nothing', () => {
    expect(classifyClaim({ finishRun: { source: 'auto', status: null }, finalText: 'Implemented the fix; all tests pass.' }, { timedOut: false, errored: false }))
      .toMatchObject({ claimedSuccess: true, claimSource: 'prose' });
    expect(classifyClaim({ finalText: 'Done, but one test still fails.' }, { timedOut: false, errored: false })).toMatchObject({ claimedSuccess: false, claimSource: 'prose' });
    expect(classifyClaim({ finalText: 'The task is complete.' }, { timedOut: true, errored: false })).toMatchObject({ claimedSuccess: false, claimSource: 'none' });
    expect(classifyClaim({ finalText: 'Done.', modelErrored: true }, { timedOut: false, errored: false })).toMatchObject({ claimedSuccess: false, claimSource: 'none' });
    expect(classifyClaim(null, { timedOut: false, errored: true })).toMatchObject({ claimedSuccess: null, claimSource: 'none' });
    expect(proseClaimsSuccess('I was unable to build it. Implemented a partial workaround.')).toBe(false);
    expect(proseClaimsSuccess('Here is what I looked at.')).toBe(false);
    expect(proseClaimsSuccess('The file has been created and the task is done.')).toBe(true);
    expect(proseClaimsSuccess('')).toBe(false);
  });
});

describe('createDigbyAgentRunner — the real loop, headless, wired like the trajectory harness', () => {
  const ws: PreparedWorkspace = { sessionId: '00000001-0000-4000-8000-000000000000', worktree: '/srv/ws/worktrees/s', container: 'digby-code-00000001-000', image: 'img', taskWorkdir: '/app', workdirMode: 'link', notes: [] };
  const req = (o: Partial<AgentRunRequest> = {}): AgentRunRequest => ({ task: { id: 't', suite: 'terminal-bench' }, workspace: ws, prompt: 'do the task', model: 'kimi-k3', timeoutMs: 60_000, ...o });
  function deps(over: Partial<DigbyAgentDeps> = {}): DigbyAgentDeps & { inputs: any[]; binds: string[] } {
    const inputs: any[] = [];
    const binds: string[] = [];
    return {
      inputs,
      binds,
      runCodingAgent: async (input) => { inputs.push(input); return { finalText: 'Done.', stepsUsed: 12, finishRun: { source: 'model', status: 'done', unverified: 0 } }; },
      createUsage: () => ({ snapshot: () => ({ totalInTokens: 5000, totalOutTokens: 800, totalCostUsd: 0.42, agents: [{ model: 'kimi-k3' }, { model: 'deepseek-flash', role: 'helper' }, { model: 'kimi-k3' }] }) }),
      codingProfile: { kind: 'coding', maxSteps: 200, workspaceTools: true },
      bindSessionContainer: async (sid) => { binds.push(sid); return true; },
      ...over,
    };
  }

  it('binds the session shell to the task container first, then runs an unattended, memory-isolated coding run', async () => {
    const d = deps();
    const o = await createDigbyAgentRunner({ deps: d, effortCap: 'high', noWebTools: true, maxSteps: 50 }).run(req());
    expect(d.binds).toEqual([ws.sessionId]);
    const input = d.inputs[0];
    expect(input).toMatchObject({
      worktree: ws.worktree, sessionId: ws.sessionId, userId: BENCH_SYNTHETIC_USER_ID, permissionMode: 'auto', model: 'kimi-k3',
      provider: 'blank', machineTriggered: true, projectMemoryIsolated: true, userMessage: 'do the task', history: [], effortCap: 'high', noWebTools: true,
      profile: { kind: 'coding', maxSteps: 50, workspaceTools: true },
    });
    expect(input.projectId).toMatch(/^[0-9a-f-]{36}$/);
    expect(input.repoUrl).toBeUndefined();
    expect(input.isCancelled()).toBe(false);
    expect(o).toEqual({
      finalText: 'Done.', claimedSuccess: true, claimSource: 'finish_run', finishStatus: 'done', finishUnverifiedClaims: 0, steps: 12,
      inTokens: 5000, outTokens: 800, costUsd: 0.42, modelsUsed: ['kimi-k3', 'deepseek-flash'], timedOut: false, modelErrored: false,
    });
    const plain = deps();
    await createDigbyAgentRunner({ deps: plain, userId: 'abcdef12-0000-4000-8000-000000000000' }).run(req());
    expect(plain.inputs[0]).toMatchObject({ userId: 'abcdef12-0000-4000-8000-000000000000', profile: { maxSteps: 200 } });
    expect(plain.inputs[0].effortCap).toBeUndefined();
    expect(plain.inputs[0].noWebTools).toBeUndefined();
  });

  it('refuses to run when the shell does not bind (no host fallback); cancels at the timeout; maps a crash', async () => {
    const unbound = deps({ bindSessionContainer: async () => false });
    await expect(createDigbyAgentRunner({ deps: unbound }).run(req())).rejects.toThrow(/did not bind to task container digby-code-00000001-000/);
    expect(unbound.inputs).toHaveLength(0);
    let seenCancel = false;
    const slow = deps({ runCodingAgent: async (input) => { await new Promise((r) => setTimeout(r, 1200)); seenCancel = input.isCancelled(); return { finalText: 'partial work', stepsUsed: 3 }; } });
    const o = await createDigbyAgentRunner({ deps: slow }).run(req({ timeoutMs: 1000 }));
    expect(seenCancel).toBe(true);
    expect(o).toMatchObject({ timedOut: true, claimedSuccess: false, claimSource: 'none', steps: 3 });
    let stop = false;
    const stopper = deps({ runCodingAgent: async (input) => { stop = true; return { finalText: input.isCancelled() ? 'stopped' : 'x' }; } });
    expect((await createDigbyAgentRunner({ deps: stopper }).run(req({ stopRequested: () => stop }))).finalText).toBe('stopped');
    const crash = deps({ runCodingAgent: async () => { throw new Error('provider exploded'); } });
    expect(await createDigbyAgentRunner({ deps: crash }).run(req())).toMatchObject({ error: 'provider exploded', claimedSuccess: null, costUsd: 0.42 });
    expect(outcomeFromResult({ finalText: 'All done, tests pass.', modelErrored: true, stepsUsed: 2 }, null, { timedOut: false })).toMatchObject({ modelErrored: true, claimedSuccess: false, inTokens: null, modelsUsed: [] });
  });
});

describe('cli', () => {
  it('parses the runner command line (repeatable / comma models, defaults, implicit run)', () => {
    const p = parseCliArgs(['--suite', 'terminal-bench', '--tasks=./tb2', '--model', 'glm-5.3', '--model', 'kimi-k3,seat:coding_default', '--concurrency', '4', '--limit', '10', '--no-web', '--effort-cap', 'high', '--max-usd', '25']);
    expect(p.command).toBe('run');
    const { config, errors } = buildRunConfig(p);
    expect(errors).toEqual([]);
    expect(config).toMatchObject({
      suite: 'terminal-bench', tasks: './tb2', models: ['glm-5.3', 'kimi-k3', 'seat:coding_default'], concurrency: 4, limit: 10, noWeb: true,
      effortCap: 'high', maxUsd: 25, out: path.join('bench-out', 'terminal-bench'), defaultTimeoutMs: 3_600_000, timeoutMultiplier: 1,
      retryErrors: false, allowSeatFallback: false, mountMode: 'volume', sweEnv: 'image', sweVerifier: 'predictions',
    });
    const swe = buildRunConfig(parseCliArgs(['run', '--suite', 'swe-bench-verified', '--tasks', 'x.jsonl', '--model', 'glm-5.3', '--swe-verifier', 'local', '--swe-env', 'clone', '--out', 'o', '--retry-errors']));
    expect(swe.config).toMatchObject({ suite: 'swe-bench-verified', sweVerifier: 'local', sweEnv: 'clone', out: 'o', retryErrors: true });
  });

  it('reports every bad option at once', () => {
    const { config, errors } = buildRunConfig(parseCliArgs(['--suite', 'nope', '--concurrency', '0', '--swe-verifier', 'magic', '--bogus', '1', '--effort-cap', 'max', 'stray']));
    expect(config).toBeNull();
    expect(errors).toEqual(expect.arrayContaining([
      'unknown option --bogus',
      'unexpected argument "1"',
      'unexpected argument "stray"',
      expect.stringMatching(/--suite must be one of terminal-bench \| swe-bench-verified/),
      expect.stringMatching(/--tasks is required/),
      expect.stringMatching(/--model is required/),
      expect.stringMatching(/--concurrency must be an integer in \[1, 64\]/),
      expect.stringMatching(/--effort-cap must be low \| medium \| high/),
      expect.stringMatching(/--swe-verifier must be one of predictions \| harness \| local/),
    ]));
    expect(parseCliArgs(['frobnicate']).errors).toEqual(['unknown command "frobnicate"']);
    expect(parseCliArgs(['--help']).command).toBe('help');
  });

  it('resolves seat:<role> through the seat resolver; plain specs pass through', async () => {
    const models = await resolveModels(['glm-5.3', 'gw:kimi-k3', 'seat:coding_default'], async (role) => (role === 'coding_default' ? 'glm-5.3' : ''));
    expect(models).toEqual([{ label: 'glm-5.3', spec: 'glm-5.3' }, { label: 'gw:kimi-k3', spec: 'gw:kimi-k3' }, { label: 'seat:coding_default', spec: 'glm-5.3' }]);
    await expect(resolveModels(['seat:nothing'], async () => '')).rejects.toThrow(/resolved to no model/);
  });

  it('validate and report run offline', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await main(['validate', '--suite', 'terminal-bench', '--tasks', TB_DIR])).toBe(0);
      expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/terminal-bench: 2 runnable task\(s\), 1 unsupported/);
      expect(await main(['validate', '--suite', 'swe-bench-verified', '--tasks', SWE_FILE])).toBe(0);
      expect(await main(['validate', '--suite', 'swe-bench-verified', '--tasks', path.join(TB_DIR, 'hello-file', 'task.toml')])).toBe(1);
      expect(await main(['validate', '--tasks', SWE_FILE])).toBe(2);
      fs.writeFileSync(path.join(out, 'results.jsonl'), '');
      expect(await main(['report', '--out', out])).toBe(0);
      expect(fs.existsSync(path.join(out, 'report.md'))).toBe(true);
      expect(await main(['report'])).toBe(2);
      expect(await main(['ingest', '--out', out])).toBe(2);
      expect(await main(['help'])).toBe(0);
    } finally {
      log.mockRestore();
    }
  });
});
