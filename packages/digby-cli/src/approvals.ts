/**
 * Inline approvals: a permission_request (Ask mode, or a tool that always asks)
 * becomes a y / n / always prompt; an ask_user question becomes a free-form or
 * numbered-choice prompt. Without an interactive terminal nothing is approved
 * implicitly: requests are DENIED and questions left unanswered (scripts pick
 * --mode auto or plan up front instead). There is deliberately no blanket
 * "approve everything" flag.
 */

import { summarizeArgs, type Renderer } from './render';

export type Decision = 'allow' | 'always' | 'deny';

/** Something that can ask one line of input (readline's question, or a test fake). */
export interface LineAsker {
  question(prompt: string): Promise<string>;
}

export interface PermissionRequest { approvalId: string; tool: string; args?: unknown; note?: string }
export interface UserQuestion { questionId: string; question: string; options?: string[] }

/** y / yes / a / always / n / no (case-insensitive); anything else re-asks. */
export function parseDecision(answer: string): Decision | null {
  const a = answer.trim().toLowerCase();
  if (a === 'y' || a === 'yes') return 'allow';
  if (a === 'a' || a === 'always') return 'always';
  if (a === 'n' || a === 'no' || a === 'd' || a === 'deny') return 'deny';
  return null;
}

export class Approver {
  constructor(
    private readonly render: Renderer,
    private readonly asker: LineAsker | null,
  ) {}

  get interactive(): boolean { return this.asker !== null; }

  async decide(req: PermissionRequest): Promise<Decision> {
    const detail = summarizeArgs(req.tool, req.args);
    const what = `${req.tool}${detail ? `: ${detail}` : ''}${req.note ? ` (${req.note})` : ''}`;
    if (!this.asker) {
      this.render.warn(`denied ${what} — no interactive terminal to ask (choose --mode auto or plan for unattended runs)`);
      return 'deny';
    }
    for (let i = 0; i < 5; i++) {
      const answer = await this.asker.question(`${this.render.paint('yellow', '?')} Allow ${this.render.paint('bold', what)}  [y]es / [n]o / [a]lways: `);
      const d = parseDecision(answer);
      if (d) return d;
    }
    return 'deny';
  }

  async answer(q: UserQuestion): Promise<string | null> {
    if (!this.asker) {
      this.render.warn(`Digby asked "${q.question}" — no interactive terminal to answer; leaving it unanswered.`);
      return null;
    }
    this.render.line(`${this.render.paint('yellow', '?')} ${q.question}`);
    const opts = Array.isArray(q.options) ? q.options.filter((o) => typeof o === 'string' && o.trim()) : [];
    opts.forEach((o, i) => this.render.line(`  ${i + 1}. ${o}`));
    const answer = (await this.asker.question(opts.length ? '  answer (number or text): ' : '  answer: ')).trim();
    if (!answer) return null;
    const n = Number(answer);
    if (opts.length && Number.isInteger(n) && n >= 1 && n <= opts.length) return opts[n - 1];
    return answer;
  }
}
