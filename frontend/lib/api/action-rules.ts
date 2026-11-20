/**
 * Approvals (SUP-1) — API client for the caller's approval rules.
 *
 *   GET    /crossmodel/action-rules      → { rules, categories, limit, limits }
 *   POST   /crossmodel/action-rules      → the saved rule (201)
 *   PATCH  /crossmodel/action-rules/:id  → the updated rule
 *   DELETE /crossmodel/action-rules/:id
 *
 * Every route is scoped to the signed-in user server-side; child accounts get
 * 403. Errors: 400 (an option the category does not offer, bounds, the
 * 100-rule cap), 404 (not yours or gone), 409 (you already have that rule).
 */

import apiClient from '../api-client';

export type ActionDecision = 'allow' | 'ask' | 'handoff';
export type ActionRuleScope = 'tool' | 'category' | 'custom';

export interface ActionCategory {
  id: string;
  label: string;
  /** What the category covers. */
  description: string;
  /** Today's decision on your own turn, with no rule. */
  builtin: ActionDecision;
  /** Today's whole behaviour in one line (your turn and scheduled runs). */
  builtinNote: string;
  /** The decisions a rule may choose here. */
  decisions: ActionDecision[];
  /** Payments, deleting data, sharing publicly, access and security: Digby always asks. */
  neverAutoApprovable: boolean;
  /** A content check runs before Digby posts. */
  contentCheck: boolean;
  /** Why Allow can't apply on this instance, or null. */
  allowBlocked: string | null;
  /** The admin's minimum for this category, if any. */
  instanceFloor: 'ask' | 'handoff' | null;
  /** Allow also covers scheduled and automatic runs here (signing in with saved logins). Older servers omit it. */
  allowOnMachineRuns?: boolean;
}

export interface ActionRule {
  id: string;
  scope: ActionRuleScope;
  /** Category id, tool name, or the plain-language rule. */
  match: string;
  decision: ActionDecision;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  /** Custom rules only: how Digby reads the text. */
  interpretation?: { understood: boolean; loosening: boolean; summary: string };
}

export interface ActionRuleList {
  rules: ActionRule[];
  categories: ActionCategory[];
  limit: number;
  limits: { customMax: number; noteMax: number };
}

export interface ActionRuleInput {
  scope: ActionRuleScope;
  match: string;
  decision: ActionDecision;
  note?: string | null;
}

export const actionRulesApi = {
  list: async (): Promise<ActionRuleList> => {
    const response = await apiClient.get('/crossmodel/action-rules');
    return response.data.data;
  },

  create: async (input: ActionRuleInput): Promise<ActionRule> => {
    const response = await apiClient.post('/crossmodel/action-rules', input);
    return response.data.data;
  },

  update: async (id: string, patch: { match?: string; decision?: ActionDecision; note?: string | null }): Promise<ActionRule> => {
    const response = await apiClient.patch(`/crossmodel/action-rules/${encodeURIComponent(id)}`, patch);
    return response.data.data;
  },

  remove: async (id: string): Promise<void> => {
    await apiClient.delete(`/crossmodel/action-rules/${encodeURIComponent(id)}`);
  },
};

export const DECISION_LABEL: Record<ActionDecision, string> = {
  allow: 'Allow',
  ask: 'Ask',
  handoff: 'Hand off',
};

/** What each decision does, in one line. */
export const DECISION_HELP: Record<ActionDecision, string> = {
  allow: 'No confirmation when you ask for it in chat.',
  ask: 'A confirm card first. Nothing happens until you click Confirm.',
  handoff: 'Digby prepares it, and you do the final step yourself.',
};

/**
 * The server's own sentence for a refused request (its `error`, or the first
 * zod issue on a 400 "Validation error"), else the fallback.
 */
export function actionRuleErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  return fallback;
}
