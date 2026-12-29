/**
 * THE cross-session secret-path guard.
 *
 * `readWorktreeFileCore` / `readWorktreeRawCore` / `listWorktreeTreeCore`, the
 * Redis-published worktree snapshot and the cross-box remote-read responder
 * serve a session's worktree to callers other than that session's own agent:
 * the owner's Files tab, and — through `read_session_file` /
 * `list_session_files` — any project member (viewer included) or a sibling /
 * parent session. Those serve paths enforced the path jail, size and binary
 * guards but had NO secret filter: another session could ask for `.env` or
 * `.digby/secrets/*` and be served — from disk, from the snapshot (whose
 * publisher read the secret's bytes into Redis), or from the box that hosts
 * the worktree. This leaf closes that hole on every serve path.
 *
 * TWO layers:
 *  - HARD deny (pure, below): the `.env` family (`.env.<name>` and
 *    `<name>.env`, templates excepted), `.digby/secrets/**` at any depth, a
 *    small set of well-known credential filenames / key and secret-store
 *    extensions, and credential files known by directory + name (`.aws/`,
 *    `.docker/config.json`, `.kube/config`). Applied UNCONDITIONALLY on every
 *    serve surface — Files tab read, raw download, snapshot serve, snapshot
 *    publish, cross-box responder, cross-session tool reads. A repo cannot
 *    un-deny its own secrets by editing its ignore files.
 *  - SOFT layer: the TARGET worktree's `.digbyignore` (the scaffold writes one
 *    whose header says it "blocks reading real secret files … defense-in-depth
 *    on top of Digby's built-in secret deny"). Applied ONLY to the
 *    cross-session TOOL surface (read_session_file via coord-tools) and to the
 *    snapshot publisher, always on the box that HOSTS the worktree: on disk
 *    when it is this box, else by the cross-box responder for a read flagged
 *    `crossSession` (the requester refuses a live reply that does not attest
 *    the check — fail-closed for old responders). The
 *    owner's own Files tab / download keeps the hard deny only, so a repo's
 *    discovery exclusions (dist/, *.lock) never hide the owner's own build
 *    artifacts from the UI whose download route exists to serve them.
 *    Evaluated with `git check-ignore` and core.excludesFile pointed at the
 *    worktree's .digbyignore. Git's own semantics apply as-is: tracked files
 *    are immune, a negation (`!.env.example`) can only UN-ignore, and the
 *    repo's own .gitignore / info/exclude rules are folded in for UNTRACKED
 *    files — so the soft layer is a fail-closed superset of .digbyignore
 *    alone (an untracked, git-ignored file is not served cross-session while
 *    a .digbyignore exists). It can only add denials on top of the hard set.
 *
 * The hard deny is checked TWICE per read: on the caller's normalized REQUEST
 * path (so a denied name is refused with 403 whether or not the file exists —
 * no existence oracle) and on the REALPATH-RESOLVED repo-relative path that
 * `resolveSafeWorktreePath` returns (so an in-worktree symlink `link -> .env`
 * resolves to rel `.env` and is denied by what is actually served — the same
 * resolved-segment re-check resolveSafeWorktreePath already does for
 * .git/node_modules).
 *
 * Deliberately a LEAF module: worktree-files.ts, worktree-remote-read.ts,
 * worktree-snapshot.service.ts and deliverable-handoff.ts all import it, and
 * two of those already import each other — no cycles, no config/env chain, no
 * fs at import time (hermetic jest suites import these modules without
 * boundary mocks).
 */

import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { harnessGitConfigEnv, withNoExternalDiff } from './harness-git';

/**
 * Template suffixes: `.env.example` / `.env.sample` / `.env.template` /
 * `.env.defaults` stay READABLE — the scaffold's own .digbyignore allows
 * templates "so the agent can read required-variable lists", and an agent
 * legitimately needs the variable NAMES (never the values) to wire a
 * deployment.
 */
const ENV_TEMPLATE_SUFFIXES = new Set<string>(['example', 'sample', 'template', 'default', 'defaults']);

/** Credential files whose NAME is only ever a secret. Lowercase-exact. */
const SECRET_BASENAMES = new Set<string>([
  '.npmrc', // _authToken
  '.netrc', // login passwords
  '.pypirc', // package-index upload token
  '.git-credentials', // git credential-store plaintext tokens
  '.envrc', // direnv — exported environment values
  'kubeconfig', // cluster credentials (client certs / tokens)
  'credentials.json', // cloud SDK service-account shape
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', // SSH private keys
  '.htpasswd',
]);

/**
 * Key/certificate/state extensions — a file with this extension is key
 * material or a store of secret values, never source: TLS / SSH keys, PuTTY
 * keys (.ppk), Java keystores (.jks / .keystore), Terraform variable values
 * (.tfvars) and state (.tfstate, which carries every resource attribute in
 * plain text, passwords included).
 */
const SECRET_EXTENSIONS = new Set<string>(['.pem', '.key', '.p12', '.pfx', '.ppk', '.jks', '.keystore', '.tfvars', '.tfstate']);

/** Multi-dot secret suffixes the single-extension test cannot see. Lowercase. */
const SECRET_SUFFIXES: readonly string[] = ['.tfstate.backup', '.tfvars.json'];

/**
 * Credential files identified by their DIRECTORY + name (the name alone is
 * ordinary — `config`, `config.json`, `credentials` — so only this pairing is
 * denied): the AWS CLI store, the Docker client's auth store and the default
 * kubectl config. Lowercase; matched at any depth.
 */
const SECRET_DIR_FILES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['.aws', new Set(['credentials', 'config'])],
  ['.docker', new Set(['config.json'])],
  ['.kube', new Set(['config'])],
]);

/**
 * `<name>.env` (prod.env, app.env — a dotenv file by its other common naming)
 * is denied like `.env.<name>`; a template named that way (example.env,
 * app.example.env, sample.env …) stays readable, mirroring the `.env.example`
 * carve-out.
 */
function isDotenvSuffixName(n: string): boolean {
  if (!n.endsWith('.env') || n === '.env') return false;
  const stem = n.slice(0, -'.env'.length);
  const lastWord = stem.slice(stem.lastIndexOf('.') + 1);
  return !ENV_TEMPLATE_SUFFIXES.has(lastWord);
}

/**
 * TRUE ⇒ `name` (a file basename, any case) is a secret by its own name.
 * Pure; no fs. `.env.example` and friends are the carve-out.
 */
export function isSecretBasename(name: string): boolean {
  const n = String(name || '').toLowerCase();
  if (!n) return false;
  if (SECRET_BASENAMES.has(n)) return true;
  // `.env ` / `.env\t` — a shell-quoting or editor artifact — would otherwise
  // bypass the two prefix tests below and the extension branch. Trailing
  // whitespace is trimmed BEFORE matching so a file ON DISK with the padded
  // name is denied exactly like the clean one. Leading whitespace is left
  // alone: ` .env` is a different basename that no caller types as ".env",
  // and head-trimming would only add over-deny risk.
  const trimmed = n.replace(/\s+$/, '');
  if (trimmed === '.env' || trimmed.startsWith('.env.')) {
    const rest = trimmed.slice('.env.'.length);
    if (!rest) return true; // '.env.' — degenerate, never a template
    return !ENV_TEMPLATE_SUFFIXES.has(rest);
  }
  if (SECRET_BASENAMES.has(trimmed)) return true;
  if (isDotenvSuffixName(trimmed)) return true;
  if (SECRET_SUFFIXES.some((suf) => trimmed.endsWith(suf) && trimmed.length > suf.length)) return true;
  const ext = trimmed.slice(trimmed.lastIndexOf('.'));
  if (trimmed.includes('.') && SECRET_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * The HARD deny — pure test on a repo-relative posix path (the request path,
 * normalized, or the resolved rel from resolveSafeWorktreePath). TRUE ⇒ this
 * path must never be SERVED cross-session on any surface: content, raw bytes,
 * or snapshot bytes. Segments are compared case-insensitively (case-folding
 * filesystems alias `.Digby/Secrets/x` and `.ENV`).
 *
 * `.digby/secrets/**` is denied at ANY depth — the dir is the coding
 * credential store (git-excluded in every worktree), and a nested
 * `sub/.digby/secrets/x` is the same class of content.
 */
export function isDeniedSecretPath(rel: string): boolean {
  const segs = String(rel || '').split('/').filter((s) => s && s !== '.');
  if (!segs.length) return false;
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i].toLowerCase() === '.digby' && segs[i + 1].toLowerCase() === 'secrets') return true;
  }
  if (segs.length >= 2) {
    const names = SECRET_DIR_FILES.get(segs[segs.length - 2].toLowerCase());
    if (names && names.has(segs[segs.length - 1].toLowerCase().replace(/\s+$/, ''))) return true;
  }
  return isSecretBasename(segs[segs.length - 1]);
}

/** HTTP status for a denied read/raw — forbidden, and honest about why. */
export const SECRET_PATH_STATUS = 403;

/**
 * The refusal every serve path returns for a denied path. One message shape
 * for disk / snapshot / remote / tool surfaces, and it never varies with the
 * file's existence — a denied NAME is refused, full stop.
 */
export function secretRefusalMessage(rel: string): string {
  return `Secrets file refused: ${rel} is a secrets path (.env family, .digby/secrets, or a credential filename) and is never served from another session's worktree. Read a template instead (.env.example) or ask the session's owner for the specific value you need.`;
}

/** Body shape for { status, body } cores. */
export function secretRefusalBody(rel: string): { error: string } {
  return { error: secretRefusalMessage(rel) };
}

/** The refusal for a path the SOFT layer (the target's .digbyignore) denies. */
export function ignoredRefusalMessage(rel: string): string {
  return `Protected path refused: ${rel} is excluded by the target worktree's ignore rules (its .digbyignore, applied together with the repository's own ignore rules to untracked files) and is not served from another session's worktree. Read a template instead (.env.example) or ask the session's owner for the specific value you need.`;
}

/**
 * The refusal for a cross-session read the box hosting the worktree served
 * WITHOUT attesting that it applied the soft layer (a responder from before
 * the cross-session flag existed). Fail-closed: the file may be one the
 * target's .digbyignore excludes, so it is not served; a retry succeeds once
 * that box runs a version that applies the check.
 */
export function unattestedSoftCheckMessage(rel: string): string {
  return `Not served: ${rel} is served live by the box that hosts this worktree, and that box did not confirm it applied the worktree's ignore rules (.digbyignore) for a cross-session read. It is not shown from another session until it can be checked — try again shortly, or ask the session's owner.`;
}

// ── .digbyignore layering (soft; cross-session tool surface + snapshot publish) ──

/** git subprocess env — mirrors worktree-files' gitEnv hardening: no inherited
 *  provider secrets, no prompts, no user/system config, safe.directory=*. */
function gitEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/true',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    // safe.directory=* + harness-git hardening (hooks / fsmonitor /
    // filter / merge driver / ssh / credential / pager / signing / ext:: off).
    ...harnessGitConfigEnv([['safe.directory', '*']], cwd),
  };
}

interface GitOut { code: number; stdout: string; stderr: string }

function execGitCwd(args: string[], cwd: string, input?: string): Promise<GitOut> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git', withNoExternalDiff(args),
      { cwd, env: gitEnv(cwd), timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && (error as any).code === 'ENOENT') return reject(error);
        if (error && ((error as any).killed || (error as any).signal)) return reject(error);
        const code = typeof (error as any)?.code === 'number' ? (error as any).code : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* git exited early — the exit code carries the outcome */ });
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

/**
 * The set of `rels` the TARGET worktree's ignore rules deny, via ONE batched
 * `git check-ignore -z --stdin` with core.excludesFile pointed at the
 * worktree's .digbyignore. Empty set when the worktree has no .digbyignore.
 *
 * check-ignore must run INSIDE a repo (it exits 128 "not a git repository"
 * otherwise) — the worktree root IS a repo. Tracked files are immune (git's
 * own rule) and negations un-ignore; untracked files the repo's .gitignore /
 * info/exclude name are reported too (see the module header).
 *
 * FAIL-OPEN on git failure (same posture as the snapshot publisher's
 * check-ignore pass): a wedged repo degrades to the hard set only, never to a
 * crash or a hang. The hard set at every caller is the floor; this is extra.
 */
export async function digbyIgnoredSet(root: string, rels: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(rels.filter(Boolean))];
  if (!unique.length) return out;
  const ignoreFile = path.join(root, '.digbyignore');
  const st = await fs.stat(ignoreFile).catch(() => null);
  if (!st || !st.isFile()) return out; // no .digbyignore — hard set only
  try {
    // -z --stdin: NUL-separated in and out, so paths with spaces/newlines round-trip.
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const input = chunk.map((r) => r + '\0').join('');
      const r = await execGitCwd(
        ['-c', `core.excludesFile=${ignoreFile}`, 'check-ignore', '-z', '--stdin'],
        root,
        input,
      );
      if (r.code !== 0) continue; // 1 = nothing ignored; 128 = git error — fail open
      for (const p of r.stdout.split('\0')) {
        if (p) out.add(p);
      }
    }
  } catch {
    // fail-open — the hard set still applies at every caller
  }
  return out;
}

/** Single-path convenience for the read path. */
export async function isDigbyIgnored(root: string, rel: string): Promise<boolean> {
  return (await digbyIgnoredSet(root, [rel])).has(rel);
}
