import {
  buildPlainToolFailureMeta,
  buildTurnToolSummary,
  classifyToolResultStatus,
  PLAIN_TOOL_FAILURE_MAX_TOOLS,
  TURN_TOOL_SUMMARY_MAX_TOOLS,
} from './tool-telemetry';

describe('tool-telemetry — classifyToolResultStatus', () => {
  it('returns { ok: true } with optional rounded durationMs when okForHygiene is true', () => {
    expect(classifyToolResultStatus('all good', true)).toEqual({ ok: true });
    expect(classifyToolResultStatus('all good', true, 123.7)).toEqual({ ok: true, durationMs: 124 });
    expect(classifyToolResultStatus('all good', true, -5)).toEqual({ ok: true });
    expect(classifyToolResultStatus('all good', true, Number.NaN)).toEqual({ ok: true });
  });

  it.each([
    ['timeout', 'Error: upstream request timed out after 15000 ms', 'timeout'],
    ['HTTP 504 timeout', 'API Error [HTTP 504]: gateway timeout', 'timeout'],
    ['infra [INFRA]', '[INFRA] container exec transport dropped (ECONNRESET)', 'infra'],
    ['infra MCP unavailable', 'MCP SERVER UNAVAILABLE — connection refused', 'infra'],
    ['infra 503', 'Service unavailable: upstream service is temporarily unavailable (HTTP 503)', 'infra'],
    ['rate_limit 429', 'HTTP 429 Too Many Requests: rate limit exceeded', 'rate_limit'],
    ['rate_limit hourly cap', 'This chat has already generated 3 videos this hour (cap 3/hour per chat). Do not retry this run.', 'rate_limit'],
    ['auth missing_scopes', '{"ok":false,"error":"missing_scopes","message":"re-authenticate in Account"}', 'auth'],
    ['auth 401', 'API Error [HTTP 401]: invalid api key', 'auth'],
    ['validation rejected', '[tool call rejected] malformed JSON arguments', 'validation'],
    ['validation pydantic', '{"detail":[{"loc":["body","date"],"msg":"invalid date format"}]}', 'validation'],
    ['validation plain', 'To set backgroundColor you must set colorRgbFormat=true', 'validation'],
    ['refused harness', '[command REFUSED] sed is not on the read-only allowlist', 'refused'],
    ['refused plan mode', 'Blocked in PLAN mode: gmail_send_email changes data.', 'refused'],
    ['not_found 404', '{"detail":"Group not found"}', 'not_found'],
    ['not_found ENOENT', 'Error: ENOENT: no such file or directory', 'not_found'],
    ['soft_error fallback', '{"ok":false,"message":"unexpected tool state"}', 'soft_error'],
  ])('classifies %s as %s', (_label, raw, expected) => {
    const out = classifyToolResultStatus(raw, false, 420);
    expect(out).toEqual({ ok: false, errorClass: expected, durationMs: 420 });
  });

  it('strips NUL bytes safely without throwing', () => {
    const out = classifyToolResultStatus('Error:\u0000 HTTP 503\u0000 bad gateway', false);
    expect(out).toEqual({ ok: false, errorClass: 'infra' });
  });
});

describe('tool-telemetry — buildTurnToolSummary', () => {
  it('returns undefined when no tool_result parts exist', () => {
    expect(buildTurnToolSummary([])).toBeUndefined();
    expect(buildTurnToolSummary([{ type: 'text', text: 'hi' }, { type: 'tool_call', name: 'web_pipe' }])).toBeUndefined();
  });

  it('aggregates stamped parts and prioritizes failing tools under the 12-tool cap', () => {
    const parts = [
      ...Array.from({ length: 14 }, (_, i) => ({
        type: 'tool_result',
        name: `read_tool_${String(i).padStart(2, '0')}`,
        ok: true,
        result: 'ok',
      })),
      { type: 'tool_result', name: 'web_pipe', ok: false, errorClass: 'timeout', result: 'timed out' },
      { type: 'tool_result', name: 'web_pipe', ok: false, errorClass: 'timeout', result: 'timed out' },
      { type: 'tool_result', name: 'web_pipe', ok: true, result: 'ok' },
      { type: 'tool_result', name: 'send_telegram', ok: false, errorClass: 'auth', result: '401 unauthorized' },
    ];
    const summary = buildTurnToolSummary(parts)!;
    expect(summary.total).toBe(18);
    expect(summary.failed).toBe(3);
    expect(Object.keys(summary.byTool)).toHaveLength(TURN_TOOL_SUMMARY_MAX_TOOLS);
    expect(summary.byTool.web_pipe).toEqual({ n: 3, fail: 2, errorClass: 'timeout' });
    expect(summary.byTool.send_telegram).toEqual({ n: 1, fail: 1, errorClass: 'auth' });
  });

  it('falls back to soft-error classification on legacy unstamped tool_result parts', () => {
    const summary = buildTurnToolSummary([
      { type: 'tool_result', name: 'gmail_search', result: '{"messages":[{"id":"m1"}]}' },
      { type: 'tool_result', name: 'gmail_send_email', result: '{"ok":false,"error":"missing_scopes"}' },
      { type: 'tool_result', name: 'run_command\u0000', result: '[command REFUSED] blocked' },
    ])!;
    expect(summary).toEqual({
      total: 3,
      failed: 2,
      byTool: {
        gmail_send_email: { n: 1, fail: 1, errorClass: 'auth' },
        run_command: { n: 1, fail: 1, errorClass: 'refused' },
        gmail_search: { n: 1, fail: 0 },
      },
    });
  });
});

describe('tool-telemetry — buildPlainToolFailureMeta', () => {
  it('returns null when failed === 0 (strictly sparse anomaly-only)', () => {
    expect(buildPlainToolFailureMeta({ total: 4, failed: 0, byTool: { web_pipe: { n: 4, fail: 0 } } }, { lane: 'standard' })).toBeNull();
    expect(buildPlainToolFailureMeta(undefined)).toBeNull();
  });

  it('caps failedTools at 6 and strips NUL bytes without emitting user prose', () => {
    const byTool: Record<string, { n: number; fail: number; errorClass?: any }> = {};
    for (let i = 0; i < 8; i += 1) {
      byTool[`tool_${i}`] = { n: i + 1, fail: i + 1, errorClass: 'infra' };
    }
    const meta = buildPlainToolFailureMeta(
      { total: 36, failed: 36, byTool },
      { lane: 'quick', guest: true, model: 'custom:fast-model\u0000' },
    )!;
    expect(meta.lane).toBe('quick');
    expect(meta.guest).toBe(true);
    expect(meta.model).toBe('custom:fast-model');
    expect(meta.totalCalls).toBe(36);
    expect(meta.failedCalls).toBe(36);
    expect(meta.failedTools).toHaveLength(PLAIN_TOOL_FAILURE_MAX_TOOLS);
    expect(meta.failedTools[0]).toEqual({ tool: 'tool_7', errorClass: 'infra' });
  });
});
