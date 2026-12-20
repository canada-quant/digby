/**
 * CHAT-10 — the chat stream for run_python. The live "Ran Python" card needs the
 * program while it runs and the result text when it lands (every other tool
 * only gets a short `detail` snippet and a byte count). A minimal viewer still
 * gets neither (view/minimal-view.ts). A printed URL is computed output, never
 * a Sources chip, and the status line speaks plain English.
 */
import { ChatAgentSSEAdapter, liveToolArgs, liveToolResult, LIVE_PYTHON_CODE_CAP, LIVE_PYTHON_RESULT_CAP } from './sse-adapter';
import { minimalEvent } from '../../crossmodel/view/minimal-view';

function adapter() {
  const events: Array<{ type: string; data: any }> = [];
  const a = new ChatAgentSSEAdapter((type, data) => events.push({ type, data }));
  return { a, events };
}

describe('run_python on the chat stream', () => {
  it('the tool event carries the program (capped) and the files; the done event carries the result text (capped)', () => {
    const { a, events } = adapter();
    a.handle('tool_call', { name: 'run_python', args: { code: 'print(1)', files: ['f1'], timeoutSec: 90 } });
    a.handle('tool_result', { name: 'run_python', result: 'Python finished — exit code 0 · 0.1 s.\n--- stdout (2 chars) ---\n1' });
    const tool = events.find((e) => e.type === 'agent-activity' && e.data.kind === 'tool')!;
    expect(tool.data).toMatchObject({ kind: 'tool', name: 'run_python', args: { code: 'print(1)', files: ['f1'], timeoutSec: 90 } });
    const done = events.find((e) => e.type === 'agent-activity' && e.data.kind === 'tool_done')!;
    expect(done.data.result).toMatch(/^Python finished/);
    expect(done.data.size).toBeGreaterThan(0);
  });

  it('caps what rides the live event', () => {
    expect((liveToolArgs('run_python', { code: 'x'.repeat(LIVE_PYTHON_CODE_CAP + 50) }).args as any).code).toHaveLength(LIVE_PYTHON_CODE_CAP);
    expect(liveToolResult('run_python', 'y'.repeat(LIVE_PYTHON_RESULT_CAP + 50)).result).toHaveLength(LIVE_PYTHON_RESULT_CAP);
  });

  it('every other tool keeps its old event shape (no args, no result)', () => {
    const { a, events } = adapter();
    a.handle('tool_call', { name: 'search_engine', args: { query: 'q' } });
    a.handle('tool_result', { name: 'search_engine', result: 'r' });
    expect(events.filter((e) => e.type === 'agent-activity').map((e) => e.data)).toEqual([
      { kind: 'tool', label: 'Digby', name: 'search_engine', detail: 'q' },
      { kind: 'tool_done', label: 'Digby', name: 'search_engine', size: 1 },
    ]);
  });

  it('a minimal viewer gets neither the program nor the output', () => {
    const tool = minimalEvent('agent-activity', { kind: 'tool', label: 'Digby', name: 'run_python', detail: '', args: { code: 'import secrets', files: ['f1'] } })!;
    expect(JSON.stringify(tool.data)).not.toContain('import secrets');
    const done = minimalEvent('agent-activity', { kind: 'tool_done', label: 'Digby', name: 'run_python', size: 10, result: 'Python finished — top secret output' })!;
    expect(JSON.stringify(done.data)).not.toContain('top secret');
  });

  it('a URL the program printed is never a Sources chip', () => {
    const { a } = adapter();
    a.handle('tool_call', { name: 'run_python', args: { code: 'print("https://example.com/x")' } });
    a.handle('tool_result', { name: 'run_python', result: '--- stdout (22 chars) ---\nhttps://example.com/x' });
    expect(a.collectedSources).toEqual([]);
  });

  it('the status line says Digby is running Python (no tool id)', () => {
    const { a, events } = adapter();
    a.handle('tool_call', { name: 'run_python', args: { code: 'print(1)' } });
    const lines = events.filter((e) => e.type === 'progress').map((e) => e.data.message);
    expect(lines).toContain('Digby is running Python…');
    expect(lines.join(' ')).not.toContain('run_python');
  });
});
