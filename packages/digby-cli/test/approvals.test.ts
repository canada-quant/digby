import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { Approver, parseDecision, type LineAsker } from '../src/approvals';
import { Renderer } from '../src/render';

function quietRenderer() {
  const chunks: string[] = [];
  const s = new Writable({ write(c, _e, cb) { chunks.push(String(c)); cb(); } });
  return { r: new Renderer({ out: s, err: s, env: { NO_COLOR: '1' } }), text: () => chunks.join('') };
}

function scripted(answers: string[]): LineAsker & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    question: async (p: string) => { prompts.push(p); return answers.shift() ?? ''; },
  };
}

describe('parseDecision', () => {
  it('maps y / n / always (any case), else null', () => {
    expect(parseDecision('y')).toBe('allow');
    expect(parseDecision(' YES ')).toBe('allow');
    expect(parseDecision('n')).toBe('deny');
    expect(parseDecision('No')).toBe('deny');
    expect(parseDecision('a')).toBe('always');
    expect(parseDecision('always')).toBe('always');
    expect(parseDecision('maybe')).toBeNull();
    expect(parseDecision('')).toBeNull();
  });
});

describe('Approver', () => {
  it('prompts with the tool and its argument, and re-asks on an unclear answer', async () => {
    const { r } = quietRenderer();
    const asker = scripted(['huh?', 'a']);
    const d = await new Approver(r, asker).decide({ approvalId: 'ap1', tool: 'run_command', args: { command: 'npm test' } });
    expect(d).toBe('always');
    expect(asker.prompts).toHaveLength(2);
    expect(asker.prompts[0]).toContain('Allow run_command: npm test');
    expect(asker.prompts[0]).toContain('[y]es / [n]o / [a]lways');
  });

  it('allows and denies on y / n', async () => {
    const { r } = quietRenderer();
    expect(await new Approver(r, scripted(['y'])).decide({ approvalId: 'a', tool: 'write_file', args: { path: 'x' } })).toBe('allow');
    expect(await new Approver(r, scripted(['n'])).decide({ approvalId: 'b', tool: 'write_file', args: { path: 'x' } })).toBe('deny');
  });

  it('denies after repeated unclear answers', async () => {
    const { r } = quietRenderer();
    expect(await new Approver(r, scripted(['?', '?', '?', '?', '?'])).decide({ approvalId: 'c', tool: 'git_commit' })).toBe('deny');
  });

  it('never approves without a terminal', async () => {
    const { r, text } = quietRenderer();
    const a = new Approver(r, null);
    expect(a.interactive).toBe(false);
    expect(await a.decide({ approvalId: 'd', tool: 'run_command', args: { command: 'rm -rf build' } })).toBe('deny');
    expect(text()).toContain('denied run_command: rm -rf build');
    expect(await a.answer({ questionId: 'q', question: 'Which DB?' })).toBeNull();
  });

  it('answers questions by number or free text', async () => {
    const { r } = quietRenderer();
    expect(await new Approver(r, scripted(['2'])).answer({ questionId: 'q1', question: 'Which?', options: ['Postgres', 'SQLite'] })).toBe('SQLite');
    expect(await new Approver(r, scripted(['MySQL please'])).answer({ questionId: 'q2', question: 'Which?', options: ['Postgres'] })).toBe('MySQL please');
    expect(await new Approver(r, scripted([''])).answer({ questionId: 'q3', question: 'Anything?' })).toBeNull();
  });
});
