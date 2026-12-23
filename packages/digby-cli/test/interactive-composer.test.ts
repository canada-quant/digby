import { describe, it, expect } from 'vitest';
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  MultilineBuffer,
  ToolProgressTree,
  createInteractiveCompleter,
  formatSlashHelp,
  fuzzyMatchSlashCommands,
  readMultilinePrompt,
  selectRewindTurn,
} from '../src/tui/interactive-composer';

describe('interactive-composer — multiline & bracketed paste', () => {
  it('supports trailing backslash line continuation', () => {
    const buf = new MultilineBuffer();
    expect(buf.pushLine('first line \\')).toEqual({ complete: false });
    expect(buf.active).toBe(true);
    expect(buf.pushLine('second line \\')).toEqual({ complete: false });
    expect(buf.pushLine('third line')).toEqual({ complete: true, text: 'first line \nsecond line \nthird line' });
    expect(buf.active).toBe(false);
  });

  it('keeps an escaped double backslash as literal end-of-line', () => {
    const buf = new MultilineBuffer();
    expect(buf.pushLine('path\\\\')).toEqual({ complete: true, text: 'path\\\\' });
  });

  it('buffers multi-line ANSI bracketed pastes until paste-end marker', () => {
    const buf = new MultilineBuffer();
    expect(buf.pushLine(`${BRACKETED_PASTE_START}function foo() {`)).toEqual({ complete: false });
    expect(buf.pasting).toBe(true);
    expect(buf.pushLine('  return 42;')).toEqual({ complete: false });
    expect(buf.pushLine(`}${BRACKETED_PASTE_END}`)).toEqual({
      complete: true,
      text: 'function foo() {\n  return 42;\n}',
    });
    expect(buf.pasting).toBe(false);
  });

  it('readMultilinePrompt switches to continuation prompt across lines', async () => {
    const prompts: string[] = [];
    const answers = ['line one \\', 'line two'];
    const asker = {
      question: async (q: string) => {
        prompts.push(q);
        return answers.shift() ?? '';
      },
    };
    const result = await readMultilinePrompt(asker, '> ', '… ');
    expect(result).toBe('line one \nline two');
    expect(prompts).toEqual(['> ', '… ']);
  });
});

describe('interactive-composer — fuzzy slash commands & help', () => {
  it('fuzzy matches slash queries (exact prefix > subsequence)', () => {
    expect(fuzzyMatchSlashCommands('/rw')[0].command.name).toBe('/rewind');
    expect(fuzzyMatchSlashCommands('/ctx')[0].command.name).toBe('/context');
    expect(fuzzyMatchSlashCommands('/ins')[0].command.name).toBe('/insights');
    const modMatches = fuzzyMatchSlashCommands('/mod').map((m) => m.command.name);
    expect(modMatches.slice(0, 2)).toEqual(['/mode', '/model']);
  });

  it('completes slash commands via readline completer', () => {
    const completer = createInteractiveCompleter(null);
    const [hits, token] = completer('/br');
    expect(token).toBe('/br');
    expect(hits[0]).toBe('/branch');
  });

  it('formats categorized /help text covering all required commands', () => {
    const help = formatSlashHelp();
    for (const cmd of ['/help', '/status', '/mode', '/model', '/hooks', '/sandbox', '/diff', '/rewind', '/branch', '/context', '/insights', '/steer', '/exit']) {
      expect(help).toContain(cmd);
    }
  });
});

describe('interactive-composer — tool progress spinner/tree & /rewind selector', () => {
  it('renders nested tool calls under subagents with spinner, status icons and elapsed times', () => {
    const tree = new ToolProgressTree();
    tree.startTool('read_file', 'src/app.ts', 1000);
    tree.finishTool('read_file', { failed: false, preview: '42 lines' }, 1120);
    tree.startSubagent('verifier', 'run unit tests', 1200);
    tree.startTool('run_command', 'npm test', 1250);
    const spinner = tree.tickSpinner();
    expect(spinner.length).toBeGreaterThan(0);

    const lines = tree.renderLines((_s, t) => t, 2500);
    expect(lines.length).toBe(3);
    expect(lines[0]).toContain('✓ read_file src/app.ts (120ms)');
    expect(lines[1]).toContain('[verifier] run unit tests');
    expect(lines[2]).toContain('run_command npm test');

    tree.finishTool('run_command', { failed: true, preview: '1 failed' }, 2600);
    tree.finishSubagent('run unit tests', 2700);
    expect(tree.stats).toEqual({ totalTools: 2, failedTools: 1, runningTools: 0, subagents: 1 });
  });

  it('selectRewindTurn defaults to latest on Enter, selects explicit turn, and cancels on "c"', async () => {
    const items = [
      { turn: 1, label: 'first', createdAt: '2026-12-21T00:00:00Z', files: 10 },
      { turn: 2, label: 'second', createdAt: '2026-12-21T00:05:00Z', files: 11 },
    ];
    const lines: string[] = [];
    const pickLatest = await selectRewindTurn(items, { question: async () => '' }, (l) => lines.push(l));
    expect(pickLatest).toBe(2);
    expect(lines.join('\n')).toContain('#1');
    expect(lines.join('\n')).toContain('(latest)');

    const pickOne = await selectRewindTurn(items, { question: async () => '#1' }, () => {});
    expect(pickOne).toBe(1);

    const cancelled = await selectRewindTurn(items, { question: async () => 'c' }, () => {});
    expect(cancelled).toBeNull();
  });
});
