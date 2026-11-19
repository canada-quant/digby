/**
 * CHAT-10 — the "Ran Python" card in the chat transcript.
 *
 * Node-environment vitest idiom (no jsdom — same as code-transcript.generated-image
 * .test.tsx): render via react-dom/server and assert on the static markup; the
 * open states are exercised through the card's `defaultOpen` prop.
 *
 * Contract:
 *   - AssistantParts renders a run_python call as the card (never the generic
 *     one-line row), labelled in plain English — the raw tool id never shows;
 *   - the code is collapsed by default; opened it is monospace with a copy
 *     button; stdout and stderr are collapsible, stderr styled as a warning and
 *     open by itself on a failure;
 *   - a chart (the generated-image part after the call) renders inline under the
 *     card; other saved files render as file cards;
 *   - running / failed / refused / no-result states;
 *   - the card never folds into the collapsed "Tool activity" pill, and keeps its
 *     place on a quiet live tail; the minimal view and the label maps say "Python".
 */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { AssistantParts, toolSummary, toolIcon, generatedImageFilename } from './code-transcript';
import { PythonRunCard } from './python-run-card';
import type { MessagePart } from '@/lib/api/coding';
import { toolKindNoun, groupToolActivityItems } from '@/lib/tool-activity-grouping';
import { groupProseParts } from '@/lib/prose-grouping';
import { activityKindOf, buildMinimalItems } from '@/lib/minimal-activity';
import { makeLegacyNormalizer } from '../plain-session';

const ID1 = '11111111-2222-3333-4444-555555555555';
const ID2 = '66666666-7777-4888-9999-000000000000';
const CODE = "import pandas as pd\ndf = pd.read_csv('/work/input/sales.csv')\nprint(df.total.sum())";
const RESULT = [
  'Python finished — exit code 0 · 1.4 s.',
  'Sandbox: no network; files in /work stay for this chat until it has been idle 30 minutes.',
  'Saved files (2) — already shown to the user under this call (images inline, the rest as file cards); never embed them again. If you link one, use its path exactly:',
  `- chart.png (png, 18.1 KB, shown inline) · File id ${ID1} · /api/crossmodel/generated-files/${ID1}/download`,
  `- summary.csv (csv, 812 B) · File id ${ID2} · /api/crossmodel/generated-files/${ID2}/download`,
  'Not saved: model.pkl — unsupported type — save png, jpg, svg, csv, xlsx, json, txt, md or pdf',
  '--- stdout (12 chars) ---',
  'TOTAL=199990',
  '--- stderr (empty) ---',
].join('\n');
const FAILED = [
  'Python failed — exit code 1 · 0.3 s. Read the error below, fix the code and run it again.',
  'Sandbox: no network; files in /work stay for this chat until it has been idle 30 minutes.',
  '--- stderr (52 chars) ---',
  'Traceback (most recent call last):\nZeroDivisionError',
  '--- stdout (empty) ---',
].join('\n');

const call = (over: Partial<MessagePart> = {}): MessagePart => ({ type: 'tool_call', name: 'run_python', args: { code: CODE, files: ['f1'] }, ...over } as MessagePart);
const result = (text = RESULT): MessagePart => ({ type: 'tool_result', name: 'run_python', result: text } as MessagePart);
const chart: MessagePart = { type: 'image', mediaType: 'image/png', url: `/api/crossmodel/generated-files/${ID1}/inline`, name: 'chart.png', source: 'generated', fileId: ID1 } as MessagePart;
const html = (parts: MessagePart[], opts: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(AssistantParts, { parts, disableGrouping: true, ...opts }));
const card = (part: MessagePart, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(PythonRunCard, { part, ...props }));

describe('the "Ran Python" card in the transcript', () => {
  it('renders the card in plain English — never the raw tool id — with the time and the saved-file count', () => {
    const out = html([call(), result(), chart]);
    expect(out).toContain('data-python-run="ok"');
    expect(out).toContain('Ran Python');
    expect(out).toContain('1.4 s · 2 files saved');
    expect(out).not.toContain('run_python');
  });

  it('the code is collapsed by default (the program text is not rendered until opened)', () => {
    const out = html([call(), result()]);
    expect(out).toContain('data-python-section="code"');
    expect(out).toMatch(/aria-expanded="false"[^>]*>.*?Code/);
    expect(out).not.toContain('read_csv');
  });

  it('opened, the code is monospace with a copy button', () => {
    const out = card({ ...call(), result: RESULT } as MessagePart, { defaultOpen: { code: true } });
    expect(out).toMatch(/<pre class="[^"]*font-mono[^"]*">import pandas as pd/);
    expect(out).toContain('aria-label="Copy code"');
  });

  it('stdout is a collapsible "Output" section', () => {
    const closed = card({ ...call(), result: RESULT } as MessagePart);
    expect(closed).toContain('Output · 12 chars');
    expect(closed).not.toContain('TOTAL=199990');
    expect(card({ ...call(), result: RESULT } as MessagePart, { defaultOpen: { stdout: true } })).toContain('TOTAL=199990');
  });

  it('a failure: red label with the exit code, and stderr open by itself, styled as a warning', () => {
    const out = card({ ...call(), result: FAILED } as MessagePart);
    expect(out).toContain('data-python-run="failed"');
    expect(out).toContain('Ran Python — failed (exit 1)');
    expect(out).toContain('text-destructive');
    expect(out).toMatch(/<pre class="[^"]*bg-warn\/10[^"]*text-warn-ink[^"]*">Traceback/);
    expect(out).toContain('Errors · 52 chars');
  });

  it('the chart renders inline under the card; other saved files are file cards; what was not saved is listed', () => {
    const out = html([call(), result(), chart]);
    expect(out.indexOf('data-python-run')).toBeLessThan(out.indexOf('data-image-source="generated"'));
    expect(out).toContain(`src="/api/crossmodel/generated-files/${ID1}/inline"`);
    expect(out).toContain('chart.png is shown below.');
    expect(out).toContain('data-python-files');
    expect(out).toContain('summary.csv');
    expect(out).toContain('aria-label="Download summary.csv"');
    expect(out).toContain('Not saved: model.pkl');
  });

  it('running: a spinner and "Running Python…" while the call has no result at the live edge', () => {
    const out = html([call()]);
    expect(out).toContain('data-python-run="running"');
    expect(out).toContain('Running Python…');
    expect(out).toContain('animate-spin');
  });

  it('a persisted call whose turn was cut off says so instead of spinning', () => {
    const out = html([call(), { type: 'text', text: 'The run was interrupted.' } as MessagePart]);
    expect(out).toContain('data-python-run="no-result"');
    expect(out).toContain('no result was recorded');
    expect(out).not.toContain('animate-spin');
  });

  it('a refusal shows "Python did not run" and the reason', () => {
    const out = card({ ...call(), result: 'The code interpreter is turned off on this Digby (an admin switch). The code was NOT run — answer without running it and say so; do not retry.' } as MessagePart);
    expect(out).toContain('data-python-run="refused"');
    expect(out).toContain('Python did not run');
    expect(out).toContain('turned off on this Digby');
  });
});

describe('it never folds away', () => {
  it('five Python runs in a row are NOT collapsed into the "Tool activity" pill (update_plan precedent)', () => {
    const parts: MessagePart[] = [];
    for (let i = 0; i < 5; i++) parts.push(call(), result());
    const items = groupToolActivityItems(groupProseParts(parts), parts, { foldTail: true });
    expect(items.some((it) => it.kind === 'toolActivity')).toBe(false);
    const out = renderToStaticMarkup(createElement(AssistantParts, { parts, foldTail: true }));
    expect(out).not.toContain('data-tool-activity');
    expect(out.match(/data-python-run=/g)).toHaveLength(5);
  });

  it('a quiet live tail keeps the running card visible', () => {
    const out = renderToStaticMarkup(createElement(AssistantParts, { parts: [call()], foldTail: true, quietLiveTail: true }));
    expect(out).toContain('Running Python…');
  });
});

describe('the label maps say "Python"', () => {
  it('toolSummary / toolIcon / toolKindNoun / the minimal view', () => {
    expect(toolSummary('run_python', { code: 'x' })).toBe('Ran Python');
    expect(toolSummary('run_python', { code: 'x', files: ['a', 'b'] })).toBe('Ran Python · 2 files');
    expect(toolIcon('run_python')).not.toBe(toolIcon('some_unknown_tool'));
    expect(toolKindNoun('run_python')).toEqual(['Python run', 'Python runs']);
    expect(activityKindOf('run_python')).toBe('python');
    const items = buildMinimalItems([call(), result(), call(), result()]);
    expect(items[0]).toMatchObject({ kind: 'activity', activity: 'python', title: 'Python', summary: 'Ran Python 2 times' });
  });

  it('a chart downloads under its real filename', () => {
    expect(generatedImageFilename({ fileId: ID1, mediaType: 'image/png', name: 'sales-by-month.png' })).toBe('sales-by-month.png');
    expect(generatedImageFilename({ fileId: ID1, mediaType: 'image/png', name: 'Generated · 1024×1024 · "a fox"' })).toBe('image-11111111.png');
  });
});

describe('the live chat stream feeds the card', () => {
  it('run_python carries its program and its result; other tools keep the detail-shaped args and the byte count', () => {
    const normalize = makeLegacyNormalizer();
    const a = normalize('agent-activity', { kind: 'tool', label: 'Digby', name: 'run_python', detail: '', args: { code: CODE } });
    expect(a).toEqual({ type: 'tool_call', data: { name: 'run_python', args: { code: CODE }, label: 'Digby' } });
    const b = normalize('agent-activity', { kind: 'tool_done', label: 'Digby', name: 'run_python', size: RESULT.length, result: RESULT });
    expect(b).toEqual({ type: 'tool_result', data: { name: 'run_python', result: RESULT, label: 'Digby' } });
    const c = normalize('agent-activity', { kind: 'tool', label: 'Digby', name: 'search_engine', detail: 'prime rate' });
    expect((c as any).data.args).toEqual({ query: 'prime rate' });
    const d = normalize('agent-activity', { kind: 'tool_done', label: 'Digby', name: 'search_engine', size: 42 });
    expect((d as any).data.result).toBe('42 B');
  });
});
