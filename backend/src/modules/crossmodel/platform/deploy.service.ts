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
import { buildRevision } from './build-revision';

export type DeployMode = 'pull' | 'fork';

export interface RunningBuild {
  /** Full commit SHA baked into the running container via DEPLOY_SHA, or null when unknown. */
  revision: string | null;
  /** Default deploy mode configured on this host ('fork' or 'pull'). */
  mode: DeployMode;
}

export interface DeployRequest {
  mode: DeployMode;
  /** pull: published image tag ('latest' or a pinned release tag). fork: unused. */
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
 * The mode a request with NO explicit mode gets. 'pull' (the historical and
 * upstream default) deploys the published release; 'fork' runs the host's
 * auto-update flow against the instance's own checkout (owner-confirmed
 * fork-first design, 2026-11-23: the box self-enhances, self-deploys, and
 * merges upstream — a one-click deploy should update the FORK build, not swap
 * it for the upstream release). An unrecognized value falls back to 'pull' —
 * an env typo must not brick the button.
 */
export function deployDefaultMode(env: NodeJS.ProcessEnv = process.env): DeployMode {
  return String(env.DEPLOY_DEFAULT_MODE ?? '').trim().toLowerCase() === 'fork' ? 'fork' : 'pull';
}

/** What commit SHA and deploy mode the currently running backend container was built with. */
export function readRunningBuild(env: NodeJS.ProcessEnv = process.env): RunningBuild {
  return {
    revision: buildRevision(env),
    mode: deployDefaultMode(env),
  };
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
 * half-written request. Two modes (2026-11-23): 'pull' deploys the published
 * release; 'fork' tells the host script to run the instance's own
 * auto-update flow (it needs a checkout + build toolchain on the host —
 * boxes without one get a clear failure from deploy.sh, not a silent
 * no-op). A request that omits the mode gets the host's configured default
 * (DEPLOY_DEFAULT_MODE; 'pull' when unset, so upstream behaviour is
 * unchanged).
 */
export async function requestDeploy(
  input: { mode?: unknown; tag?: unknown; by?: string },
  dir: string = deployStateDir(),
): Promise<DeployRequest> {
  const mode: DeployMode | null =
    input.mode === undefined || input.mode === null
      ? deployDefaultMode()
      : input.mode === 'pull' || input.mode === 'fork'
        ? input.mode
        : null;
  if (!mode) throw Object.assign(new Error('mode must be "pull" or "fork"'), { status: 400 });
  const tag = safeTag(input.tag);
  if (tag === null) throw Object.assign(new Error('tag must be 1-64 characters of A-Z a-z 0-9 . _ - (or empty to keep the .env pin)'), { status: 400 });

  await fs.mkdir(dir, { recursive: true });
  const request: DeployRequest = { mode, tag, by: String(input.by || ''), at: new Date().toISOString() };
  const tmp = path.join(dir, `.request.${process.pid}.${Date.now()}.json`);
  await fs.writeFile(tmp, JSON.stringify(request), 'utf8');
  await fs.rename(tmp, path.join(dir, 'request.json'));
  return request;
}