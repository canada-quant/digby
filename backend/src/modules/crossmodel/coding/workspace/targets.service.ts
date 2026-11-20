/**
 * ENG-11 — workspace targets: the admin CRUD, the encrypted secrets, the SSH
 * host-key pin, connection tests, and the session / folder pick.
 *
 * CREDENTIALS: every secret (ssh private key, bearer tokens, CA / client
 * certificates, kubeconfig) is stored as ONE AES-256-GCM blob (`secretEnc`,
 * credentials.service encryptValue). The admin API answers which secret fields
 * are SET (booleans) — never a value, never a prefix. A write that omits a
 * secret keeps it; null clears it. Secrets are decrypted only to build a run's
 * workspace (loadTargetForRun) and are never logged.
 *
 * HOST KEYS: an ssh target connects only with a confirmed host key. "Scan"
 * stores the keys ssh-keyscan reports (or a pasted known_hosts / .pub line) as
 * PENDING and shows their SHA256 fingerprints; "confirm" takes the fingerprint
 * the admin verified out of band and pins exactly that key. Changing the host
 * or port drops the pin.
 */

import * as crypto from 'crypto';
import prisma from '../../../../config/database';
import { encryptValue, decryptValue } from '../credentials.service';
import { isolationSignature, runtimeLabel, toWorkspaceKind, type WorkspaceAdminSettings } from './isolation';
import { getWorkspaceAdminSettings, saveWorkspaceAdminSettings, resolveSessionWorkspace } from './policy';
import { RUNTIME_NAME_RE } from './shell-quote';
import { validateSshConfig, parseHostKeys, scanHostKeys, knownHostsLine, forgetSshClient, type ScannedHostKey } from './ssh';
import { validateKubernetesConfig } from './kubernetes';
import { validateRunnerConfig } from './remote-runner';
import type { WorkspaceKind } from './types';

export class WorkspaceTargetError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'WorkspaceTargetError'; }
}

/** Secret fields each target type may hold. */
export const SECRET_FIELDS: Readonly<Record<WorkspaceKind, readonly string[]>> = Object.freeze({
  docker: [], local: [],
  ssh: ['privateKey'],
  kubernetes: ['token', 'caCert', 'clientCert', 'clientKey', 'kubeconfig'],
  remote: ['token'],
});
const SECRET_MAX = { privateKey: 16_384, token: 8_192, caCert: 16_384, clientCert: 16_384, clientKey: 16_384, kubeconfig: 65_536 } as Record<string, number>;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,59}$/;

export interface WorkspaceTargetView {
  id: string;
  name: string;
  type: WorkspaceKind;
  description: string | null;
  enabled: boolean;
  config: Record<string, unknown>;
  /** Which secret fields are set. Never a value. */
  secrets: Record<string, boolean>;
  networkMode: 'on' | 'off' | null;
  sandboxRuntime: string | null;
  sandboxRuntimeLabel: string | null;
  /** Can this target enforce network-off? 'depends' = decided by the remote runner at connect. */
  networkOff: 'enforced' | 'unsupported' | 'depends';
  interactive: boolean;
  hostKey: { fingerprint: string | null; confirmedAt: string | null; confirmedBy: string | null; pending: Array<{ type: string; fingerprint: string }> } | null;
  lastTest: { at: string | null; ok: boolean | null; message: string | null };
  usage: { sessions: number; projects: number };
  createdAt: string;
  updatedAt: string;
}

/** The secret-free picker entry users see. */
export interface WorkspaceTargetOption {
  id: string | null;
  name: string;
  type: WorkspaceKind;
  description: string | null;
  networkOff: 'enforced' | 'unsupported' | 'depends';
  networkMode: 'on' | 'off' | null;
  sandboxRuntime: string | null;
}

export const BUILTIN_DOCKER_OPTION: WorkspaceTargetOption = Object.freeze({
  id: null, name: 'Docker (default)', type: 'docker', description: 'A per-session container on the Digby host.',
  networkOff: 'enforced', networkMode: null, sandboxRuntime: null,
}) as WorkspaceTargetOption;

function parseJson(raw: string | null | undefined): Record<string, unknown> {
  try { const v = JSON.parse(raw || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

function decryptSecrets(enc: string | null | undefined): Record<string, string> {
  if (!enc) return {};
  try { return parseJson(decryptValue(enc)) as Record<string, string>; } catch { return {}; }
}

function networkOffFor(type: WorkspaceKind, config: Record<string, unknown>): WorkspaceTargetView['networkOff'] {
  if (type === 'docker') return 'enforced';
  if (type === 'ssh') return config.useDocker === true ? 'enforced' : 'unsupported';
  if (type === 'kubernetes') return config.networkPolicyEnforced === false ? 'unsupported' : 'enforced';
  return 'depends'; // local: unshare probe at run time; remote: the runner says at connect
}

function interactiveFor(type: WorkspaceKind, config: Record<string, unknown>): boolean {
  return type === 'docker' || type === 'local' || type === 'kubernetes' || (type === 'ssh' && config.useDocker === true);
}

export function toTargetView(row: any, usage?: { sessions: number; projects: number }): WorkspaceTargetView {
  const type = toWorkspaceKind(row.type) ?? 'docker';
  const config = parseJson(row.config);
  const secrets = decryptSecrets(row.secretEnc);
  const pending = (() => {
    const p = parseJson(row.pendingHostKey);
    return Array.isArray((p as any).keys) ? ((p as any).keys as ScannedHostKey[]).map((k) => ({ type: k.type, fingerprint: k.fingerprint })) : [];
  })();
  return {
    id: row.id, name: row.name, type, description: row.description ?? null, enabled: row.enabled !== false,
    config,
    secrets: Object.fromEntries((SECRET_FIELDS[type] ?? []).map((f) => [f, typeof secrets[f] === 'string' && secrets[f].length > 0])),
    networkMode: row.networkMode === 'on' || row.networkMode === 'off' ? row.networkMode : null,
    sandboxRuntime: row.sandboxRuntime ?? null,
    sandboxRuntimeLabel: row.sandboxRuntime ? runtimeLabel(row.sandboxRuntime) : null,
    networkOff: networkOffFor(type, config),
    interactive: interactiveFor(type, config),
    hostKey: type === 'ssh' ? {
      fingerprint: row.hostKeyFingerprint ?? null,
      confirmedAt: row.hostKeyConfirmedAt ? new Date(row.hostKeyConfirmedAt).toISOString() : null,
      confirmedBy: row.hostKeyConfirmedBy ?? null,
      pending,
    } : null,
    lastTest: { at: row.lastTestAt ? new Date(row.lastTestAt).toISOString() : null, ok: row.lastTestOk ?? null, message: row.lastTestMessage ?? null },
    usage: usage ?? { sessions: 0, projects: 0 },
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export function toTargetOption(row: any): WorkspaceTargetOption {
  const v = toTargetView(row);
  return { id: v.id, name: v.name, type: v.type, description: v.description, networkOff: v.networkOff, networkMode: v.networkMode, sandboxRuntime: v.sandboxRuntime };
}

export interface TargetInput {
  name?: string;
  type?: string;
  description?: string | null;
  enabled?: boolean;
  config?: Record<string, unknown>;
  /** Write-only. A string sets the field, null clears it, an omitted field is kept. */
  secrets?: Record<string, string | null>;
  networkMode?: 'on' | 'off' | null;
  sandboxRuntime?: string | null;
}

/** Validate a type's config; returns the cleaned config or throws 400 with every reason. Pure. */
export function validateTargetConfig(type: WorkspaceKind, config: Record<string, unknown>): Record<string, unknown> {
  const c = { ...(config || {}) };
  let errs: string[] = [];
  if (type === 'ssh') { if (c.port !== undefined) c.port = Number(c.port); errs = validateSshConfig(c as any); }
  else if (type === 'kubernetes') errs = validateKubernetesConfig(c as any);
  else if (type === 'remote') errs = validateRunnerConfig(c as any);
  else if (Object.keys(c).length) errs = [`a ${type} target takes no connection settings`];
  if (typeof c.maxFileMb !== 'undefined' && !(Number(c.maxFileMb) > 0 && Number(c.maxFileMb) <= 4096)) errs.push('max file size must be 1–4096 MB');
  if (typeof c.maxTotalMb !== 'undefined' && !(Number(c.maxTotalMb) > 0 && Number(c.maxTotalMb) <= 65536)) errs.push('max sync size must be 1–65536 MB');
  for (const k of Object.keys(c)) if (/key|token|secret|password|kubeconfig/i.test(k) && k !== 'networkPolicyEnforced') errs.push(`"${k}" looks like a credential — put it in the secrets, not the settings`);
  if (errs.length) throw new WorkspaceTargetError(400, errs.join('; '));
  return c;
}

function cleanSecrets(type: WorkspaceKind, current: Record<string, string>, patch: Record<string, string | null> | undefined): Record<string, string> {
  const next = { ...current };
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(SECRET_FIELDS[type] ?? []).includes(k)) throw new WorkspaceTargetError(400, `"${k}" is not a secret of a ${type} target`);
    if (v === null || v === '') { delete next[k]; continue; }
    if (typeof v !== 'string') throw new WorkspaceTargetError(400, `secret "${k}" must be a string`);
    if (v.length > (SECRET_MAX[k] ?? 8192)) throw new WorkspaceTargetError(400, `secret "${k}" is too long`);
    if (k === 'privateKey' && !/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/.test(v)) {
      throw new WorkspaceTargetError(400, 'the SSH private key must be a PEM / OpenSSH private key block (-----BEGIN … PRIVATE KEY-----)');
    }
    if (k === 'privateKey' && /ENCRYPTED/.test(v)) throw new WorkspaceTargetError(400, 'a passphrase-protected SSH key cannot be used unattended — use an unencrypted deploy key for this target');
    next[k] = v;
  }
  for (const k of Object.keys(next)) if (!(SECRET_FIELDS[type] ?? []).includes(k)) delete next[k];
  return next;
}

function validateCommon(input: TargetInput): void {
  if (input.name !== undefined && !NAME_RE.test(String(input.name))) throw new WorkspaceTargetError(400, 'name must be 1–60 letters, digits, spaces or ._()-');
  if (input.networkMode !== undefined && input.networkMode !== null && input.networkMode !== 'on' && input.networkMode !== 'off') throw new WorkspaceTargetError(400, 'networkMode must be on, off or null');
  if (input.sandboxRuntime !== undefined && input.sandboxRuntime !== null && input.sandboxRuntime !== '' && !RUNTIME_NAME_RE.test(String(input.sandboxRuntime))) throw new WorkspaceTargetError(400, 'sandboxRuntime is not a valid runtime name');
  if (input.description !== undefined && input.description !== null && String(input.description).length > 280) throw new WorkspaceTargetError(400, 'description is limited to 280 characters');
}

async function usageCounts(ids: string[]): Promise<Map<string, { sessions: number; projects: number }>> {
  const out = new Map<string, { sessions: number; projects: number }>();
  for (const id of ids) out.set(id, { sessions: 0, projects: 0 });
  if (!ids.length) return out;
  try {
    const [s, p] = await Promise.all([
      (prisma as any).chatCodingState.groupBy({ by: ['workspaceTargetId'], where: { workspaceTargetId: { in: ids } }, _count: { _all: true } }),
      (prisma as any).crossModelProject.groupBy({ by: ['workspaceTargetId'], where: { workspaceTargetId: { in: ids } }, _count: { _all: true } }),
    ]);
    for (const r of s) out.get(r.workspaceTargetId)!.sessions = r._count._all;
    for (const r of p) out.get(r.workspaceTargetId)!.projects = r._count._all;
  } catch { /* counts are informational */ }
  return out;
}

export async function listTargets(): Promise<WorkspaceTargetView[]> {
  const rows = await (prisma as any).workspaceTarget.findMany({ orderBy: { name: 'asc' } });
  const usage = await usageCounts(rows.map((r: any) => r.id));
  return rows.map((r: any) => toTargetView(r, usage.get(r.id)));
}

async function getRow(id: string): Promise<any> {
  const row = await (prisma as any).workspaceTarget.findUnique({ where: { id } });
  if (!row) throw new WorkspaceTargetError(404, 'Workspace target not found');
  return row;
}

export async function getTargetView(id: string): Promise<WorkspaceTargetView> {
  const row = await getRow(id);
  return toTargetView(row, (await usageCounts([id])).get(id));
}

export async function createTarget(input: TargetInput, adminId: string | null): Promise<WorkspaceTargetView> {
  validateCommon(input);
  const type = toWorkspaceKind(input.type);
  if (!type) throw new WorkspaceTargetError(400, 'type must be docker, local, ssh, kubernetes or remote');
  if (!input.name) throw new WorkspaceTargetError(400, 'name is required');
  const config = validateTargetConfig(type, input.config ?? {});
  const secrets = cleanSecrets(type, {}, input.secrets);
  try {
    const row = await (prisma as any).workspaceTarget.create({
      data: {
        name: input.name, type, description: input.description ?? null, enabled: input.enabled !== false,
        config: JSON.stringify(config),
        secretEnc: Object.keys(secrets).length ? encryptValue(JSON.stringify(secrets)) : null,
        networkMode: input.networkMode ?? null,
        sandboxRuntime: input.sandboxRuntime || null,
        createdBy: adminId,
      },
    });
    return toTargetView(row);
  } catch (err: any) {
    if (err?.code === 'P2002') throw new WorkspaceTargetError(409, 'a workspace target with that name already exists');
    throw err;
  }
}

export async function updateTarget(id: string, input: TargetInput, _adminId: string | null): Promise<WorkspaceTargetView> {
  validateCommon(input);
  const row = await getRow(id);
  const type = toWorkspaceKind(row.type) ?? 'docker';
  if (input.type !== undefined && input.type !== type) throw new WorkspaceTargetError(400, 'a target\'s type cannot change — create a new target');
  const data: Record<string, unknown> = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.description !== undefined) data.description = input.description;
  if (input.enabled !== undefined) data.enabled = input.enabled === true;
  if (input.networkMode !== undefined) data.networkMode = input.networkMode;
  if (input.sandboxRuntime !== undefined) data.sandboxRuntime = input.sandboxRuntime || null;
  if (input.config !== undefined) {
    const prev = parseJson(row.config);
    const next = validateTargetConfig(type, input.config);
    data.config = JSON.stringify(next);
    // A different host / port is a different machine: its key must be confirmed again.
    if (type === 'ssh' && (prev.host !== next.host || Number(prev.port ?? 22) !== Number(next.port ?? 22))) {
      Object.assign(data, { knownHosts: null, hostKeyFingerprint: null, hostKeyConfirmedAt: null, hostKeyConfirmedBy: null, pendingHostKey: null });
    }
  }
  if (input.secrets !== undefined) {
    const next = cleanSecrets(type, decryptSecrets(row.secretEnc), input.secrets);
    data.secretEnc = Object.keys(next).length ? encryptValue(JSON.stringify(next)) : null;
  }
  try {
    const updated = await (prisma as any).workspaceTarget.update({ where: { id }, data });
    if (type === 'ssh') await forgetSshClient(id);
    return toTargetView(updated, (await usageCounts([id])).get(id));
  } catch (err: any) {
    if (err?.code === 'P2002') throw new WorkspaceTargetError(409, 'a workspace target with that name already exists');
    throw err;
  }
}

export async function deleteTarget(id: string): Promise<void> {
  const row = await getRow(id);
  await (prisma as any).workspaceTarget.delete({ where: { id } });
  if (row.type === 'ssh') await forgetSshClient(id);
  const settings = await getWorkspaceAdminSettings({ fresh: true });
  if (settings.defaultTargetId === id) await saveWorkspaceAdminSettings({ ...settings, defaultTargetId: null });
}

// ── SSH host-key pin ─────────────────────────────────────────────────────────

export async function scanTargetHostKey(id: string, opts: { paste?: string } = {}, scanner: typeof scanHostKeys = scanHostKeys): Promise<WorkspaceTargetView> {
  const row = await getRow(id);
  if (row.type !== 'ssh') throw new WorkspaceTargetError(400, 'only ssh targets have a host key');
  const cfg = parseJson(row.config);
  let keys: ScannedHostKey[];
  if (opts.paste !== undefined) {
    keys = parseHostKeys(String(opts.paste).slice(0, 16_384));
    if (!keys.length) throw new WorkspaceTargetError(400, 'no SSH public host key found in the pasted text (expected a known_hosts or .pub line)');
  } else {
    try { keys = await scanner(String(cfg.host), Number(cfg.port ?? 22)); } catch (err: any) {
      throw new WorkspaceTargetError(502, `could not scan the host key of ${cfg.host}: ${String(err?.message ?? err).slice(0, 200)}`);
    }
    if (!keys.length) throw new WorkspaceTargetError(502, `${cfg.host} answered no SSH host key`);
  }
  const updated = await (prisma as any).workspaceTarget.update({
    where: { id }, data: { pendingHostKey: JSON.stringify({ keys, scannedAt: new Date().toISOString(), source: opts.paste !== undefined ? 'paste' : 'scan' }) },
  });
  return toTargetView(updated);
}

/** Pin the pending key whose fingerprint the admin confirmed (exact match, SHA256:…). */
export async function confirmTargetHostKey(id: string, fingerprint: string, adminId: string | null): Promise<WorkspaceTargetView> {
  const row = await getRow(id);
  if (row.type !== 'ssh') throw new WorkspaceTargetError(400, 'only ssh targets have a host key');
  const pending = parseJson(row.pendingHostKey) as { keys?: ScannedHostKey[] };
  const want = String(fingerprint || '').trim();
  const match = (pending.keys || []).find((k) => crypto.timingSafeEqual(
    crypto.createHash('sha256').update(k.fingerprint).digest(), crypto.createHash('sha256').update(want).digest(),
  ));
  if (!match) throw new WorkspaceTargetError(409, 'that fingerprint does not match a scanned host key — scan again and compare the fingerprint with the server (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub)');
  const updated = await (prisma as any).workspaceTarget.update({
    where: { id },
    data: {
      knownHosts: knownHostsLine(id, match), hostKeyFingerprint: match.fingerprint,
      hostKeyConfirmedAt: new Date(), hostKeyConfirmedBy: adminId, pendingHostKey: null,
    },
  });
  await forgetSshClient(id);
  return toTargetView(updated);
}

// ── Loading a target for a run (server-side only: decrypted secrets) ─────────

export interface LoadedTarget {
  id: string; name: string; type: WorkspaceKind; enabled: boolean;
  config: Record<string, any>; secrets: Record<string, string>; knownHosts: string | null;
  networkMode: string | null; sandboxRuntime: string | null;
}

export async function loadTargetForRun(id: string): Promise<LoadedTarget | null> {
  const row = await (prisma as any).workspaceTarget.findUnique({ where: { id } });
  if (!row) return null;
  return {
    id: row.id, name: row.name, type: toWorkspaceKind(row.type) ?? 'docker', enabled: row.enabled !== false,
    config: parseJson(row.config), secrets: decryptSecrets(row.secretEnc), knownHosts: row.knownHosts ?? null,
    networkMode: row.networkMode ?? null, sandboxRuntime: row.sandboxRuntime ?? null,
  };
}

export async function recordTargetTest(id: string, ok: boolean, message: string): Promise<void> {
  await (prisma as any).workspaceTarget.update({
    where: { id }, data: { lastTestAt: new Date(), lastTestOk: ok, lastTestMessage: message.slice(0, 500) },
  }).catch(() => undefined);
}

// ── Pickers (users) ─────────────────────────────────────────────────────────

export async function listTargetOptions(): Promise<WorkspaceTargetOption[]> {
  const rows = await (prisma as any).workspaceTarget.findMany({ where: { enabled: true }, orderBy: { name: 'asc' } });
  return [BUILTIN_DOCKER_OPTION, ...rows.map(toTargetOption)];
}

async function assertPickable(targetId: string | null | undefined): Promise<void> {
  if (targetId === undefined || targetId === null) return;
  const row = await (prisma as any).workspaceTarget.findUnique({ where: { id: targetId }, select: { id: true, enabled: true } });
  if (!row) throw new WorkspaceTargetError(400, 'unknown workspace target');
  if (row.enabled === false) throw new WorkspaceTargetError(400, 'that workspace target is disabled');
}

function validateNetworkPick(v: unknown): void {
  if (v !== undefined && v !== null && v !== 'on' && v !== 'off') throw new WorkspaceTargetError(400, 'networkMode must be on, off or null (inherit)');
}

export interface SessionWorkspaceView {
  sessionId: string;
  /** The session's own picks (null = inherit). */
  targetId: string | null;
  networkMode: 'on' | 'off' | null;
  /** The folder's picks (null = inherit). */
  project: { id: string; targetId: string | null; networkMode: 'on' | 'off' | null } | null;
  effective: {
    targetId: string | null; name: string; type: WorkspaceKind; source: string;
    network: 'on' | 'off'; networkSource: string; networkLocked: boolean;
    /** The effective target cannot enforce network-off (the session will refuse to run with network off there). */
    networkOffUnenforceable: boolean;
    runtime: string | null; runtimeLabel: string | null;
    problem: string | null;
    signature: string;
  };
  options: WorkspaceTargetOption[];
  admin: Pick<WorkspaceAdminSettings, 'untrustedNetworkOff'>;
}

export async function getSessionWorkspaceView(sessionId: string): Promise<SessionWorkspaceView | null> {
  const row = await (prisma as any).chatCodingState.findUnique({
    where: { id: sessionId },
    select: { id: true, userId: true, workspaceTargetId: true, networkMode: true, project: { select: { id: true, workspaceTargetId: true, networkMode: true } } },
  });
  if (!row) return null;
  const [res, options, admin] = await Promise.all([resolveSessionWorkspace(sessionId), listTargetOptions(), getWorkspaceAdminSettings()]);
  const p = res?.policy;
  const opt = options.find((o) => o.id === (p?.targetId ?? null)) ?? BUILTIN_DOCKER_OPTION;
  const mode = (v: unknown) => (v === 'on' || v === 'off' ? v : null);
  return {
    sessionId,
    targetId: row.workspaceTargetId ?? null,
    networkMode: mode(row.networkMode),
    project: row.project ? { id: row.project.id, targetId: row.project.workspaceTargetId ?? null, networkMode: mode(row.project.networkMode) } : null,
    effective: {
      targetId: p?.targetId ?? null, name: opt.name, type: p?.targetKind ?? 'docker', source: res?.targetSource ?? 'builtin',
      network: p?.network ?? 'on', networkSource: p?.networkSource ?? 'default', networkLocked: p?.networkLocked ?? false,
      networkOffUnenforceable: (p?.network ?? 'on') === 'off' && opt.networkOff === 'unsupported',
      runtime: p?.runtime ?? null, runtimeLabel: p?.runtime ? runtimeLabel(p.runtime) : null,
      problem: res?.targetProblem ?? null,
      signature: isolationSignature({ network: p?.network ?? 'on', runtime: p?.runtime ?? null }),
    },
    options,
    admin: { untrustedNetworkOff: admin.untrustedNetworkOff },
  };
}

export async function setSessionWorkspace(sessionId: string, patch: { targetId?: string | null; networkMode?: 'on' | 'off' | null }): Promise<void> {
  validateNetworkPick(patch.networkMode);
  await assertPickable(patch.targetId);
  const data: Record<string, unknown> = {};
  if (patch.targetId !== undefined) data.workspaceTargetId = patch.targetId;
  if (patch.networkMode !== undefined) data.networkMode = patch.networkMode;
  if (!Object.keys(data).length) throw new WorkspaceTargetError(400, 'nothing to change (targetId and/or networkMode)');
  await (prisma as any).chatCodingState.update({ where: { id: sessionId }, data });
}

export async function setProjectWorkspace(projectId: string, patch: { targetId?: string | null; networkMode?: 'on' | 'off' | null }): Promise<void> {
  validateNetworkPick(patch.networkMode);
  await assertPickable(patch.targetId);
  const data: Record<string, unknown> = {};
  if (patch.targetId !== undefined) data.workspaceTargetId = patch.targetId;
  if (patch.networkMode !== undefined) data.networkMode = patch.networkMode;
  if (!Object.keys(data).length) throw new WorkspaceTargetError(400, 'nothing to change (targetId and/or networkMode)');
  await (prisma as any).crossModelProject.update({ where: { id: projectId }, data });
}

export async function getProjectWorkspaceView(projectId: string): Promise<{ projectId: string; targetId: string | null; networkMode: 'on' | 'off' | null; imported: boolean; options: WorkspaceTargetOption[]; admin: Pick<WorkspaceAdminSettings, 'untrustedNetworkOff' | 'defaultTargetId'> } | null> {
  const row = await (prisma as any).crossModelProject.findUnique({ where: { id: projectId }, select: { id: true, workspaceTargetId: true, networkMode: true, repoUrl: true, repoProvider: true } });
  if (!row) return null;
  const [options, admin] = await Promise.all([listTargetOptions(), getWorkspaceAdminSettings()]);
  return {
    projectId, targetId: row.workspaceTargetId ?? null,
    networkMode: row.networkMode === 'on' || row.networkMode === 'off' ? row.networkMode : null,
    imported: row.repoProvider === 'github' || row.repoProvider === 'git' || !!row.repoUrl,
    options, admin: { untrustedNetworkOff: admin.untrustedNetworkOff, defaultTargetId: admin.defaultTargetId },
  };
}

// ── Admin defaults ──────────────────────────────────────────────────────────

export async function updateWorkspaceSettings(patch: Partial<WorkspaceAdminSettings>): Promise<WorkspaceAdminSettings> {
  const cur = await getWorkspaceAdminSettings({ fresh: true });
  const next: WorkspaceAdminSettings = { ...cur };
  if (patch.defaultTargetId !== undefined) {
    if (patch.defaultTargetId !== null) await assertPickable(patch.defaultTargetId);
    next.defaultTargetId = patch.defaultTargetId;
  }
  if (patch.untrustedNetworkOff !== undefined) next.untrustedNetworkOff = patch.untrustedNetworkOff === true;
  if (patch.dockerRuntime !== undefined) {
    if (patch.dockerRuntime !== null && patch.dockerRuntime !== '' && !RUNTIME_NAME_RE.test(String(patch.dockerRuntime))) throw new WorkspaceTargetError(400, 'dockerRuntime is not a valid runtime name');
    next.dockerRuntime = patch.dockerRuntime || null;
  }
  return saveWorkspaceAdminSettings(next);
}
