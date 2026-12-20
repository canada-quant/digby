/**
 * SEC-9 / ENG-11 — the DATABASE half of the workspace policy: the admin's
 * workspace settings (one system_settings row, JSON) and the per-session
 * resolution of the run target + isolation policy (isolation.ts computes it).
 *
 * Read paths never throw: a settings read that fails answers the last value
 * this process saw (else the built-in defaults — today's behaviour); a session
 * read that fails answers null and the caller keeps its default.
 */

import prisma from '../../../../config/database';
import {
  computeIsolationPolicy, DEFAULT_WORKSPACE_SETTINGS, toWorkspaceKind,
  type IsolationPolicy, type IsolationTargetRow, type WorkspaceAdminSettings,
} from './isolation';
import { RUNTIME_NAME_RE } from './shell-quote';
import type { WorkspaceSpec } from './types';

export const WORKSPACE_SETTINGS_KEY = 'workspace_settings';
const SETTINGS_TTL_MS = 30_000;

let settingsCache: { at: number; value: WorkspaceAdminSettings } | null = null;

/** Parse the stored JSON; unknown / invalid fields fall back to the defaults. Pure. */
export function parseWorkspaceAdminSettings(raw: string | null | undefined): WorkspaceAdminSettings {
  if (!raw) return { ...DEFAULT_WORKSPACE_SETTINGS };
  try {
    const v = JSON.parse(raw);
    const defaultTargetId = typeof v?.defaultTargetId === 'string' && v.defaultTargetId.trim() ? v.defaultTargetId.trim() : null;
    const dockerRuntime = typeof v?.dockerRuntime === 'string' && RUNTIME_NAME_RE.test(v.dockerRuntime.trim()) ? v.dockerRuntime.trim() : null;
    return { defaultTargetId, untrustedNetworkOff: v?.untrustedNetworkOff === true, dockerRuntime };
  } catch {
    return { ...DEFAULT_WORKSPACE_SETTINGS };
  }
}

export async function getWorkspaceAdminSettings(opts?: { fresh?: boolean }): Promise<WorkspaceAdminSettings> {
  if (!opts?.fresh && settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value;
  try {
    const row = await (prisma as any).systemSetting.findUnique({ where: { key: WORKSPACE_SETTINGS_KEY } });
    const value = parseWorkspaceAdminSettings(row?.value ?? null);
    settingsCache = { at: Date.now(), value };
    return value;
  } catch {
    return settingsCache?.value ?? { ...DEFAULT_WORKSPACE_SETTINGS };
  }
}

export async function saveWorkspaceAdminSettings(next: WorkspaceAdminSettings): Promise<WorkspaceAdminSettings> {
  const value = parseWorkspaceAdminSettings(JSON.stringify(next));
  await (prisma as any).systemSetting.upsert({
    where: { key: WORKSPACE_SETTINGS_KEY },
    update: { value: JSON.stringify(value) },
    create: { key: WORKSPACE_SETTINGS_KEY, value: JSON.stringify(value) },
  });
  settingsCache = { at: Date.now(), value };
  return value;
}

/** Test seam. */
export function __resetWorkspaceSettingsCacheForTest(): void { settingsCache = null; }

const TARGET_SELECT = { id: true, type: true, name: true, networkMode: true, sandboxRuntime: true, enabled: true } as const;

export interface SessionWorkspaceResolution {
  policy: IsolationPolicy;
  /** Where the target came from. */
  targetSource: 'session' | 'project' | 'admin' | 'builtin';
  /** A configured target that is missing or disabled (the session then refuses rather than silently moving to docker). */
  targetProblem: string | null;
}

/**
 * Resolve a session's run target and isolation policy from the database.
 * null when the session row cannot be read (the caller keeps the built-in
 * default — and container.service re-resolves at ensure time).
 */
export async function resolveSessionWorkspace(sessionId: string): Promise<SessionWorkspaceResolution | null> {
  let row: any;
  try {
    row = await (prisma as any).chatCodingState.findUnique({
      where: { id: sessionId },
      select: {
        networkMode: true, workspaceTargetId: true,
        project: { select: { networkMode: true, workspaceTargetId: true, repoUrl: true, repoProvider: true } },
      },
    });
  } catch { return null; }
  if (!row) return null;
  const admin = await getWorkspaceAdminSettings();
  const sessionTarget = typeof row.workspaceTargetId === 'string' ? row.workspaceTargetId : null;
  const projectTarget = typeof row.project?.workspaceTargetId === 'string' ? row.project.workspaceTargetId : null;
  const targetId = sessionTarget ?? projectTarget ?? admin.defaultTargetId;
  let targetSource: SessionWorkspaceResolution['targetSource'] = sessionTarget ? 'session' : projectTarget ? 'project' : admin.defaultTargetId ? 'admin' : 'builtin';
  let target: IsolationTargetRow | null = null;
  let targetProblem: string | null = null;
  if (targetId) {
    try {
      target = await (prisma as any).workspaceTarget.findUnique({ where: { id: targetId }, select: TARGET_SELECT });
    } catch { target = null; targetProblem = 'the workspace target could not be read'; }
    if (!target && !targetProblem) targetProblem = 'the configured workspace target no longer exists';
    else if (target && target.enabled === false) targetProblem = `the workspace target "${target.name ?? targetId}" is disabled`;
    else if (target && !toWorkspaceKind(target.type)) targetProblem = `the workspace target "${target.name ?? targetId}" has an unknown type`;
    // A stale ADMIN default (the target was deleted or disabled after it was
    // picked) does not strand every session: the admin default simply stops
    // applying and the built-in docker target serves. A target the session or
    // its folder chose refuses instead of silently moving the work elsewhere.
    if (targetProblem && targetSource === 'admin') { target = null; targetProblem = null; targetSource = 'builtin'; }
  }
  const policy = computeIsolationPolicy({
    session: { networkMode: row.networkMode ?? null },
    project: row.project ?? null,
    target: targetProblem ? null : target,
    admin,
  });
  return { policy, targetSource, targetProblem };
}

/** The serializable spec a run carries (agentLoop input.workspace). null = nothing to carry (built-in default). */
export function specFromResolution(r: SessionWorkspaceResolution | null): WorkspaceSpec | null {
  if (!r) return null;
  const p = r.policy;
  if (!p.targetId && p.network === 'on' && !p.runtime && !r.targetProblem) return null; // today's default — carry nothing
  return {
    kind: p.targetKind,
    targetId: p.targetId,
    targetName: p.targetName ?? undefined,
    network: p.network,
    networkSource: p.networkSource,
    runtime: p.runtime,
    ...(r.targetProblem ? { targetProblem: r.targetProblem } : {}),
  } as WorkspaceSpec;
}
