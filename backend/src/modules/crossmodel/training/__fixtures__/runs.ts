/**
 * ENG-17 — fixture runs, one per durable shape, as the loader would assemble
 * them. Secrets are passed IN by the test (generated at test time — never a
 * literal key in the repo).
 */

import type { RunSource } from '../trajectory-builder';

const T0 = Date.parse('2026-11-10T10:00:00.000Z');
export const at = (s: number): string => new Date(T0 + s * 1000).toISOString();

export const OWNER = 'aaaaaaaa-1111-4111-8111-000000000001';
export const CODING_CHAT = 'cccccccc-2222-4222-8222-000000000001';
export const PLAIN_CHAT = 'dddddddd-3333-4333-8333-000000000001';

/** A coding run with its durable event log: a worker, a verify that goes red then green, a guard reject-back, an approval. */
export function codingRunWithEvents(opts: { secret: string; email?: string; password?: string }): RunSource {
  const ev = (seq: number, type: string, payload: unknown) => ({ seq, type, payload, createdAt: at(seq) });
  return {
    kind: 'coding',
    runId: 'run-coding-1',
    chatId: CODING_CHAT,
    userId: OWNER,
    role: 'coding',
    trigger: 'user',
    status: 'completed',
    createdAt: at(0),
    startedAt: at(0),
    finishedAt: at(100),
    attempts: 1,
    model: 'glm-5.3',
    checkpoint: { version: 1, terminal: true, status: 'completed', step: 9, stepBudget: 40, compactionCount: 1 },
    history: [
      { id: 'h1', role: 'user', content: 'Earlier: set up the repo', createdAt: at(-500) },
      { id: 'h2', role: 'assistant', content: 'Done — repo is set up.', parts: [{ type: 'text', text: 'Done — repo is set up.' }], createdAt: at(-400) },
    ],
    messages: [
      { id: 'u1', role: 'user', content: `Fix the failing test. My contact is ${opts.email ?? 'nobody'}`, createdAt: at(0.5), metadata: { authorId: OWNER } },
      { id: 'a1', role: 'assistant', content: 'Fixed the test; verify is green.', parts: [], createdAt: at(1), updatedAt: at(100) },
    ],
    events: [
      ev(1, 'init', { model: 'glm-5.3' }),
      ev(2, 'text', { delta: 'Let me look at the test.' }),
      ev(3, 'tool_call', { name: 'run_command', args: { command: `curl -H "Authorization: Bearer ${opts.secret}" https://example.invalid`, password: opts.password ?? 'pw' } }),
      ev(4, 'tool_result', { name: 'run_command', result: `token=${opts.secret}\nexit 0` }),
      ev(5, 'subagent_start', { title: 'Explorer', role: 'explorer', model: 'qwen3.6-flash' }),
      ev(6, 'subagent:tool_call', { name: 'read_file', args: { path: 'src/a.test.ts' } }),
      ev(7, 'subagent:tool_result', { name: 'read_file', result: 'x'.repeat(20_000) }),
      ev(8, 'subagent:text', { delta: 'The assertion is off by one.' }),
      ev(9, 'subagent_end', { title: 'Explorer', summary: 'Off-by-one in the assertion.' }),
      ev(10, 'tool_call', { name: 'verify', args: {} }),
      ev(11, 'tool_result', { name: 'verify', result: 'Verify FAILED at "test": ✓ typecheck (exit 0)  ✓ lint (exit 0)  ✗ test (exit 1)\n--- test output tail ---\n1 failing' }),
      ev(12, 'permission_request', { approvalId: 'ap1', tool: 'edit_file', args: { path: 'src/a.test.ts' } }),
      ev(13, 'tool_call', { name: 'edit_file', args: { path: 'src/a.test.ts' } }),
      ev(14, 'permission_resolved', { approvalId: 'ap1', decision: 'allow' }),
      ev(15, 'tool_result', { name: 'edit_file', result: 'edited' }),
      ev(16, 'tool_call', { name: 'verify', args: {} }),
      ev(17, 'tool_result', { name: 'verify', result: 'Verify PASSED: ✓ typecheck (exit 0)  ✓ lint (exit 0)  ✓ test (exit 0)' }),
      ev(18, 'text', { delta: 'All done, I merged it.' }),
      ev(19, 'guard_marker', { text: '⚠︎ Final answer rejected by the evidence guard (unproven claims) — the run is correcting it before submission.', struckPrev: true }),
      ev(20, 'text', { delta: 'Fixed the test; verify is green.' }),
      ev(21, 'context', { usage: { runId: 'u-1', totalInTokens: 12000, totalOutTokens: 800, totalCachedTokens: 4000, totalCostUsd: 0.0123, turns: 6, estimated: false, agents: [{ agent: 'Digby', model: 'glm-5.3', inTokens: 10000, outTokens: 600, costUsd: 0.01, turns: 4, estimated: false }, { agent: 'Explorer', role: 'explorer', model: 'qwen3.6-flash', inTokens: 2000, outTokens: 200, costUsd: 0.0023, turns: 2, estimated: false }] } }),
      ev(22, 'complete', {}),
    ],
    metrics: [
      { kind: 'guard_strike', meta: { seam: 'final_verdict', kinds: ['merge'] }, createdAt: at(19), runId: 'run-coding-1' },
      { kind: 'guard_miss', meta: { seam: 'final_verdict', outcome: 'clean' }, createdAt: at(21), runId: 'run-coding-1' },
      { kind: 'context_compaction', value: 120, createdAt: at(12) },
      { kind: 'run_spend', value: 0.5, unit: 'usd', createdAt: at(100) }, // ignored: the event usage wins
    ],
    receipts: [{ tool: 'verify', ok: true, ids: { passed: true, failedStage: null }, createdAt: at(17) }],
    feedback: [{ messageId: 'a1', type: 'thumbs_up', createdAt: at(200) }],
    confirmations: [],
    customInstructions: 'Always run the tests.',
  };
}

/** A failed coding run older than the event log: transcript parts only, step budget exhausted, a denied card. */
export function codingRunPartsOnly(): RunSource {
  return {
    kind: 'coding',
    runId: 'run-coding-2',
    chatId: CODING_CHAT,
    userId: OWNER,
    role: 'coding',
    trigger: 'schedule',
    status: 'failed',
    error: 'Provider gave up after 3 retries',
    createdAt: at(1000),
    startedAt: at(1000),
    finishedAt: at(1300),
    attempts: 2,
    model: 'kimi-k3',
    checkpoint: { version: 1, terminal: true, status: 'failed', step: 40, stepBudget: 40, compactionCount: 3 },
    messages: [
      { id: 'u2', role: 'user', content: '[SCHEDULE] nightly upkeep', createdAt: at(1000) },
      {
        id: 'a2', role: 'assistant', content: '', createdAt: at(1001),
        parts: [
          { type: 'text', text: 'Checking the branch.', ts: at(1002) },
          { type: 'tool_call', name: 'git_push', args: { branch: 'main' }, ts: at(1003) },
          { type: 'tool_result', name: 'git_push', result: 'staged for confirmation', ts: at(1004) },
          { type: 'text', text: '[HARNESS] Run ended: the identical narration line was repeated 4× across 4 turns of this run.', marker: 'guard', ts: at(1005) },
        ],
      },
    ],
    metrics: [
      { kind: 'machine_run_would_cut', meta: { overMin: 12 }, createdAt: at(1300) },
      { kind: 'run_context_fill', value: 140000, meta: { model: 'kimi-k3', fillRatio: 1.07 }, createdAt: at(1300) },
      { kind: 'merge_gate_failure', meta: { gate: 'ci_red' }, createdAt: at(1200) },
      { kind: 'run_tokens_in', value: 5000, meta: { model: 'kimi-k3' }, createdAt: at(1300) },
      { kind: 'run_tokens_out', value: 300, meta: { model: 'kimi-k3' }, createdAt: at(1300) },
    ],
    receipts: [],
    feedback: [],
    confirmations: [{ tool: 'git_push', status: 'cancelled', triggeredBy: 'admin_policy', createdAt: at(1004), resolvedAt: at(1100) }],
  };
}

/** A plain chat turn: a struck draft, a browser_task, the Double Checker, thumbs down, an allowed card. */
export function chatRun(opts: { secret: string; email?: string; phone?: string }): RunSource {
  return {
    kind: 'chat',
    runId: 'msg-chat-1',
    chatId: PLAIN_CHAT,
    userId: OWNER,
    role: 'chat',
    trigger: 'user',
    status: null,
    createdAt: at(2000),
    startedAt: at(2000),
    finishedAt: at(2060),
    model: 'deepseek-flash',
    history: [{ id: 'hc1', role: 'user', content: 'hi', createdAt: at(1900) }, { id: 'hc2', role: 'assistant', content: 'Hello!', createdAt: at(1901) }],
    messages: [
      { id: 'cu1', role: 'user', content: `Book the table and email ${opts.email ?? 'x'} or call ${opts.phone ?? 'x'}`, createdAt: at(2000) },
      {
        id: 'msg-chat-1', role: 'assistant', content: 'Booked for 7pm.', createdAt: at(2001), updatedAt: at(2060),
        metadata: { engine: 'agent', models: { digby: { modelUsed: 'deepseek-flash' }, double_checker: { modelUsed: 'glm-5.3' } }, depth: { spentUsd: 0.004 }, check: { state: 'checked', verdict: { material: true, source: 'checker' } } },
        parts: [
          { type: 'text', text: 'I booked it already!', struck: true, ts: at(2002) },
          { type: 'text', text: '⚠︎ Final answer rejected by the evidence guard (unproven claims).', marker: 'guard', ts: at(2003) },
          { type: 'tool_call', name: 'browser_task', args: { task: 'book a table', api_key: opts.secret }, ts: at(2004) },
          { type: 'tool_result', name: 'browser_task', result: `Booked. Confirmation sent to ${opts.email ?? 'x'}`, ts: at(2040) },
          { type: 'image', mediaType: 'image/png', data: 'AAAA'.repeat(100), source: 'browser', name: 'final.png', ts: at(2041) },
          { type: 'tool_call', name: 'send_email', args: { to: opts.email ?? 'x', body: 'Booked' }, ts: at(2042) },
          { type: 'tool_result', name: 'send_email', result: 'sent', ts: at(2050) },
          { type: 'text', text: 'Booked for 7pm.', ts: at(2055) },
        ],
      },
    ],
    metrics: [{ kind: 'chat_phantom_web_claim', createdAt: at(2003) }],
    receipts: [],
    feedback: [{ messageId: 'msg-chat-1', type: 'thumbs_down', reason: 'wrong', createdAt: at(2100) }, { messageId: 'other-row', type: 'thumbs_up', createdAt: at(2100) }],
    confirmations: [{ tool: 'send_email', status: 'consumed', createdAt: at(2042), resolvedAt: at(2048) }],
    customInstructions: null,
  };
}

/** A supervisor chat turn driving the computer agent (machine wake). */
export function computerRun(): RunSource {
  return {
    kind: 'chat',
    runId: 'msg-chat-2',
    chatId: PLAIN_CHAT,
    userId: OWNER,
    role: 'fleet_supervisor',
    trigger: 'hook',
    createdAt: at(3000),
    startedAt: at(3000),
    finishedAt: at(3030),
    model: 'glm-5.3',
    messages: [
      { id: 'cu2', role: 'user', content: '[WAKE] check the mac screen', createdAt: at(3000) },
      {
        id: 'msg-chat-2', role: 'assistant', content: 'Screen shows the build finished.', createdAt: at(3001), updatedAt: at(3030),
        metadata: { engine: 'agent', origin: 'hook', models: { digby: { modelUsed: 'glm-5.3' } } },
        parts: [
          { type: 'tool_call', name: 'computer_task', args: { task: 'look at the screen' } },
          { type: 'tool_result', name: 'computer_task', result: 'The build window says SUCCESS.' },
          { type: 'text', text: 'Screen shows the build finished.' },
        ],
      },
    ],
  };
}

/** A legacy pipeline answer (no parts) whose provider failed. */
export function legacyChatRun(): RunSource {
  return {
    kind: 'chat',
    runId: 'msg-chat-3',
    chatId: PLAIN_CHAT,
    userId: OWNER,
    role: 'chat',
    trigger: 'user',
    createdAt: at(4000),
    messages: [
      { id: 'cu3', role: 'user', content: 'what is 2+2', createdAt: at(4000) },
      { id: 'msg-chat-3', role: 'assistant', content: 'Sorry — I could not get an answer this time.', createdAt: at(4001), metadata: { models: { digby: { modelUsed: 'x' } }, providerError: { status: 429, kind: 'rate_limit' } } },
    ],
  };
}

export const ALL_FIXTURES = (secret: string) => [codingRunWithEvents({ secret, email: 'person@example.org' }), codingRunPartsOnly(), chatRun({ secret, email: 'person@example.org', phone: '+1 415 555 0134' }), computerRun(), legacyChatRun()];
