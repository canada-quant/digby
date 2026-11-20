/**
 * CUSTOM AGENT ROLES (owner gap audit #2, 2026-11-18) — worker roles defined as
 * FILES instead of code.
 *
 * The 9 worker roles are fixed in coding/roles.ts: adding a role means editing
 * core source. This loader reads `.digby/agents/*.md` from the run's WORKTREE
 * (and the project root) — a markdown file with a YAML-ish frontmatter block —
 * and turns each into a RoleDef the delegate tool can dispatch:
 *
 *   .digby/agents/security-reviewer.md
 *   ---
 *   name: security-reviewer
 *   description: Audits the diff for security issues (injection, authz, secrets).
 *   tools: read,web-read
 *   helperTier: true
 *   ---
 *   You are a security reviewer. Read the diff and report findings...
 *
 * Frontmatter keys (all optional except name):
 *   name         the role id (slug-cased; the delegate tool's `role` argument)
 *   description  one-liner shown in the delegate tool description
 *   tools        a tool GROUP name (read/write/web/web-read/proc/session-browser)
 *                or a comma list of groups — maps to the built-in tool sets
 *   writes       may mutate the worktree (default: false — reviewers by default)
 *   helperTier   run on the fast helper model (default: false — a writer tier)
 *   maxSteps     step budget (default: the standard worker's)
 *
 * The BODY (everything after the frontmatter) is the role's prompt — the
 * role-specific system addendum, exactly what a built-in RoleDef.prompt is.
 *
 * Caching: the loader re-reads on demand but a run should load ONCE (the
 * caller caches per run). clearCustomAgentRolesCache() drops the memo for
 * tests. A malformed file (no frontmatter, no name) is SKIPPED with a warn —
 * one bad file never breaks the roster.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { RoleDef, CodingRole } from '../modules/crossmodel/coding/roles';
import { ROLES, ROLE_TOOLS } from '../modules/crossmodel/coding/roles';
import { TOOL_GROUPS } from '../modules/crossmodel/coding/roles/role-schema';

export interface CustomAgentRole {
  role: string;
  label: string;
  purpose: string;
  prompt: string;
  /** Tool-group names the role gets (mapped by the caller onto tool sets). */
  tools: string[];
  writes: boolean;
  helperTier: boolean;
  maxSteps: number;
  /** The file it came from (diagnostics). */
  source: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const SAFE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Parse one .md file into a CustomAgentRole, or null (with the reason) when it is not a valid one. */
export function parseAgentRoleFile(filePath: string, content: string): { role: CustomAgentRole } | { role: null; reason: string } {
  const m = FRONTMATTER_RE.exec(content);
  if (!m) return { role: null, reason: 'no frontmatter block (--- … ---)' };
  const [, fmRaw, body] = m;
  const fm: Record<string, string> = {};
  for (const line of fmRaw.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) fm[kv[1].toLowerCase()] = kv[2].trim();
  }
  const name = (fm.name || path.basename(filePath, '.md')).trim().toLowerCase().replace(/\s+/g, '-');
  if (!SAFE_NAME_RE.test(name)) return { role: null, reason: `invalid role name "${name}" (lowercase letters, digits, dashes)` };
  const prompt = (body ?? '').trim();
  if (!prompt) return { role: null, reason: 'empty body — the text after the frontmatter is the role\'s prompt' };
  const writes = fm.writes === 'true';
  return {
    role: {
      role: name,
      label: fm.label || name,
      purpose: (fm.description || `custom agent role from ${path.basename(filePath)}`).slice(0, 200),
      prompt: prompt.slice(0, 16_000),
      tools: (fm.tools || 'read').split(',').map((t) => t.trim()).filter(Boolean),
      writes,
      helperTier: fm.helpertier === 'true',
      maxSteps: Number.isFinite(Number(fm.maxsteps)) && Number(fm.maxsteps) > 0 ? Math.min(Number(fm.maxsteps), 200) : 40,
      source: filePath,
    },
  };
}

/** The directories a run looks in for custom agents, in priority order. */
export function customAgentDirs(worktree: string | null | undefined): string[] {
  const dirs: string[] = [];
  if (worktree) dirs.push(path.join(worktree, '.digby', 'agents'));
  return dirs;
}

const cache = new Map<string, CustomAgentRole[]>();

/**
 * Load every custom agent role visible to a run: `.digby/agents/*.md` in the
 * worktree (and the project root when it differs). Returns them in filename
 * order (deterministic). Memoized per directory set — clearCustomAgentRolesCache()
 * drops it.
 */
export function loadCustomAgentRoles(worktree: string | null | undefined): CustomAgentRole[] {
  const dirs = customAgentDirs(worktree);
  const key = dirs.join('|');
  const hit = cache.get(key);
  if (hit) return hit;
  const roles: CustomAgentRole[] = [];
  for (const dir of dirs) {
    let entries: string[] = [];
    try { entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort(); } catch { continue; }
    for (const f of entries) {
      const file = path.join(dir, f);
      try {
        const parsed = parseAgentRoleFile(file, fs.readFileSync(file, 'utf8'));
        if (parsed.role) roles.push(parsed.role);
        else if (!parsed.reason.includes('no frontmatter')) console.warn?.(`harness/roles-loader: skipped ${f}: ${parsed.reason}`);
      } catch (err: any) {
        console.warn?.(`harness/roles-loader: could not read ${f}: ${err?.message ?? err}`);
      }
    }
  }
  cache.set(key, roles);
  return roles;
}

export function clearCustomAgentRolesCache(): void { cache.clear(); }

/** Adapt a CustomAgentRole onto the built-in RoleDef shape the delegate tool dispatches. */
export function asRoleDef(c: CustomAgentRole): RoleDef {
  return {
    role: c.role as CodingRole,
    label: c.label,
    purpose: c.purpose,
    prompt: c.prompt,
    maxSteps: c.maxSteps,
    writes: c.writes,
    helperTier: c.helperTier,
  };
}

/**
 * Resolve a worker role for a run: a BUILT-IN role wins (they are the product),
 * else a CUSTOM agent role from `.digby/agents/*.md` (owner gap audit #2).
 * Returns the RoleDef AND the concrete tool list (the custom role's `tools:`
 * names TOOL_GROUPS; unknown group names are ignored with the read group as
 * the floor — a role with no known group still gets read-only exploration).
 */
export function resolveWorkerRole(role: string, worktree: string | null | undefined): { def: RoleDef; tools: string[]; custom: boolean } | null {
  const r = String(role ?? '');
  if (r in ROLES) return { def: ROLES[r as CodingRole], tools: ROLE_TOOLS[r as CodingRole], custom: false };
  const custom = loadCustomAgentRoles(worktree).find((c) => c.role === r);
  if (!custom) return null;
  const tools = new Set<string>();
  for (const g of custom.tools) {
    const list = TOOL_GROUPS[g.trim().toLowerCase()];
    if (list) for (const t of list) tools.add(t);
  }
  if (!tools.size) for (const t of TOOL_GROUPS.read) tools.add(t); // the floor
  return { def: asRoleDef(custom), tools: [...tools], custom: true };
}
