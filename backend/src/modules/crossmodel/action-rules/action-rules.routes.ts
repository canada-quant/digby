/**
 * SUP-1 — approval rules: router (Account → Approvals). Per-category allow /
 * ask / hand-off decisions, per-tool overrides and plain-language custom rules.
 *
 * AUTH IS APP-LEVEL (the CHAT-9 prompts / ENG-6 skills idiom): this router has
 * NO internal `authenticate` — app.ts's single guard covers it — and it is
 * mounted at the bare API prefix so it inherits that guard. Every handler is
 * scoped to the caller (another user's rule id is a 404, see the service).
 *
 * CHILD ACCOUNTS are refused on every route (rejectChild, per route): a kid
 * cannot loosen or change Digby's confirmations, and a kid run ignores rules.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { createRule, deleteRule, getRule, listRules, updateRule } from './action-rules.controller';
import { ACTION_RULE_LIMITS, ACTION_RULE_SCOPES } from './action-rules.service';
import { ACTION_DECISIONS } from './action-categories';

// A NUL character cannot be stored in a Postgres TEXT column (a 500); refuse it.
const NO_NUL = (s: string) => !s.includes('\u0000');

const matchField = z
  .string()
  .trim()
  .min(1, 'Say what the rule applies to')
  .max(ACTION_RULE_LIMITS.customMax, `A rule must be at most ${ACTION_RULE_LIMITS.customMax} characters`)
  .refine((s) => !/[\r\n]/.test(s), 'Keep the rule on one line')
  .refine(NO_NUL, 'The rule contains an invalid character');

const noteField = z
  .string()
  .trim()
  .max(ACTION_RULE_LIMITS.noteMax, `A note must be at most ${ACTION_RULE_LIMITS.noteMax} characters`)
  .refine(NO_NUL, 'The note contains an invalid character')
  .nullable();

const decisionField = z.enum(ACTION_DECISIONS);
const idParams = z.object({ id: uuidString('Invalid rule ID') });

export const createActionRuleSchema = z.object({
  body: z.object({
    scope: z.enum(ACTION_RULE_SCOPES),
    match: matchField,
    decision: decisionField,
    note: noteField.optional(),
  }),
});

export const updateActionRuleSchema = z.object({
  params: idParams,
  body: z
    .object({ match: matchField.optional(), decision: decisionField.optional(), note: noteField.optional() })
    .refine((b) => b.match !== undefined || b.decision !== undefined || b.note !== undefined, 'Nothing to update'),
});

export const actionRuleIdSchema = z.object({ params: idParams });

const router = Router();

// GET /action-rules — List the caller's approval rules and every action category (built-in behaviour, options, admin floor)
router.get('/action-rules', rejectChild, listRules);

// POST /action-rules — Add an approval rule (category / tool decision, or a plain-language custom rule); 409 on a duplicate, 400 at the 100-rule cap
router.post('/action-rules', rejectChild, validate(createActionRuleSchema), createRule);

// GET /action-rules/:id — Get one of the caller's approval rules
router.get('/action-rules/:id', rejectChild, validate(actionRuleIdSchema), getRule);

// PATCH /action-rules/:id — Change a rule's decision or note (and a custom rule's text)
router.patch('/action-rules/:id', rejectChild, validate(updateActionRuleSchema), updateRule);

// DELETE /action-rules/:id — Delete an approval rule (that action goes back to the built-in behaviour)
router.delete('/action-rules/:id', rejectChild, validate(actionRuleIdSchema), deleteRule);

export default router;
