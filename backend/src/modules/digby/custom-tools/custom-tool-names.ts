/**
 * User-defined custom tools (`ctool_<slug>`) — dependency-free pure leaf.
 *
 * Kept free of runtime imports so `coding/tool-groups.ts`, `assistants/assistant-tools.ts`,
 * `action-rules/action-categories.ts`, and `coding/agent.ts` can identify custom tool names
 * without pulling Prisma/Redis/env into keyless Jest suites.
 */

export const USER_CUSTOM_TOOL_PREFIX = 'ctool_';
export const CUSTOM_TOOL_SLUG_MAX = 40;
export const CUSTOM_TOOL_NAME_MAX = 64;
export const USER_CUSTOM_TOOLS_DISABLED_MESSAGE = 'Custom tools are switched off on this instance.';

const CUSTOM_TOOL_NAME_RE = /^ctool_[a-z][a-z0-9_]{0,57}$/;

/** Admin kill switch: USER_CUSTOM_TOOLS_DISABLED=1 (or true) disables user-defined custom tools instance-wide. */
export function isUserCustomToolsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.USER_CUSTOM_TOOLS_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

/** True when `name` is a user-defined custom tool exposed name (`ctool_<slug>`). */
export function isUserCustomToolName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(USER_CUSTOM_TOOL_PREFIX) && CUSTOM_TOOL_NAME_RE.test(name);
}

/** Normalize a human tool name into a deterministic snake_case slug (`[a-z][a-z0-9_]*`). */
export function customToolSlug(name: string): string {
  const cleaned = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  const prefixed = cleaned && /^[a-z]/.test(cleaned) ? cleaned : cleaned ? `t_${cleaned}` : 'tool';
  return prefixed.slice(0, CUSTOM_TOOL_SLUG_MAX).replace(/_+$/g, '') || 'tool';
}

/** Pick a slug unique among `taken` (appending `_2`, `_3`, … within `CUSTOM_TOOL_SLUG_MAX`). */
export function uniqueCustomToolSlug(desired: string, taken: Iterable<string>): string {
  const used = new Set<string>(taken);
  const base = customToolSlug(desired);
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const suffix = `_${i}`;
    const cand = `${base.slice(0, CUSTOM_TOOL_SLUG_MAX - suffix.length).replace(/_+$/g, '')}${suffix}`;
    if (!used.has(cand)) return cand;
  }
  return `${base.slice(0, CUSTOM_TOOL_SLUG_MAX - 5)}_${Math.floor(Math.random() * 9000 + 1000)}`;
}

/** Model-facing exposed tool name (`ctool_<slug>`, always ≤ 64 chars). */
export function exposedCustomToolName(slug: string): string {
  return `${USER_CUSTOM_TOOL_PREFIX}${customToolSlug(slug)}`.slice(0, CUSTOM_TOOL_NAME_MAX);
}
