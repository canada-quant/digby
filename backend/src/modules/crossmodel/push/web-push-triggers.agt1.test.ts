/**
 * AGT-1 — the three trigger seams, pinned.
 *
 * Behaviour is tested where the seam is small enough to run:
 *   - owner questions → owner-questions.web-push.agt1.test.ts
 *   - staged confirmations → pending-confirmations.web-push.agt1.test.ts
 *   - the run-finished predicate → below (pure)
 * The two seams inside the agent loop (coding/agent.ts askUser /
 * requestApproval) and the run finish (chat-agent.service.ts) live in
 * modules too large to execute here, so their wiring is pinned from source:
 * each fires EXACTLY ONE notifyWebPushLazy, with the run's user, the kind,
 * and the chat id ONLY (never the question, tool, args or answer text).
 */

import fs from 'fs';
import path from 'path';
import { shouldPushRunFinished } from '../../digby/chat-agent/run-finished-push';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', 'digby', rel), 'utf8');
const count = (src: string, needle: string) => src.split(needle).length - 1;

describe('trigger 3 — shouldPushRunFinished (shared by mobile + browser push)', () => {
  const base = { continuation: false, continuationArmed: null, continuationStop: null };
  it('fires for a queued / recovered user turn', () => {
    expect(shouldPushRunFinished({ ...base, messageOrigin: 'user' })).toBe(true);
  });
  it('does NOT fire for the live frontend turn (origin unset — the person is watching)', () => {
    expect(shouldPushRunFinished({ ...base })).toBe(false);
  });
  it('does NOT fire for machine wakes', () => {
    for (const o of ['schedule', 'hook', 'agent', 'webhook'] as const) {
      expect(shouldPushRunFinished({ ...base, messageOrigin: o })).toBe(false);
    }
  });
  it('fires for a finished continuation; not when it re-armed, was stopped or superseded', () => {
    expect(shouldPushRunFinished({ ...base, continuation: true, continuationStop: 'done' })).toBe(true);
    expect(shouldPushRunFinished({ ...base, continuation: true, continuationStop: 'cap' })).toBe(true);
    expect(shouldPushRunFinished({ ...base, continuation: true, continuationArmed: { round: 2 } })).toBe(false);
    expect(shouldPushRunFinished({ ...base, continuation: true, continuationStop: 'stopped' })).toBe(false);
    expect(shouldPushRunFinished({ ...base, continuation: true, continuationStop: 'superseded' })).toBe(false);
  });
});

describe('trigger 3 — wiring in chat-agent.service.ts', () => {
  const src = read('chat-agent/chat-agent.service.ts');
  it('the browser push rides the SAME guarded block as the mobile run-finished push, once', () => {
    expect(count(src, 'notifyWebPushLazy(')).toBe(1);
    const start = src.indexOf('if (userId && shouldPushRunFinished({');
    expect(start).toBeGreaterThan(0);
    const block = src.slice(start, src.indexOf('\n    }\n', start));
    expect(block).toContain("m.pushToUserDevices(userId, {");
    expect(block).toContain("notifyWebPushLazy(userId, { kind: 'run_finished', chatId, continuation: !!args.continuation });");
  });
  it('the old inline condition is gone (one predicate for both pushes)', () => {
    expect(src).not.toContain("args.messageOrigin === 'user' || (args.continuation && !continuationArmed");
  });
});

describe('triggers 1a + 2a — wiring in coding/agent.ts (live ask_user + ask-mode approvals)', () => {
  const src = read('coding/agent.ts');
  it('exactly two browser pushes in the agent loop: one question, one approval', () => {
    expect(count(src, 'notifyWebPushLazy(')).toBe(2);
    expect(count(src, "notifyWebPushLazy(input.userId, { kind: 'question', chatId: confirmChatId });")).toBe(1);
    expect(count(src, "notifyWebPushLazy(input.userId, { kind: 'approval', chatId: confirmChatId });")).toBe(1);
  });
  it('each sits beside its pending-presence publish, inside the confirmChatId guard (anonymous runs never push)', () => {
    const approval = src.indexOf("kind: 'approval', id: approvalId,");
    const approvalPush = src.indexOf("notifyWebPushLazy(input.userId, { kind: 'approval'");
    expect(approval).toBeGreaterThan(0);
    expect(approvalPush).toBeGreaterThan(approval);
    expect(src.slice(approval, approvalPush)).not.toContain('awaitApproval(');
    const question = src.indexOf("kind: 'question', id: questionId, question,");
    const questionPush = src.indexOf("notifyWebPushLazy(input.userId, { kind: 'question'");
    expect(question).toBeGreaterThan(0);
    expect(questionPush).toBeGreaterThan(question);
    expect(src.slice(question, questionPush)).not.toContain('awaitAnswer(');
    // Both inside `if (confirmChatId) { … }` — the publish's own guard.
    for (const at of [approvalPush, questionPush]) {
      const guard = src.lastIndexOf('if (confirmChatId) {', at);
      expect(guard).toBeGreaterThan(0);
      expect(at - guard).toBeLessThan(600);
    }
  });
});

describe('triggers 1b + 2b — one call site each', () => {
  it('owner-questions: one push, inside notifyOwnerOfNewFlag; every caller passes the chat id', () => {
    const src = read('platform/owner-questions.ts');
    expect(count(src, 'notifyWebPushLazy(')).toBe(1);
    const fn = src.indexOf('async function notifyOwnerOfNewFlag(');
    const push = src.indexOf('notifyWebPushLazy(');
    expect(push).toBeGreaterThan(fn);
    expect(push - fn).toBeLessThan(1500);
    const calls = src.split('notifyOwnerOfNewFlag({').slice(1);
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c.slice(0, 120)).toMatch(/chatId: (input|row)\.chatId,/);
  });
  it('pending-confirmations: one push, after the row is created', () => {
    const src = read('platform/pending-confirmations.ts');
    expect(count(src, 'notifyWebPushLazy(')).toBe(1);
    expect(src.indexOf("notifyWebPushLazy(input.userId, { kind: 'approval', chatId: input.sessionId });"))
      .toBeGreaterThan(src.indexOf('pendingConfirmation.create({'));
  });
  it('nothing outside the push module calls notifyWebPush directly (one entry point)', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        if (!e.name.endsWith('.ts') || e.name.endsWith('.test.ts')) continue;
        if (full.includes(`${path.sep}push${path.sep}`)) continue;
        if (/\bnotifyWebPush\(/.test(fs.readFileSync(full, 'utf8'))) offenders.push(full);
      }
    };
    walk(path.join(__dirname, '..'));
    expect(offenders).toEqual([]);
  });
});
