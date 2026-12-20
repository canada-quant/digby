/**
 * Owner-blocked recurring follow-through schedule guard (pure leaf, no env/prisma).
 *
 * When a supervisor or lane arms a recurring machine follow-through schedule
 * whose prompt explicitly tracks specific todo ID(s) (`todo_get <id>`,
 * `todo <id>`), and EVERY tracked todo is currently `blocked` on an OPEN
 * `owner_question` (`gateQuestionId`), firing every hour only burns turns
 * repeating "still waiting on the owner's card".
 *
 * Guardrails (fail-open toward firing):
 *   - Only applies to recurring MACHINE-authored (`promptSetBy === 'machine'`),
 *     non-ownerSubscribed, non-stock-sweep, non-delta-gated schedules.
 *   - Requires at least 1 explicit todo reference in the schedule prompt.
 *   - Every referenced todo MUST resolve uniquely, have `status === 'blocked'`,
 *     carry a non-empty `gateQuestionId`, AND that question MUST currently have
 *     `status === 'open'`. If ANY referenced todo is unblocked, missing,
 *     ambiguous, or its question is answered/dismissed → fire normally.
 *   - Keeps a 12h safety heartbeat (`OWNER_BLOCKED_HEARTBEAT_MS`): if
 *     `lastFiredAt` is null or >= 12h old, fire normally so a follow-through
 *     schedule can never stay silent indefinitely.
 */

export const OWNER_BLOCKED_HEARTBEAT_MS = 12 * 3600_000;

const TODO_REF_RE = /\b(?:todo_get|todo_update|todo)\s+#?([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\b/gi;

export interface OwnerBlockedTodoRow {
  id: string;
  status: string;
  gateQuestionId: string | null;
}

export interface OwnerBlockedQuestionRow {
  id: string;
  status: string;
}

export interface OwnerBlockedVerdict {
  skip: boolean;
  reason: string;
  todoIds: string[];
  questionIds: string[];
}

/** Extract unique todo IDs (full UUID preferred over 8-hex prefix) cited in a schedule prompt. */
export function extractScheduleTodoRefs(prompt: string): string[] {
  const raw: string[] = [];
  TODO_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TODO_REF_RE.exec(String(prompt || ''))) !== null) {
    if (m[1]) raw.push(m[1].toLowerCase());
  }
  if (!raw.length) return [];
  const fullByPrefix = new Map<string, string>();
  const prefixes = new Set<string>();
  for (const id of raw) {
    const p8 = id.slice(0, 8);
    prefixes.add(p8);
    if (id.length === 36) fullByPrefix.set(p8, id);
  }
  return [...prefixes].map((p8) => fullByPrefix.get(p8) ?? p8);
}

/**
 * Pure decision: should this due recurring follow-through firing skip because
 * every referenced todo is blocked on an open owner question inside the 12h
 * safety heartbeat window?
 */
export function decideOwnerBlockedSchedule(input: {
  refs: string[];
  todos: OwnerBlockedTodoRow[];
  openQuestions: OwnerBlockedQuestionRow[];
  lastFiredAt: Date | string | null | undefined;
  now: Date;
}): OwnerBlockedVerdict {
  const { refs, todos, openQuestions, lastFiredAt, now } = input;
  if (!refs.length) {
    return { skip: false, reason: 'no_todo_refs', todoIds: [], questionIds: [] };
  }
  // Safety heartbeat: never skip the first firing or after >= 12h of silence.
  const lastMs = lastFiredAt instanceof Date
    ? lastFiredAt.getTime()
    : lastFiredAt ? Date.parse(String(lastFiredAt)) : NaN;
  if (!Number.isFinite(lastMs) || now.getTime() - lastMs >= OWNER_BLOCKED_HEARTBEAT_MS) {
    return { skip: false, reason: 'heartbeat_due', todoIds: [], questionIds: [] };
  }

  const openQSet = new Set(
    openQuestions
      .filter((q) => q.status === 'open')
      .map((q) => q.id),
  );

  const matchedTodoIds: string[] = [];
  const matchedQIds = new Set<string>();

  for (const ref of refs) {
    const matches = todos.filter((t) =>
      ref.length === 36 ? t.id.toLowerCase() === ref : t.id.toLowerCase().startsWith(ref),
    );
    if (matches.length !== 1) {
      return { skip: false, reason: 'ref_unresolved_or_ambiguous', todoIds: [], questionIds: [] };
    }
    const todo = matches[0];
    if (todo.status !== 'blocked' || !todo.gateQuestionId) {
      return { skip: false, reason: `todo_${todo.id.slice(0, 8)}_not_owner_blocked`, todoIds: [todo.id], questionIds: [] };
    }
    if (!openQSet.has(todo.gateQuestionId)) {
      return { skip: false, reason: `question_${todo.gateQuestionId.slice(0, 11)}_not_open`, todoIds: [todo.id], questionIds: [todo.gateQuestionId] };
    }
    matchedTodoIds.push(todo.id);
    matchedQIds.add(todo.gateQuestionId);
  }

  const qList = [...matchedQIds];
  return {
    skip: true,
    reason: `all ${matchedTodoIds.length} referenced todo(s) blocked on open owner question(s) (${qList.map((id) => id.slice(0, 11)).join(', ')}); 12h safety heartbeat not yet due`,
    todoIds: matchedTodoIds,
    questionIds: qList,
  };
}
