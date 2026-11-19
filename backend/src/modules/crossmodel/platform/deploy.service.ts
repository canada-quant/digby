/**
 * Self-host deployment state (2026-11-12).
 *
 * The running stack is a published-image deployment; the backend cannot run
 * `docker compose` itself (the socket proxy is filtered to coding sandboxes).
 * So the backend only READS a status file and WRITES an atomic request file;
 * a host systemd path unit runs `deploy.sh`, which pulls the published images
 * and recreates the stack, then writes the status back.
 *
 * State dir is mounted into the backend at /deploy-state (see the selfhost
 * compose). DEPLOY_ENABLED=1 arms the POST; without it the UI shows the
 * deployment card read-only.
 */
import fs from 'fs/promises';
import path from 'path';

export type DeployMode = 'pull';

export interface DeployRequest {
  mode: DeployMode;
  /** Published image tag to deploy ('latest' or a pinned release tag). */
  tag: string;
  by: string;
  at: string;
}

export interface DeployStatus {
  at: string;
  mode: string;
  tag: string;
  result: 'success' | 'failed';
  /** Why a deploy failed, when the host script recorded it (e.g. "pull failed"). */
  reason?: string | null;
  revision?: string | null;
  logTail?: string;
  by?: string;
}

export function deployStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.DEPLOY_STATE_DIR || '/deploy-state');
}

export function deployEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.DEPLOY_ENABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/**
 * Image tags are restricted to the docker tag grammar — never a shell string.
 * An EMPTY/omitted tag is valid and means "keep the operator's .env
 * DIGBY_IMAGE_TAG": the request carries no tag, so the host script does not
 * export one and compose falls back to the .env value. A pinned install is
 * never silently un-pinned to `latest` by a one-click deploy (review M1).
 */
function safeTag(tag: unknown): string | null {
  const s = String(tag ?? '').trim();
  if (!s) return ''; // keep the operator's pin
  return /^[A-Za-z0-9._-]{1,64}$/.test(s) ? s : null;
}

export async function readDeployStatus(dir: string = deployStateDir()): Promise<DeployStatus | null> {
  try {
    const raw = await fs.readFile(path.join(dir, 'status.json'), 'utf8');
    const parsed = JSON.parse(raw) as DeployStatus;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export async function deployPending(dir: string = deployStateDir()): Promise<boolean> {
  try {
    await fs.access(path.join(dir, 'request.json'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Queue one deploy. Atomic (tmp + rename) so the host path unit never reads a
 * half-written request. Only the 'pull published release' mode exists today;
 * a source build is deliberately not exposed (it needs a checkout + a build
 * toolchain on the host and is outside this button's contract).
 */
export async function requestDeploy(
  input: { mode?: unknown; tag?: unknown; by?: string },
  dir: string = deployStateDir(),
): Promise<DeployRequest> {
  const mode = input.mode === undefined || input.mode === 'pull' ? 'pull' : null;
  if (!mode) throw Object.assign(new Error('mode must be "pull"'), { status: 400 });
  const tag = safeTag(input.tag);
  if (tag === null) throw Object.assign(new Error('tag must be 1-64 characters of A-Z a-z 0-9 . _ - (or empty to keep the .env pin)'), { status: 400 });

  await fs.mkdir(dir, { recursive: true });
  const request: DeployRequest = { mode, tag, by: String(input.by || ''), at: new Date().toISOString() };
  const tmp = path.join(dir, `.request.${process.pid}.${Date.now()}.json`);
  await fs.writeFile(tmp, JSON.stringify(request), 'utf8');
  await fs.rename(tmp, path.join(dir, 'request.json'));
  return request;
}