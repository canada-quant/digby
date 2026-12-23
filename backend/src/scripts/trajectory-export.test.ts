/**
 * Sovereign Multi-Turn Trajectory Exporter tests:
 *  - JSON-decoded secret redaction preserving valid JSON inside <tool_call>/<tool_response>
 *  - <think> tag normalization (scratchpad/thought/separate reasoning + drop unterminated)
 *  - Unbroken <tool_call>/<tool_response> pair preservation under head+tail budget compression
 *  - ShareGPT & OpenAI JSONL export + verifiedOnly filter + file write
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  compressTrajectoryTurns,
  exportTrajectoriesToJsonl,
  formatTrajectoryRecord,
  normalizeThinkTags,
  redactTrajectoryText,
  type RawDigbyRun,
  type ShareGptMessage,
  type ShareGptTrajectoryRecord,
  type OpenAiTrajectoryRecord,
} from './trajectory-export';

const FAKE_OPENAI_KEY = ['sk', 'proj', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890abcdef'].join('-');
const FAKE_GH_TOKEN = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyzABCD'].join('_');

describe('redactTrajectoryText — JSON-decoded secret redaction', () => {
  it('redacts secrets inside <tool_call>/<tool_response> JSON without breaking JSON syntax', () => {
    const raw = [
      `User pasted ${FAKE_OPENAI_KEY} earlier.`,
      `<tool_call>\n${JSON.stringify({ name: 'http_get', arguments: { url: 'https://api.example.test', headers: { 'x-api-key': 'raw-header-secret-9999', Authorization: `Bearer ${FAKE_GH_TOKEN}` } } })}\n</tool_call>`,
      `<tool_response>\n${JSON.stringify({ status: 200, api_key: 'returned-secret-value-8888', body: 'ok' })}\n</tool_response>`,
    ].join('\n');

    const { text, count } = redactTrajectoryText(raw);
    expect(count).toBeGreaterThanOrEqual(4);
    expect(text).not.toContain(FAKE_OPENAI_KEY);
    expect(text).not.toContain(FAKE_GH_TOKEN);
    expect(text).not.toContain('raw-header-secret-9999');
    expect(text).not.toContain('returned-secret-value-8888');

    // Embedded JSON blocks MUST remain 100% valid parseable JSON!
    const callJson = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/.exec(text)![1];
    const respJson = /<tool_response>\s*([\s\S]*?)\s*<\/tool_response>/.exec(text)![1];
    expect(() => JSON.parse(callJson)).not.toThrow();
    expect(() => JSON.parse(respJson)).not.toThrow();
    expect(JSON.parse(callJson).arguments.headers['x-api-key']).toBe('[REDACTED]');
    expect(JSON.parse(respJson).api_key).toBe('[REDACTED]');
    expect(JSON.parse(respJson).body).toBe('ok');
  });
});

describe('normalizeThinkTags', () => {
  it('canonicalizes <REASONING_SCRATCHPAD> / <thought> / separate reasoning into <think> and drops unterminated tags', () => {
    expect(normalizeThinkTags('<REASONING_SCRATCHPAD>step 1</REASONING_SCRATCHPAD>\nAnswer.')).toBe('<think>step 1</think>\nAnswer.');
    expect(normalizeThinkTags('<thought>plan</thought>Done.')).toBe('<think>plan</think>Done.');
    expect(normalizeThinkTags('Final answer.', 'check edge case')).toBe('<think>\ncheck edge case\n</think>\nFinal answer.');
    expect(normalizeThinkTags('Visible text. <think>cut off mid-thought')).toBe('Visible text.');
  });
});

describe('compressTrajectoryTurns — head+tail protection & unbroken tool_call/tool_response pairs', () => {
  it('protects head and tail, compresses middle turns to budget, and NEVER splits a tool_call/tool_response pair', () => {
    const pad = 'x'.repeat(400); // ~100 tokens per turn
    const turns: ShareGptMessage[] = [
      { from: 'system', value: 'You are Digby.' },
      { from: 'human', value: 'Fix the failing test suite.' },
      { from: 'gpt', value: `<tool_call>\n${JSON.stringify({ name: 'read_file', arguments: { path: 'a.ts' } })}\n</tool_call>` },
      { from: 'tool', value: `<tool_response>\n{"content":"head tool output"}\n</tool_response>` },
      // Middle tool pairs that should be compressed atomically
      { from: 'gpt', value: `<think>inspect b</think>\n<tool_call>\n${JSON.stringify({ name: 'grep', arguments: { pattern: 'foo', note: pad } })}\n</tool_call>` },
      { from: 'tool', value: `<tool_response>\n{"content":"${pad}"}\n</tool_response>` },
      { from: 'gpt', value: `<tool_call>\n${JSON.stringify({ name: 'edit_file', arguments: { path: 'b.ts', note: pad } })}\n</tool_call>` },
      { from: 'tool', value: `<tool_response>\n{"content":"${pad}"}\n</tool_response>` },
      // Protected tail
      { from: 'gpt', value: `<tool_call>\n${JSON.stringify({ name: 'run_command', arguments: { command: 'npm test' } })}\n</tool_call>` },
      { from: 'tool', value: `<tool_response>\n{"content":"all tests passed"}\n</tool_response>` },
      { from: 'gpt', value: 'Fixed the bug and verified all tests pass.' },
    ];

    const { turns: out, metrics } = compressTrajectoryTurns(turns, {
      targetMaxTokens: 250,
      protectLastNTurns: 2,
    });

    expect(metrics.wasCompressed).toBe(true);
    expect(metrics.turnsRemoved).toBe(4); // both middle (gpt + tool) pairs dropped atomically!
    expect(metrics.compressedTokens).toBeLessThan(metrics.originalTokens);
    // Head & tail preserved intact
    expect(out[0]).toEqual(turns[0]);
    expect(out[1]).toEqual(turns[1]);
    expect(out[out.length - 1]).toEqual(turns[turns.length - 1]);
    // Every remaining <tool_call> gpt turn is immediately followed by a tool turn (zero orphaned pairs!)
    for (let i = 0; i < out.length; i++) {
      if (out[i].from === 'gpt' && out[i].value.includes('<tool_call>')) {
        expect(out[i + 1]?.from).toBe('tool');
      }
      if (out[i].from === 'tool') {
        expect(out[i - 1]?.from).toBe('gpt');
        expect(out[i - 1]?.value).toContain('<tool_call>');
      }
    }
    expect(out.some((t) => t.value.includes('Compressed 4 intermediate turn(s)') && t.value.includes('grep'))).toBe(true);
  });
});

describe('formatTrajectoryRecord & exportTrajectoriesToJsonl (ShareGPT & OpenAI)', () => {
  const sampleRun: RawDigbyRun = {
    runId: 'run-sovereign-1',
    model: 'Digby-Dart-1',
    verified: true,
    completed: true,
    timestamp: '2026-12-21T00:00:00Z',
    turns: [
      { role: 'system', content: 'Sovereign coding assistant.' },
      { role: 'user', content: 'Check auth config.' },
      {
        role: 'assistant',
        reasoning: 'Read the auth module first.',
        content: '',
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'auth.ts', token: FAKE_GH_TOKEN } }],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: `export const k = "${FAKE_OPENAI_KEY}";` },
      { role: 'assistant', content: 'Found a leaked key and rotated it.' },
    ],
  };

  it('exports ShareGPT and OpenAI JSONL, filtering unverified runs and writing clean output file', async () => {
    const shareRec = formatTrajectoryRecord(sampleRun, { format: 'sharegpt' }) as ShareGptTrajectoryRecord;
    expect(shareRec.conversations[2].value).toContain('<think>\nRead the auth module first.\n</think>');
    expect(shareRec.secretsRedacted).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(shareRec)).not.toContain(FAKE_GH_TOKEN);
    expect(JSON.stringify(shareRec)).not.toContain(FAKE_OPENAI_KEY);

    const openaiRec = formatTrajectoryRecord(sampleRun, { format: 'openai' }) as OpenAiTrajectoryRecord;
    expect(openaiRec.messages[2].tool_calls?.[0].function.name).toBe('read_file');
    expect(openaiRec.messages[3].role).toBe('tool');
    expect(openaiRec.messages[3].tool_call_id).toBe(openaiRec.messages[2].tool_calls?.[0].id);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-traj-'));
    try {
      const outPath = path.join(tmpDir, 'out.jsonl');
      const unverified: RawDigbyRun = { ...sampleRun, runId: 'run-unverified', verified: false };
      const res = await exportTrajectoriesToJsonl([sampleRun, unverified], {
        format: 'sharegpt',
        verifiedOnly: true,
        outputPath: outPath,
      });
      expect(res.exported).toBe(1);
      expect(res.skipped).toBe(1);
      const written = await fs.readFile(outPath, 'utf8');
      const lines = written.trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]).runId).toBe('run-sovereign-1');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
