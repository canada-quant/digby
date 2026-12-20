/**
 * Replay pin — ticket c6f3ebab (mishap, auto-filed at breaker trip
 * 2026-11-12T20:51:13Z; session ae22e500 "Fleet Supervisor · hook: lane
 * 4b6bd769"; tool answer_owner_question; first streak this run).
 *
 * THE INCIDENT: three consecutive answer_owner_question calls returned
 * {ok:false, reason:'reply_recorded'} on the SAME answer prose —
 *   "Option 1 — Approve: dispatch it to a fresh framework ticket lane." +
 * a standing-directive citation — while the IDENTICAL decision sent as "1"
 * resolved fine. The 3x refusal tripped the tool-failure breaker.
 *
 * WHAT IS ADJUDICATED ELSEWHERE, AND IS NOT RE-LITIGATED HERE. The prose-
 * acceptance question for this class was decided on main by ticket 7397c36b
 * (PR #18, squash cfbe8fba): the resolver stays LITERAL-ONLY fail-closed, and
 * six adversarial review rounds are the recorded reason. Two pins already hold
 * that contract —
 *   owner-questions.c6f3ebab.test.ts        the incident replay; the filed
 *                                           prose answer must stay null
 *   owner-questions.7397c36b.test.ts        the acceptance property, enforced
 *                                           against deliberately-broken matchers
 * — and this file deliberately does NOT restate them. An independent review of
 * an earlier attempt to reopen prose here reproduced the same fail-open class
 * those rounds had already closed (an ordinal read stamped `approve` on text
 * whose own meaning was "keep it held"), which is why the decision stands.
 *
 * SO WHAT DOES THIS FILE PIN? The half of c6f3ebab that the literal contract
 * does NOT settle: the interaction between a fail-closed matcher and a model
 * that does not know it must send a literal handle. Fail-closed is only
 * ACCEPTABLE if the refusal is recoverable AND the schema says so up front.
 * The invocation path already reprints the card's numbered options on
 * refusal (ticket 5267ebfc, pinned in agent-derail-break.5267ebfc.test.ts);
 * what was missing was the PRE-CALL signal — the tool schema itself said only
 * "the id, label or number", which reads as an alternative to prose rather
 * than a requirement. An agent that never learns the shape bounces 3x and
 * files a streak mishap, which is exactly this ticket.
 *
 * The remedy-satisfiability half is asserted here against the SAME card this
 * ticket bounced, so "recoverable in one more call" is a checked property of
 * the schema's promise rather than prose in a comment.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));

import { runToolSchemasForProbe } from '../coding/agent';
import {
  matchAnswerToOption,
  parseStoredOptions,
  renderOptionsNumbered,
  type OwnerQuestionOption,
} from './owner-questions';

/** The one schema this ticket is about, rendered exactly as a run sends it. */
function answerOwnerQuestionSchema(): any {
  const schemas = [
    ...runToolSchemasForProbe({ kind: 'coding' as const, supervisorTools: true, allowSubagents: true }),
    ...runToolSchemasForProbe({ kind: 'chat' as const, supervisorTools: true, allowSubagents: true }),
  ];
  const found = schemas.find((t: any) => t.function.name === 'answer_owner_question');
  if (!found) throw new Error('answer_owner_question schema is not offered by any run profile');
  return found;
}

const SCHEMA = answerOwnerQuestionSchema();
const ANSWER_DESC: string = String(SCHEMA.function.parameters.properties.answer.description ?? '');

/**
 * The card the incident bounced: the held-ticket dispatch decision. Option 1 is
 * the Approve arm — both live rows were finally resolved by typing "1" and
 * recorded "Approve [option approve; typed: "1"]".
 */
const OPTS: OwnerQuestionOption[] = parseStoredOptions([
  { id: 'approve', label: 'Approve — dispatch it to a ticket lane' },
  { id: 'leave', label: 'Leave it held' },
]);

const FILED_ANSWER = `Option 1 — Approve: dispatch it to a fresh framework ticket lane.

Answered under the owner's standing directives in this chat: held tickets with no owning account were pre-approved for dispatch, and the hold note is a routing artefact. I will not leave the ticket parked, and I won't leave the queue stalled — dispatch now.`;

describe('replay c6f3ebab — the schema must say a LITERAL handle is required', () => {
  it('the answer parameter demands a literal handle (id, exact label, or 1-based number)', () => {
    // The pre-call signal. Without this, fail-closed is only discoverable by
    // bouncing — which is how this ticket was filed.
    expect(ANSWER_DESC).toMatch(/literal handle/i);
    expect(ANSWER_DESC).toMatch(/option id/i);
    expect(ANSWER_DESC).toMatch(/exact label/i);
    // Attestation review: /1-based number|number/ was trivially satisfied by
    // any occurrence of "number", so the "1-based" claim was unenforced.
    expect(ANSWER_DESC).toMatch(/1-based number/i);
  });

  it('the answer parameter names the CONSEQUENCE trap on a rendered option line', () => {
    // Attestation review finding 1: renderOptionsNumbered appends
    // "— <consequence>", but matchAnswerToOption compares the LABEL only. An
    // agent told to copy the handle "as rendered" copies the whole line and
    // bounces — the exact c6f3ebab failure class. The schema must exclude the
    // consequence explicitly.
    expect(ANSWER_DESC).toMatch(/not the consequence/i);
  });

  it('the answer parameter warns that a rationale does NOT resolve the card', () => {
    // The specific misreading that bounced 3x: the supervisor wrote a pick-LED
    // sentence and expected it to count. The schema must say it does not.
    expect(ANSWER_DESC).toMatch(/rationale|sentence/i);
    expect(ANSWER_DESC).toMatch(/does not resolve the card/i);
  });

  it('the answer parameter states the reply is still delivered — the row just stays open', () => {
    // Honest framing, and what tells an agent the call was not wasted: the
    // failure is a non-resolution, not a lost message.
    expect(ANSWER_DESC).toMatch(/delivered as conversation/i);
    expect(ANSWER_DESC).toMatch(/stays open/i);
  });

  it('the parameter description stays inside the 400-char cap (diet lint)', () => {
    // tool-description-budget.json: maxParamChars 400, and answer_owner_question
    // has no params row to raise it, so this must fit unaided.
    expect(ANSWER_DESC.length).toBeLessThanOrEqual(400);
  });

  it('the rendered schema carries no ticket / provenance ids (prompt-hygiene)', () => {
    expect(ANSWER_DESC).not.toMatch(/[0-9a-f]{8}(?:-[0-9a-f]{4}){1,3}/i);
    expect(ANSWER_DESC).not.toMatch(/c6f3ebab|7397c36b|5267ebfc/i);
  });
});

describe('replay c6f3ebab — the remedy the schema promises is actually satisfiable', () => {
  it('every literal handle the schema names resolves on the incident card', () => {
    // The schema says "the option id, its exact label, or its 1-based number".
    // If any of those did not resolve, the promised remedy would be a lie.
    expect(matchAnswerToOption(OPTS, 'approve')?.id).toBe('approve');
    expect(matchAnswerToOption(OPTS, 'Approve — dispatch it to a ticket lane')?.id).toBe('approve');
    expect(matchAnswerToOption(OPTS, '1')?.id).toBe('approve');
    expect(matchAnswerToOption(OPTS, 'leave')?.id).toBe('leave');
    expect(matchAnswerToOption(OPTS, 'Leave it held')?.id).toBe('leave');
    expect(matchAnswerToOption(OPTS, '2')?.id).toBe('leave');
  });

  it('the labels the refusal reprints are the handles that resolve (5267ebfc path)', () => {
    // The refusal reprints renderOptionsNumbered(opts); an agent copying a line
    // from it must land on a match. This ties the in-band remedy to the matcher.
    const rendered = renderOptionsNumbered(OPTS);
    expect(rendered).toBe('1. Approve — dispatch it to a ticket lane\n2. Leave it held');
    for (const line of rendered.split('\n')) {
      const n = line.match(/^(\d+)\.\s+(.*)$/);
      expect(n).not.toBeNull();
      // The NUMBER resolves…
      expect(matchAnswerToOption(OPTS, n![1])?.id).toBe(OPTS[Number(n![1]) - 1].id);
      // …and so does the exact label the line reprints.
      expect(matchAnswerToOption(OPTS, n![2])?.id).toBe(OPTS[Number(n![1]) - 1].id);
    }
  });

  it('the filed prose answer still does NOT resolve — main\'s literal-only contract', () => {
    // NOT this ticket's fix to change (7397c36b / PR #18 adjudicated it). Pinned
    // here so a future "ergonomics" change cannot quietly reopen the prose limb
    // through the schema's own documentation.
    expect(matchAnswerToOption(OPTS, FILED_ANSWER)).toBeNull();
  });
});