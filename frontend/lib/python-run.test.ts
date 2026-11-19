/**
 * CHAT-10 — parsing the run_python result text (backend code-interpreter.ts
 * formatRunPythonResult) for the "Ran Python" card. The layout is a contract:
 * the header, the saved / not-saved lines, then the stdout + stderr sections.
 */
import { describe, it, expect } from 'vitest';
import { parsePythonRunResult, pythonRunLabel } from './python-run';

const ID1 = '11111111-2222-3333-4444-555555555555';
const ID2 = '66666666-7777-4888-9999-000000000000';

const OK = [
  'Python finished — exit code 0 · 1.4 s.',
  'Sandbox: no network; files in /work stay for this chat until it has been idle 30 minutes.',
  'Inputs: /work/input/sales.csv (156.3 KB)',
  'Saved files (2) — already shown to the user under this call (images inline, the rest as file cards); never embed them again. If you link one, use its path exactly:',
  `- chart.png (png, 18.1 KB, shown inline) · File id ${ID1} · /api/crossmodel/generated-files/${ID1}/download`,
  `- summary.csv (csv, 812 B) · File id ${ID2} · /api/crossmodel/generated-files/${ID2}/download`,
  'Not saved: model.pkl — unsupported type — save png, jpg, svg, csv, xlsx, json, txt, md or pdf',
  '--- stdout (25 chars) ---',
  'rows 20000',
  'sum 199990000',
  '--- stderr (empty) ---',
].join('\n');

describe('parsePythonRunResult', () => {
  it('a successful run: status, exit code, time, saved files (inline vs card), skipped, stdout', () => {
    const p = parsePythonRunResult(OK);
    expect(p).toMatchObject({ status: 'ok', exitCode: 0, elapsed: '1.4 s', truncatedView: false });
    expect(p.files).toEqual([
      { filename: 'chart.png', format: 'png', sizeLabel: '18.1 KB', inline: true, fileId: ID1, href: `/api/crossmodel/generated-files/${ID1}/download` },
      { filename: 'summary.csv', format: 'csv', sizeLabel: '812 B', inline: false, fileId: ID2, href: `/api/crossmodel/generated-files/${ID2}/download` },
    ]);
    expect(p.skipped).toEqual([{ filename: 'model.pkl', reason: 'unsupported type — save png, jpg, svg, csv, xlsx, json, txt, md or pdf' }]);
    expect(p.stdout).toEqual({ chars: 25, capped: false, text: 'rows 20000\nsum 199990000' });
    expect(p.stderr).toEqual({ chars: 0, capped: false, text: '' });
  });

  it('a failure lists stderr first; a capped stream says so', () => {
    const p = parsePythonRunResult([
      'Python failed — exit code 1 · 0.3 s. Read the error below, fix the code and run it again.',
      'Sandbox: no network; files in /work stay for this chat until it has been idle 30 minutes.',
      '--- stderr (31,000 chars; capped at 20,000) ---',
      'Traceback (most recent call last):',
      'ZeroDivisionError: division by zero',
      '--- stdout (empty) ---',
    ].join('\n'));
    expect(p).toMatchObject({ status: 'error', exitCode: 1, elapsed: '0.3 s' });
    expect(p.stderr).toEqual({ chars: 31_000, capped: true, text: 'Traceback (most recent call last):\nZeroDivisionError: division by zero' });
    expect(p.stdout?.chars).toBe(0);
  });

  it('timeout and out-of-memory headers', () => {
    expect(parsePythonRunResult('Python timed out — stopped after 60 s, the limit for this call. Make the code faster, or pass a larger timeoutSec (up to 300).\n--- stderr (empty) ---\n--- stdout (empty) ---')).toMatchObject({ status: 'timeout', exitCode: null, elapsed: null });
    expect(parsePythonRunResult('Python was stopped — exit code 137 · 3.1 s: the process was killed, most likely because it ran out of memory (the sandbox has 2 GB).')).toMatchObject({ status: 'killed', exitCode: 137, elapsed: '3.1 s' });
  });

  it('a refusal or tool error is `refused` with its text as the headline', () => {
    const msg = 'The code interpreter needs its sandbox (the container runtime), which is not available on this server right now. The code was NOT run.';
    expect(parsePythonRunResult(msg)).toMatchObject({ status: 'refused', headline: msg, files: [], stdout: null, stderr: null });
    expect(parsePythonRunResult('[tool_error code=invalid_arguments retryable=true] Tool call failed: boom').status).toBe('refused');
  });

  it('the transcript display cut is detected and stripped (the model saw the whole result)', () => {
    const p = parsePythonRunResult(`${OK}\n…[truncated 12000 chars — full detail is searchable via search_memory]`);
    expect(p.truncatedView).toBe(true);
    expect(p.stderr?.text).toBe('');
  });
});

describe('pythonRunLabel — plain English, never the tool id', () => {
  it('names each state', () => {
    expect(pythonRunLabel(null, { running: true })).toBe('Running Python…');
    expect(pythonRunLabel({ status: 'ok', exitCode: 0 })).toBe('Ran Python');
    expect(pythonRunLabel({ status: 'error', exitCode: 2 })).toBe('Ran Python — failed (exit 2)');
    expect(pythonRunLabel({ status: 'timeout', exitCode: null })).toBe('Ran Python — timed out');
    expect(pythonRunLabel({ status: 'killed', exitCode: 137 })).toBe('Ran Python — stopped (out of memory)');
    expect(pythonRunLabel({ status: 'refused', exitCode: null })).toBe('Python did not run');
  });
});
