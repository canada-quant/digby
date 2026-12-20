/**
 * Framework-surface AUTHORIZATION (ticket d3d2ac90, owner directive 2026-11-09 —
 * Fleet Supervisor chat msg 14c11844: "only ADMINS should ever have access to
 * the Framework tab and acess to see anything related to the acutal
 * framework").
 *
 * WHAT THIS IS. `framework-project.ts` answers "is this row the platform's own
 * framework surface?" — identity only. This module answers the second half:
 * "may THIS caller see it?" The answer is the instance's canonical admin
 * predicate and nothing else, so the Framework surface has exactly ONE
 * authority in code (`isAdminViewer`, view/view-mode.ts — the ADMIN role, plus
 * the production-only owner-email fallback every other admin surface honours):
 *
 *   ADMIN (or the owner account on production)  → unchanged, full access.
 *   signed-in USER / child account              → refused. No framework rows,
 *                                                 repo URL, branch, agenda,
 *                                                 lane, chat id or log.
 *   guest (no token)                            → 401, from the app-level
 *                                                 `authenticate` guard or from
 *                                                 this middleware's own branch.
 *
 * WHY A SEPARATE SEAM. The framework surface is not a route prefix — it is a
 * ROW (a project, and the chats filed in it), so it arrives through generic,
 * legitimately user-facing routes (`GET /projects`, `/projects/:id/sessions`,
 * `/projects/:id/workspace`, `GET /platform/goals`, `GET /fleet/digests`, …).
 * Blanket-adminning those routes would break every ordinary user's own
 * projects, so each edge resolves the row first and consults this module.
 * Refusals carry a stable `code` so a log line or an HTTP body is attributable
 * to THIS gate, never a generic 403.
 *
 * CACHING. `isFrameworkAdminUser` exists for the service-level seams that only
 * carry a userId (`getChatAccess`). It is a 60-second per-user memo, NOT a
 * security cache: a role change takes effect within the TTL, matching the
 * debug-mode preference cache next door. Every HTTP edge that already holds
 * `req.user` uses the synchronous `isFrameworkAdmin` — no query at all.
 *
 * FAIL-CLOSED SCOPE (precise): `isFrameworkAdminUser` fails closed on a lookup
 * error (not-an-admin), and every gate that CONSULTS it therefore refuses. That
 * alone is not enough on the chat seam, which must first know whether the chat
 * IS a framework lane: a failed framework-row lookup that read as "no framework
 * row" would hand a non-admin a lane we could not classify. So that lookup is
 * split — `resolveFrameworkProjectId` distinguishes "resolved, no framework row"
 * (harmless) from "could not resolve" (refuse), and `frameworkChatHiddenForUser`
 * fails CLOSED on the latter. `frameworkProjectIdSoft` keeps the conflating
 * null for callers where "unknown" is safe (list EXCLUSION clauses).
 */

import prisma from '../../../config/database';

import { isAdminViewer } from '../../crossmodel/view/view-mode';
import {
  frameworkProjectSurfaceDisabled,
  instanceOwnRepoSlugSoft,
  isFrameworkProjectRow,
  type FrameworkProjectRow,
} from './framework-project';

/** The slice of an authenticated request this gate reads. */
export interface FrameworkCaller {
  id?: string | null;
  role?: string | null;
  email?: string | null;
  isChild?: boolean | null;
}

interface ResponseLike {
  status(code: number): { json(body: unknown): unknown };
}
type NextLike = (err?: unknown) => void;

/**
 * The canonical admin predicate — one authority, never a local copy (a copy is
 * how the org-admin gate once went green while omitting the owner-email leg).
 */
export function isFrameworkAdmin(user: FrameworkCaller | null | undefined): boolean {
  if (!user) return false;
  return isAdminViewer(user);
}

/**
 * Is this resolved project row the framework surface for THIS instance?
 * Identity respects the FRAMEWORK_PROJECT_SURFACE_DISABLED kill switch (an
 * operator who disarms the surface gets yesterday's UI back).
 */
export function isFrameworkSurfaceProject(
  row: FrameworkProjectRow | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isFrameworkProjectRow(row, instanceOwnRepoSlugSoft(env));
}

/** Human copy for a read refusal (names the admin-only surface). */
export function frameworkAdminRefusal(): string {
  return 'The Digby Framework surface is admin-only (platform internals: repo, lanes, agenda, digests). [refused: framework admin only]';
}

/** The body every non-admin framework refusal returns — never framework data. */
export const FRAMEWORK_ADMIN_REFUSAL_BODY = {
  error: frameworkAdminRefusal(),
  code: 'FRAMEWORK_ADMIN_ONLY',
} as const;

/**
 * Router middleware for surfaces that are framework-NATIVE end to end (no
 * generic user mode exists for them): guest → 401, any non-admin → 403.
 *
 * A router that mounts `rejectChild` for the whole router refuses a child
 * account first with CHILD_ACCOUNT_FORBIDDEN — also a 403, also before any
 * framework read, and ordering it either way is fine; the requirement is that
 * neither arm discloses anything.
 */
export const requireFrameworkAdmin = () => {
  return (req: { user?: FrameworkCaller | null }, res: ResponseLike, next: NextLike): void => {
    if (!req.user?.id) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!isFrameworkAdmin(req.user)) {
      res.status(403).json(FRAMEWORK_ADMIN_REFUSAL_BODY);
      return;
    }
    next();
  };
};

// ── row-level seams: generic routes that also carry user projects ────────────

/**
 * TRUE when this resolved row is the framework surface AND the caller is not an
 * admin — i.e. the response must be a refusal, not the row. Synchronous (no
 * query): every HTTP edge already holds `req.user` from the app-level guard.
 *
 * Use this on the GENERIC routes (`/projects/:id`, sessions, usage, workspace,
 * breadcrumbs, create-chat) that must keep serving ordinary users' own
 * projects: the row decides, never the route.
 */
export function frameworkRowRefused(
  req: { user?: FrameworkCaller | null },
  row: FrameworkProjectRow | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isFrameworkSurfaceProject(row, env)) return false;
  return !isFrameworkAdmin(req.user);
}

/**
 * LIST seam: may a list rendered FOR THIS USER include the framework row?
 * Resolves the caller's role from the DB (memoized) — list queries are built
 * from a userId, not a request. Fails CLOSED.
 */
export async function frameworkListVisibleForUser(userId: string | null | undefined): Promise<boolean> {
  return isFrameworkAdminUser(userId);
}

/**
 * The chat leg of the surface: TRUE when this chat is filed IN the framework
 * project. Deliberately NOT keyed on `isSupervisor`/`isProjectSupervisor` —
 * every user has their own supervisor lane (an ordinary product surface), and
 * this directive is about the platform's OWN framework project, not a user's
 * own automation.
 */
export function isFrameworkSurfaceChat(
  chat: { projectId?: string | null } | null | undefined,
  frameworkProjectId?: string | null,
): boolean {
  if (!chat || !frameworkProjectId) return false;
  if (frameworkProjectSurfaceDisabled()) return false;
  return chat.projectId === frameworkProjectId;
}

// ── the framework project's ID (one row per instance) ────────────────────────

let projectIdCache: { id: string | null; at: number } | null = null;

/**
 * The framework project's row id, or null when this instance has none. Cached
 * for 60 s: the row is a singleton, and this is consulted on chat/goal/digest
 * seams where a per-call scan of the project table would be wasteful.
 */
export async function frameworkProjectIdSoft(opts: { fresh?: boolean } = {}): Promise<string | null> {
  const r = await resolveFrameworkProjectId(opts);
  return r.ok ? r.id : null;
}

/**
 * The SAME resolution, but it distinguishes the two nulls that
 * `frameworkProjectIdSoft` deliberately conflates:
 *
 *   { ok: true,  id: null }  — resolved, and this instance has NO framework row
 *                             (selfhost with no own repo, or the kill switch).
 *                             Harmless: nothing to hide.
 *   { ok: false }            — the lookup itself FAILED (DB blip, corrupt row).
 *
 * A failure is NEVER memoized: pinning a null for the TTL on a transient blip
 * would be a fail-open window. NOTE this is a whole-table scan, so it serves the
 * LIST seams (an exclusion clause, where "unknown" simply excludes nothing new).
 * The CHAT seam does not use it — a chat already carries its projectId, so
 * `frameworkChatHiddenForUser` resolves that ONE row instead (see its docblock).
 */
export async function resolveFrameworkProjectId(
  opts: { fresh?: boolean } = {},
): Promise<{ ok: true; id: string | null } | { ok: false }> {
  if (frameworkProjectSurfaceDisabled()) return { ok: true, id: null };
  const now = Date.now();
  if (!opts.fresh && projectIdCache && now - projectIdCache.at < ROLE_TTL_MS) {
    return { ok: true, id: projectIdCache.id };
  }
  try {
    const rows = await prisma.crossModelProject.findMany({
      select: { id: true, repoUrl: true },
    });
    const id = rows.find((r) => isFrameworkSurfaceProject(r))?.id ?? null;
    projectIdCache = { id, at: now }; // memoize SUCCESS only
    return { ok: true, id };
  } catch {
    return { ok: false };
  }
}

/** Test seam: drop the singleton memo. */
export function __resetFrameworkProjectIdCache(): void {
  projectIdCache = null;
}

/**
 * SHOULD this chat read be hidden from `userId`? TRUE when the chat lives in
 * the framework project and the caller is not an admin. Callers turn that into
 * their surface's not-found answer (404), so existence never leaks.
 *
 * ASKS ABOUT THIS CHAT'S OWN PROJECT, not "which project among all of them is
 * the framework". Identity is a per-row question and a chat already carries the
 * projectId, so this is a single primary-key lookup rather than a scan of every
 * project row — and, critically, a failure is scoped to THIS one read instead of
 * 404-ing every regular user's session for the duration of a DB blip.
 *
 * FAIL CLOSED, narrowly: if the project row cannot be read we cannot prove this
 * is NOT a framework lane, so the NON-ADMIN is refused. Admins are checked
 * first and never issue the lookup, so the gate can never take the surface away
 * from the caller entitled to it.
 */
export async function frameworkChatHiddenForUser(
  chat: { projectId?: string | null } | null | undefined,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!chat?.projectId) return false;
  if (frameworkProjectSurfaceDisabled()) return false;
  if (await isFrameworkAdminUser(userId)) return false; // admins are never hidden
  let row: FrameworkProjectRow | null = null;
  try {
    row = await prisma.crossModelProject.findUnique({
      where: { id: chat.projectId },
      select: { id: true, repoUrl: true },
    });
  } catch {
    return true; // cannot classify this chat's project → refuse the non-admin
  }
  return isFrameworkSurfaceProject(row);
}

// ── user-id form (service seams that do not carry req.user) ──────────────────

const ROLE_TTL_MS = 60_000;
const roleCache = new Map<string, { admin: boolean; at: number }>();

/** Test seam: drop the memo (a suite that flips a mocked role between cases). */
export function __resetFrameworkAdminCache(): void {
  roleCache.clear();
}

/**
 * Resolve a USER ID's framework authority from the DB (role + email — the two
 * fields `isAdminViewer` reads). Memoized for 60 s. Fails CLOSED: a lookup
 * error means "not an admin", so a DB blip can never widen the surface.
 */
export async function isFrameworkAdminUser(
  userId: string | null | undefined,
  opts: { fresh?: boolean } = {},
): Promise<boolean> {
  if (!userId) return false;
  const now = Date.now();
  if (!opts.fresh) {
    const hit = roleCache.get(userId);
    if (hit && now - hit.at < ROLE_TTL_MS) return hit.admin;
  }
  let admin = false;
  try {
    const row = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, email: true },
    });
    admin = !!row && isFrameworkAdmin(row as FrameworkCaller);
  } catch {
    admin = false; // fail closed
  }
  roleCache.set(userId, { admin, at: now });
  return admin;
}