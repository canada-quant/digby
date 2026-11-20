import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { Renderer, colorEnabled, summarizeArgs, summarizeResult } from '../src/render';

function sink(isTTY: boolean) {
  const chunks: string[] = [];
  const s = new Writable({ write(c, _e, cb) { chunks.push(String(c)); cb(); } }) as Writable & { isTTY?: boolean };
  s.isTTY = isTTY;
  return { stream: s, text: () => chunks.join('') };
}
const ESC = '\u001b[';

describe('colorEnabled', () => {
  it('colors only a TTY, honors NO_COLOR, --no-color, TERM=dumb and FORCE_COLOR', () => {
    expect(colorEnabled({ isTTY: true }, {})).toBe(true);
    expect(colorEnabled({ isTTY: false }, {})).toBe(false);
    expect(colorEnabled({ isTTY: true }, { NO_COLOR: '1' })).toBe(false);
    expect(colorEnabled({ isTTY: true }, { NO_COLOR: '' })).toBe(true); // empty NO_COLOR is "unset" per no-color.org
    expect(colorEnabled({ isTTY: true }, {}, true)).toBe(false);
    expect(colorEnabled({ isTTY: true }, { TERM: 'dumb' })).toBe(false);
    expect(colorEnabled({ isTTY: false }, { FORCE_COLOR: '1' })).toBe(true);
    expect(colorEnabled({ isTTY: true }, { FORCE_COLOR: '1', NO_COLOR: '1' })).toBe(false);
  });
});

describe('Renderer', () => {
  const events = [
    { type: 'text', data: { delta: 'Reading the file. ' } },
    { type: 'tool_call', data: { name: 'read_file', args: { path: 'src/app.ts' } } },
    { type: 'tool_result', data: { name: 'read_file', result: 'line one\nline two' } },
    { type: 'tool_call', data: { name: 'run_command', args: { command: 'npm test' } } },
    { type: 'tool_result', data: { name: 'run_command', result: '[command FAILED — exit 1]\nboom' } },
    { type: 'text', data: { delta: 'Done.' } },
    { type: 'complete', data: { finalText: 'Done.' } },
  ];

  it('TTY: streams text, compact colored tool lines, failures marked', () => {
    const out = sink(true);
    const err = sink(true);
    const r = new Renderer({ out: out.stream, err: err.stream, env: {} });
    for (const e of events) r.event(e);
    const t = out.text();
    expect(t).toContain(ESC);
    expect(t).toContain('Reading the file.');
    expect(t).toMatch(/> .*read_file.* .*src\/app\.ts/);
    expect(t).toMatch(/x \[command FAILED — exit 1\]/);
    // finalText is not printed again after it streamed
    expect(t.match(/Done\./g)?.length).toBe(1);
  });

  it('non-TTY and NO_COLOR: identical content, zero escape codes', () => {
    for (const [isTTY, env] of [[false, {}], [true, { NO_COLOR: '1' }]] as const) {
      const out = sink(isTTY);
      const r = new Renderer({ out: out.stream, err: sink(isTTY).stream, env });
      for (const e of events) r.event(e);
      expect(out.text()).not.toContain(ESC);
      expect(out.text()).toContain('> read_file src/app.ts');
    }
  });

  it('--json: one JSON object per event on stdout, human notes on stderr', () => {
    const out = sink(true);
    const err = sink(true);
    const r = new Renderer({ out: out.stream, err: err.stream, env: {}, json: true });
    for (const e of events) r.event(e);
    r.info('a note');
    r.warn('careful');
    const lines = out.text().trim().split('\n');
    expect(lines).toHaveLength(events.length);
    expect(lines.map((l) => JSON.parse(l).type)).toEqual(events.map((e) => e.type));
    expect(out.text()).not.toContain(ESC);
    expect(err.text()).toContain('a note');
    expect(err.text()).toContain('warning: careful');
  });

  it('prints a final answer that never streamed, and errors on stderr', () => {
    const out = sink(false);
    const err = sink(false);
    const r = new Renderer({ out: out.stream, err: err.stream, env: {} });
    r.event({ type: 'complete', data: { finalText: 'All set.' } });
    r.event({ type: 'error', data: { message: 'model unavailable' } });
    expect(out.text()).toContain('All set.');
    expect(err.text()).toContain('error: model unavailable');
  });

  it('hides progress and workspace ops unless verbose', () => {
    const quiet = sink(false);
    new Renderer({ out: quiet.stream, err: sink(false).stream, env: {} }).event({ type: 'workspace_op', data: { method: 'exec', params: { command: 'ls' } } });
    expect(quiet.text()).toBe('');
    const loud = sink(false);
    new Renderer({ out: loud.stream, err: sink(false).stream, env: {}, verbose: true }).event({ type: 'workspace_op', data: { method: 'exec', params: { command: 'ls' } } });
    expect(loud.text()).toContain('local exec ls');
  });
});

describe('summaries', () => {
  it('summarizes tool args and results', () => {
    expect(summarizeArgs('run_command', { command: 'npm   test' })).toBe('npm test');
    expect(summarizeArgs('apply_patch', { edits: [{ path: 'a.ts' }, { path: 'b.ts' }] })).toBe('a.ts, b.ts');
    expect(summarizeArgs('x', { a: 'y'.repeat(300) }).length).toBeLessThanOrEqual(100);
    expect(summarizeResult('Tool read_file failed: nope')).toMatchObject({ failed: true });
    expect(summarizeResult('[command OK]\nfine\n[exit: 0]')).toEqual({ failed: false, preview: '[command OK]  (3 lines)' });
  });
});
