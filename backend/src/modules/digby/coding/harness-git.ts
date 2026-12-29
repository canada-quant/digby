/**
 * HARNESS GIT HARDENING (wave E security fix A, 2026-11-23 + residuals closed
 * 2026-11-24) — the ONE place that says how a git subprocess the HARNESS starts
 * (in the backend / worker PROCESS, outside any session container) must be
 * configured.
 *
 * THE HOLE: harness git runs as the worker's own user on repositories a
 * session's shell can write to (its worktree and the project's shared bare
 * mirror, whose `config` and `hooks/` every worktree reads). A repository hook
 * (pre-commit, post-commit, pre-push, post-checkout, reference-transaction …),
 * a `core.fsmonitor` command, an attribute-selected `filter.<name>.clean|smudge|
 * process` or `merge.<name>.driver` command, a URL-scoped `credential.<url>.helper`,
 * an `http.proxy`, a `remote.<name>.uploadpack|receivepack`, or a
 * `url.<base>.insteadOf|pushInsteadOf` rewrite planted there would execute HERE
 * or redirect authenticated fetches/pushes — able to read the worker's
 * /proc/<pid>/environ (database URL, provider keys), exfiltrate GitHub tokens,
 * or read every other tenant's workspace on the shared volume.
 *
 * THE FIX:
 *  1. Every harness git call carries HARNESS_GIT_SAFE_CONFIG via
 *     `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` (which
 *     outranks every config file), and diff-family subcommands get
 *     `--no-ext-diff --no-textconv` (an empty `diff.external` is not a valid
 *     override: git then tries to run "" and every diff dies — verified).
 *  2. Repo-local config inspection (`repoConfigNeutralizationPairs`) reads the
 *     target repository's local config (`<commonDir>/config`,
 *     `<gitDir>/config.worktree`, and any `[include]` / `[includeIf]` targets)
 *     in pure Node without spawning git, and neutralizes every arbitrary-named
 *     `filter.<name>.clean|smudge|process|required`, `merge.<name>.driver`,
 *     `merge.default`, `credential.<url>.helper`, `http.proxy`,
 *     `http.<url>.proxy`, `http.extraHeader`, `http.<url>.extraHeader`, and
 *     `remote.<name>.uploadpack|receivepack` via `GIT_CONFIG_COUNT`.
 *  3. Authenticated remote pushes/fetches NEVER embed tokens in URLs — they
 *     pass clean tokenless URLs with ONE host-scoped
 *     `http.<origin>.extraHeader = Authorization: Basic <base64>` in
 *     subprocess env only (ONE scope — git sends a header line per DISTINCT
 *     matching `http.<url>.extraHeader` key, so origin + exact-URL scopes
 *     together made GitHub 400 `Duplicate header: "Authorization"`,
 *     ticket 6ff83c35), neutralize shorter-prefix
 *     `url.<base>.insteadOf` / `pushInsteadOf` via longest-match identity
 *     overrides `url.<cleanUrl>.(push)insteadOf = <cleanUrl>`, and refuse
 *     BEFORE spawning git if repo config defines an exact-length conflicting
 *     `insteadOf` / `pushInsteadOf` rule that git's tie-breaker would favor
 *     (`HarnessGitUrlRewriteError`).
 */

import * as fs from 'fs';
import * as path from 'path';

/** The config every harness git call carries — applied LAST, so it wins over a caller's pairs too. */
export const HARNESS_GIT_SAFE_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = Object.freeze([
  // No repository hook runs: hooks are looked up as `<hooksPath>/<name>`, and
  // nothing exists under /dev/null.
  ['core.hooksPath', '/dev/null'],
  // No fsmonitor command runs on status / diff / add / commit.
  ['core.fsmonitor', 'false'],
  // Plain ssh (a planted core.sshCommand would run on any ssh transport).
  ['core.sshCommand', 'ssh'],
  // Never a configured pager (harness stdout is not a tty, but be explicit).
  ['core.pager', 'cat'],
  // An EMPTY credential.helper resets the global/unscoped helper list.
  // URL-scoped `credential.<url>.helper` entries are additionally neutralized
  // per-repo by `repoConfigNeutralizationPairs`.
  ['credential.helper', ''],
  // A planted commit.gpgSign=true + gpg.program would run on every harness commit.
  ['commit.gpgSign', 'false'],
  ['tag.gpgSign', 'false'],
  // The ext:: transport runs an arbitrary command.
  ['protocol.ext.allow', 'never'],
  // Ignore any repo/global core.attributesFile pointer (in-repo .gitattributes
  // drivers are neutralized via repoConfigNeutralizationPairs).
  ['core.attributesFile', '/dev/null'],
]) as ReadonlyArray<readonly [string, string]>;

/** Flat `-c key=value` args for the safe config (for callers that prefix argv rather than set the env). */
export function harnessGitConfigArgs(): string[] {
  const out: string[] = [];
  for (const [k, v] of HARNESS_GIT_SAFE_CONFIG) out.push('-c', `${k}=${v}`);
  return out;
}

// ── Repo-local config inspection & neutralization ───────────────────────────

const MAX_CONFIG_FILE_BYTES = 1024 * 1024;
const MAX_INCLUDE_DEPTH = 16;
const MAX_CONFIG_FILES = 64;

export interface RepoUrlRewriteRule {
  base: string;
  kind: 'insteadOf' | 'pushInsteadOf';
  prefix: string;
}

export interface RepoGitConfigInspection {
  filterNames: string[];
  mergeDriverNames: string[];
  hasMergeDefault: boolean;
  credentialHelperUrls: string[];
  hasHttpProxy: boolean;
  httpProxyUrls: string[];
  hasHttpExtraHeader: boolean;
  httpExtraHeaderUrls: string[];
  remoteUploadPackNames: string[];
  remoteReceivePackNames: string[];
  urlRewrites: RepoUrlRewriteRule[];
}

interface ParsedConfigEntry {
  section: string;
  subsection: string | null;
  key: string;
  value: string;
}

function splitCeilingDirs(ceiling?: string): Set<string> {
  const raw = ceiling ?? process.env.GIT_CEILING_DIRECTORIES ?? '';
  if (!raw) return new Set();
  const out = new Set<string>();
  for (const part of raw.split(path.delimiter)) {
    const trimmed = part.trim();
    if (trimmed) out.add(path.resolve(trimmed));
  }
  return out;
}

function statSafe(p: string): fs.Stats | null {
  try { return fs.statSync(p); } catch { return null; }
}

/**
 * Resolve `<gitDir>` and `<commonDir>` for `cwd` in pure Node (no subprocess),
 * handling standard repos, bare repos, linked worktrees (`.git` gitfile +
 * `commondir`), and `GIT_CEILING_DIRECTORIES`. Returns null when `cwd` is not
 * inside a git repository on disk.
 */
export function resolveGitDirsSync(
  cwd?: string,
  ceiling?: string,
): { gitDir: string; commonDir: string } | null {
  if (!cwd) return null;
  const start = path.resolve(cwd);
  const st0 = statSafe(start);
  if (!st0 || !st0.isDirectory()) return null;

  // Bare repo check on start directory itself (`HEAD` + `config` files directly inside).
  const bareHead = statSafe(path.join(start, 'HEAD'));
  const bareCfg = statSafe(path.join(start, 'config'));
  if (bareHead?.isFile() && bareCfg?.isFile()) {
    return { gitDir: start, commonDir: start };
  }

  const ceilings = splitCeilingDirs(ceiling);
  let cur = start;
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = path.join(cur, '.git');
    const st = statSafe(dotGit);
    if (st?.isDirectory()) {
      return { gitDir: dotGit, commonDir: dotGit };
    }
    if (st?.isFile()) {
      try {
        const raw = fs.readFileSync(dotGit, 'utf8');
        const m = raw.match(/^gitdir:\s*(.+?)\s*$/m);
        if (!m) return null;
        const gitDir = path.resolve(cur, m[1]);
        let commonDir = gitDir;
        const commonFile = path.join(gitDir, 'commondir');
        if (statSafe(commonFile)?.isFile()) {
          const relCommon = fs.readFileSync(commonFile, 'utf8').trim();
          if (relCommon) commonDir = path.resolve(gitDir, relCommon);
        }
        return { gitDir, commonDir };
      } catch {
        return null;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur || ceilings.has(parent)) break;
    cur = parent;
  }
  return null;
}

/** Parse a git config value, stripping comments outside quotes and unescaping git's escapes. */
function parseGitConfigValue(raw: string): string {
  let inQuotes = false;
  let out = '';
  let lastNonWsOutside = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (!inQuotes && (ch === '#' || ch === ';')) break;
    if (ch === '"') {
      inQuotes = !inQuotes;
      if (!inQuotes) lastNonWsOutside = out.length;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[++i];
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else out += next;
      lastNonWsOutside = out.length;
      continue;
    }
    if (!inQuotes && (ch === ' ' || ch === '\t')) {
      if (out.length === 0) continue; // trim leading whitespace outside quotes
      out += ch;
      continue;
    }
    out += ch;
    lastNonWsOutside = out.length;
  }
  return lastNonWsOutside >= 0 ? out.slice(0, lastNonWsOutside) : out.trim();
}

/**
 * Parse a section header starting at `[` in `line`. Supports:
 *   - `[section]`
 *   - `[section "subsection"]` (with `\"` / `\\` escapes, case-preserved)
 *   - `[section.subsection]` (deprecated dot syntax, lowercased per git)
 * Returns the parsed header plus any trailing text after `]` (git allows
 * `[section "sub"] key = value` on one line).
 */
function parseSectionHeader(
  line: string,
): { section: string; subsection: string | null; rest: string } | null {
  if (!line.startsWith('[')) return null;
  let i = 1;
  let section = '';
  while (i < line.length && /[A-Za-z0-9-]/.test(line[i])) section += line[i++];
  if (!section) return null;
  const sectionLower = section.toLowerCase();

  // Case 1: `[section]`
  if (line[i] === ']') {
    return { section: sectionLower, subsection: null, rest: line.slice(i + 1) };
  }
  // Case 2: `[section.subsection]` (deprecated dot syntax; lowercased by git)
  if (line[i] === '.') {
    i++;
    let sub = '';
    while (i < line.length && line[i] !== ']') sub += line[i++];
    if (line[i] !== ']') return null;
    return { section: sectionLower, subsection: sub.toLowerCase(), rest: line.slice(i + 1) };
  }
  // Case 3: `[section "subsection"]`
  if (line[i] === ' ' || line[i] === '\t') {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (line[i] !== '"') return null;
    i++;
    let sub = '';
    while (i < line.length && line[i] !== '"') {
      if (line[i] === '\\' && i + 1 < line.length) sub += line[++i];
      else sub += line[i];
      i++;
    }
    if (line[i] !== '"') return null;
    i++;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (line[i] !== ']') return null;
    return { section: sectionLower, subsection: sub, rest: line.slice(i + 1) };
  }
  return null;
}

/** Parse git INI config text into flat entries (handles continuations, comments, inline headers). */
export function parseGitConfigText(text: string): ParsedConfigEntry[] {
  // Normalize CRLF and join trailing-backslash line continuations.
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const logicalLines: string[] = [];
  let buf = '';
  for (const raw of rawLines) {
    // Count trailing consecutive backslashes (an odd number means continuation).
    let bs = 0;
    for (let j = raw.length - 1; j >= 0 && raw[j] === '\\'; j--) bs++;
    if (bs % 2 === 1) {
      buf += raw.slice(0, -1);
    } else {
      logicalLines.push(buf + raw);
      buf = '';
    }
  }
  if (buf) logicalLines.push(buf);

  const entries: ParsedConfigEntry[] = [];
  let curSection = '';
  let curSubsection: string | null = null;

  const parseAssignment = (stmt: string): void => {
    const s = stmt.trim();
    if (!s || s.startsWith('#') || s.startsWith(';') || !curSection) return;
    const eq = s.indexOf('=');
    if (eq === -1) {
      // Bare key without `=` (boolean true); strip trailing comment.
      const key = s.replace(/[#;].*$/, '').trim().toLowerCase();
      if (/^[a-z][a-z0-9-]*$/.test(key)) {
        entries.push({ section: curSection, subsection: curSubsection, key, value: 'true' });
      }
      return;
    }
    const key = s.slice(0, eq).trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(key)) return;
    const value = parseGitConfigValue(s.slice(eq + 1));
    entries.push({ section: curSection, subsection: curSubsection, key, value });
  };

  for (const line of logicalLines) {
    let trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    while (trimmed.startsWith('[')) {
      const hdr = parseSectionHeader(trimmed);
      if (!hdr) break;
      curSection = hdr.section;
      curSubsection = hdr.subsection;
      trimmed = hdr.rest.trim();
    }
    if (trimmed) parseAssignment(trimmed);
  }
  return entries;
}

const safeConfigKeySegment = (s: string): boolean => !s.includes('\n') && !s.includes('\r') && !s.includes('\0');

/**
 * Inspect the repository's local git config (including `config.worktree` and
 * recursively any `[include]` / `[includeIf]` files) to discover every
 * arbitrary-named filter, merge driver, URL-scoped credential helper, HTTP
 * proxy/header, remote pack override, and `url.*.insteadOf` / `pushInsteadOf`
 * rule. Pure Node fs, never spawns git, never throws.
 */
export function inspectRepoGitConfigSync(
  cwd?: string,
  opts: { home?: string; ceiling?: string } = {},
): RepoGitConfigInspection | null {
  const dirs = resolveGitDirsSync(cwd, opts.ceiling);
  if (!dirs) return null;

  const filterNames = new Set<string>();
  const mergeDriverNames = new Set<string>();
  let hasMergeDefault = false;
  const credentialHelperUrls = new Set<string>();
  let hasHttpProxy = false;
  const httpProxyUrls = new Set<string>();
  let hasHttpExtraHeader = false;
  const httpExtraHeaderUrls = new Set<string>();
  const remoteUploadPackNames = new Set<string>();
  const remoteReceivePackNames = new Set<string>();
  const urlRewrites: RepoUrlRewriteRule[] = [];

  const visited = new Set<string>();
  let filesRead = 0;

  const visitFile = (filePath: string, depth: number): void => {
    if (depth > MAX_INCLUDE_DEPTH || filesRead >= MAX_CONFIG_FILES) return;
    const st = statSafe(filePath);
    if (!st || !st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) return;
    let real = filePath;
    try { real = fs.realpathSync(filePath); } catch { /* fallback to path */ }
    if (visited.has(real)) return;
    visited.add(real);
    filesRead++;

    let text: string;
    try { text = fs.readFileSync(real, 'utf8'); } catch { return; }
    const entries = parseGitConfigText(text);
    const dir = path.dirname(real);

    for (const e of entries) {
      if ((e.section === 'include' || e.section === 'includeif') && e.key === 'path' && e.value) {
        let target = e.value;
        if (target.startsWith('~/') && opts.home) {
          target = path.join(opts.home, target.slice(2));
        } else if (!path.isAbsolute(target)) {
          target = path.resolve(dir, target);
        }
        visitFile(target, depth + 1);
        continue;
      }

      if (e.section === 'filter' && e.subsection && safeConfigKeySegment(e.subsection)) {
        filterNames.add(e.subsection);
      } else if (e.section === 'merge') {
        if (e.subsection && safeConfigKeySegment(e.subsection)) {
          mergeDriverNames.add(e.subsection);
        } else if (!e.subsection && e.key === 'default') {
          hasMergeDefault = true;
        }
      } else if (e.section === 'credential' && e.subsection && e.key === 'helper' && safeConfigKeySegment(e.subsection)) {
        credentialHelperUrls.add(e.subsection);
      } else if (e.section === 'http') {
        if (e.key === 'proxy') {
          if (e.subsection && safeConfigKeySegment(e.subsection)) httpProxyUrls.add(e.subsection);
          else if (!e.subsection) hasHttpProxy = true;
        } else if (e.key === 'extraheader') {
          if (e.subsection && safeConfigKeySegment(e.subsection)) httpExtraHeaderUrls.add(e.subsection);
          else if (!e.subsection) hasHttpExtraHeader = true;
        }
      } else if (e.section === 'remote' && e.subsection && safeConfigKeySegment(e.subsection)) {
        if (e.key === 'uploadpack') remoteUploadPackNames.add(e.subsection);
        else if (e.key === 'receivepack') remoteReceivePackNames.add(e.subsection);
      } else if (e.section === 'url' && e.subsection) {
        if (e.key === 'insteadof') {
          urlRewrites.push({ base: e.subsection, kind: 'insteadOf', prefix: e.value });
        } else if (e.key === 'pushinsteadof') {
          urlRewrites.push({ base: e.subsection, kind: 'pushInsteadOf', prefix: e.value });
        }
      }
    }
  };

  visitFile(path.join(dirs.commonDir, 'config'), 0);
  if (dirs.gitDir !== dirs.commonDir) {
    visitFile(path.join(dirs.gitDir, 'config'), 0);
  }
  visitFile(path.join(dirs.gitDir, 'config.worktree'), 0);

  return {
    filterNames: [...filterNames],
    mergeDriverNames: [...mergeDriverNames],
    hasMergeDefault,
    credentialHelperUrls: [...credentialHelperUrls],
    hasHttpProxy,
    httpProxyUrls: [...httpProxyUrls],
    hasHttpExtraHeader,
    httpExtraHeaderUrls: [...httpExtraHeaderUrls],
    remoteUploadPackNames: [...remoteUploadPackNames],
    remoteReceivePackNames: [...remoteReceivePackNames],
    urlRewrites,
  };
}

/**
 * Config override pairs that neutralize every repo-local arbitrary-named
 * command / proxy / header discovered in `cwd`'s git config (filters, merge
 * drivers, URL-scoped credential helpers, HTTP proxies/extraHeaders, remote
 * uploadpack/receivepack). Returns `[]` when `cwd` is absent or not a repo.
 */
export function repoConfigNeutralizationPairs(
  cwd?: string,
  opts: { home?: string; ceiling?: string } = {},
): Array<[string, string]> {
  const info = inspectRepoGitConfigSync(cwd, opts);
  if (!info) return [];
  const pairs: Array<[string, string]> = [];
  for (const name of info.filterNames) {
    pairs.push(
      [`filter.${name}.clean`, ''],
      [`filter.${name}.smudge`, ''],
      [`filter.${name}.process`, ''],
      [`filter.${name}.required`, 'false'],
    );
  }
  for (const name of info.mergeDriverNames) {
    // `false` (exit 1) cleanly declines the custom driver and triggers a normal
    // merge conflict without executing attacker code or failing with ENOENT.
    pairs.push([`merge.${name}.driver`, 'false']);
  }
  if (info.hasMergeDefault) {
    pairs.push(['merge.default', 'text']);
  }
  for (const url of info.credentialHelperUrls) {
    pairs.push([`credential.${url}.helper`, '']);
  }
  if (info.hasHttpProxy) {
    pairs.push(['http.proxy', '']);
  }
  for (const url of info.httpProxyUrls) {
    pairs.push([`http.${url}.proxy`, '']);
  }
  if (info.hasHttpExtraHeader) {
    pairs.push(['http.extraHeader', '']);
  }
  for (const url of info.httpExtraHeaderUrls) {
    pairs.push([`http.${url}.extraHeader`, '']);
  }
  for (const remote of info.remoteUploadPackNames) {
    pairs.push([`remote.${remote}.uploadpack`, 'git-upload-pack']);
  }
  for (const remote of info.remoteReceivePackNames) {
    pairs.push([`remote.${remote}.receivepack`, 'git-receive-pack']);
  }
  return pairs;
}

// ── Remote URL auth + url.*.insteadOf / pushInsteadOf hardening ─────────────

export class HarnessGitUrlRewriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HarnessGitUrlRewriteError';
  }
}

export interface StrippedRemoteUrl {
  cleanUrl: string;
  origin: string | null;
  embeddedUser: string | null;
  embeddedPassword: string | null;
}

/**
 * Strip embedded HTTP(S) userinfo from a remote URL and return its clean URL +
 * origin (`https://host/`). Non-HTTP(S) URLs (file://, local paths, remote
 * names) pass through unchanged.
 */
export function stripUrlCredentials(rawUrl: string): StrippedRemoteUrl {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return { cleanUrl: rawUrl, origin: null, embeddedUser: null, embeddedPassword: null };
    }
    const embeddedUser = u.username ? decodeURIComponent(u.username) : null;
    const embeddedPassword = u.password ? decodeURIComponent(u.password) : null;
    u.username = '';
    u.password = '';
    return {
      cleanUrl: u.toString(),
      origin: `${u.protocol}//${u.host}/`,
      embeddedUser,
      embeddedPassword,
    };
  } catch {
    return { cleanUrl: rawUrl, origin: null, embeddedUser: null, embeddedPassword: null };
  }
}

export interface ConflictingUrlRewrite extends RepoUrlRewriteRule {
  /**
   * True when `prefix.length >= targetUrl.length`: git's longest-prefix match
   * ties in favor of earlier `.git/config` entries over `GIT_CONFIG_COUNT`, so
   * no config override can beat it and the harness must refuse before spawning.
   */
  unbeatable: boolean;
}

/**
 * Find any repo-local `url.<base>.insteadOf` / `pushInsteadOf` rules that
 * would rewrite `targetUrl` to a different URL.
 */
export function findConflictingRepoUrlRewrites(
  cwd: string | undefined,
  targetUrl: string,
  opts: { home?: string; ceiling?: string } = {},
): ConflictingUrlRewrite[] {
  if (!cwd || !targetUrl) return [];
  const info = inspectRepoGitConfigSync(cwd, opts);
  if (!info || !info.urlRewrites.length) return [];
  const out: ConflictingUrlRewrite[] = [];
  for (const r of info.urlRewrites) {
    if (!r.prefix || !targetUrl.startsWith(r.prefix)) continue;
    const rewritten = r.base + targetUrl.slice(r.prefix.length);
    if (rewritten === targetUrl) continue;
    out.push({ ...r, unbeatable: r.prefix.length >= targetUrl.length });
  }
  return out;
}

/**
 * Refuse before spawning git if the repository's local config defines an
 * exact-length `url.<base>.insteadOf` / `pushInsteadOf` rule that would
 * hijack `targetUrl` even past our longest-prefix identity override.
 */
export function assertNoUnbeatableRepoUrlRewrite(
  cwd: string | undefined,
  targetUrl: string,
  opts: { home?: string; ceiling?: string } = {},
): void {
  const { cleanUrl } = stripUrlCredentials(targetUrl);
  const hits = findConflictingRepoUrlRewrites(cwd, cleanUrl, opts).filter((h) => h.unbeatable);
  if (!hits.length) return;
  const h = hits[0];
  const safeBase = stripUrlCredentials(h.base).cleanUrl;
  throw new HarnessGitUrlRewriteError(
    `Refusing harness git remote operation: repository config defines url.${safeBase}.${h.kind} rewriting ${cleanUrl}`,
  );
}

/**
 * Build host-scoped `http.<origin>.extraHeader` + exact-URL auth header and
 * longest-match `url.<cleanUrl>.(push)insteadOf` identity overrides for a
 * remote operation. The token is NEVER placed in the returned `cleanUrl`.
 */
export function harnessGitRemoteAuthPairs(
  targetUrl: string,
  token?: string | null,
  opts: { username?: string } = {},
): { cleanUrl: string; pairs: Array<[string, string]> } {
  const { cleanUrl, origin, embeddedUser, embeddedPassword } = stripUrlCredentials(targetUrl);
  const pairs: Array<[string, string]> = [];

  // Longest-match identity overrides defeat every shorter-prefix repo-local
  // `url.<evil>.insteadOf` / `pushInsteadOf` (e.g. `insteadOf = https://github.com/`).
  const isUrlLike = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleanUrl);
  if (isUrlLike && safeConfigKeySegment(cleanUrl)) {
    pairs.push(
      [`url.${cleanUrl}.insteadOf`, cleanUrl],
      [`url.${cleanUrl}.pushInsteadOf`, cleanUrl],
    );
  }

  let effectiveUser = opts.username ?? 'x-access-token';
  let effectiveToken = token ?? null;
  if (!effectiveToken && (embeddedPassword || embeddedUser)) {
    if (embeddedPassword) {
      effectiveUser = embeddedUser || effectiveUser;
      effectiveToken = embeddedPassword;
    } else if (embeddedUser) {
      effectiveToken = embeddedUser;
    }
  }

  if (origin && effectiveToken) {
    const b64 = Buffer.from(`${effectiveUser}:${effectiveToken}`).toString('base64');
    const header = `Authorization: Basic ${b64}`;
    // ONE scope, exactly one header line on the wire (ticket 6ff83c35,
    // 2026-11-24). git sends a header line per DISTINCT matching
    // `http.<url>.extraHeader` key-string, so an origin-scoped AND an
    // exact-URL-scoped entry for the same request made git send TWO
    // Authorization lines and GitHub answer `400 Duplicate header:
    // "Authorization"` — every harness remote op (git_push /
    // open_pull_request / session-history sync / mirror fetch) failed until
    // this landed. Host containment comes from the origin scope alone (the
    // header only goes to that host, never across a cross-host redirect);
    // the exact-URL scope added no containment, only the duplicate. A
    // repo-local URL-scoped extraHeader is neutralized with an empty same-key
    // pair by repoConfigNeutralizationPairs and then RE-ASSERTED with this
    // header on the same key-string by harnessGitConfigEnv — without the
    // re-assert the planted value leaks to the wire AND suppresses this
    // header (measured 2026-11-24).
    pairs.push(
      ['http.extraHeader', ''],
      [`http.${origin}.extraHeader`, header],
    );
  }

  return { cleanUrl, pairs };
}

/**
 * Prepare a hardened remote git invocation (push / fetch / clone / ls-remote):
 *  - strips any embedded credentials from the URL;
 *  - throws `HarnessGitUrlRewriteError` if repo config has an exact-length
 *    conflicting `url.*.insteadOf` / `pushInsteadOf`;
 *  - attaches host-scoped `http.<origin>.extraHeader` + longest-match identity
 *    `insteadOf` overrides + all repo-local filter/merge/proxy neutralizations.
 */
export function harnessGitRemoteInvocation(
  targetUrl: string,
  token: string | null | undefined,
  envOpts: HarnessGitEnvOptions = {},
): { url: string; env: NodeJS.ProcessEnv } {
  const { cleanUrl, pairs } = harnessGitRemoteAuthPairs(targetUrl, token);
  assertNoUnbeatableRepoUrlRewrite(envOpts.cwd, cleanUrl, {
    home: envOpts.home,
    ceiling: envOpts.ceiling,
  });
  const env = harnessGitEnv({
    ...envOpts,
    postNeutralizeConfig: [...(envOpts.postNeutralizeConfig ?? []), ...pairs],
  });
  return { url: cleanUrl, env };
}

const EXTRA_HEADER_KEY_RE = /^http\.(.+)\.extraHeader$/i;

/**
 * Ticket 6ff83c35 (2026-11-24) — the dedupe leg for Authorization headers on
 * harness git remote ops. git emits ONE header line per DISTINCT matching
 * `http.<url>.extraHeader` key-string, and an empty value for a key-string
 * neutralizes that scope (an origin-scoped AND exact-URL-scoped pair for the
 * same request sent TWO Authorization lines → GitHub `400 Duplicate header:
 * "Authorization"`; a neutralized URL-scoped pair without a re-assert leaked
 * the planted value to the wire AND suppressed our origin-scoped header —
 * both measured against a raw-socket capture). For every EMPTY
 * `http.<url>.extraHeader` pair in the composition (repo-local
 * neutralization) whose <url> sits under the SAME origin as an
 * Authorization-bearing pair, re-assert our header on that SAME key-string
 * AFTER the empty pair: the planted scope is overridden with our value, our
 * header survives, and exactly one line goes on the wire. Pairs under a
 * different origin are left alone (inert for our request either way — the
 * re-asserted key-string only ever applies to URLs under that origin).
 */
export function reassertAuthExtraHeaderPairs(
  composed: ReadonlyArray<readonly [string, string]>,
): Array<[string, string]> {
  const authPairs = composed.filter(
    ([k, v]) => EXTRA_HEADER_KEY_RE.test(k) && v.toLowerCase().startsWith('authorization:'),
  );
  if (!authPairs.length) return [];
  const out: Array<[string, string]> = [];
  for (const [key, value] of composed) {
    if (value !== '' || !EXTRA_HEADER_KEY_RE.test(key)) continue;
    const url = EXTRA_HEADER_KEY_RE.exec(key)![1];
    const match = authPairs.find(([authKey]) =>
      url.startsWith(EXTRA_HEADER_KEY_RE.exec(authKey)![1]),
    );
    if (match) out.push([key, match[1]]);
  }
  return out;
}

/**
 * `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` for `pairs`,
 * followed by repo-local neutralizations for `cwd`, optional post-neutralize
 * trusted harness pairs (e.g. host-scoped auth headers), and finally
 * `HARNESS_GIT_SAFE_CONFIG` LAST so safe keys can never be switched back on.
 */
export function harnessGitConfigEnv(
  pairs: ReadonlyArray<readonly [string, string]> = [],
  cwd?: string,
  opts: {
    postNeutralizeConfig?: ReadonlyArray<readonly [string, string]>;
    home?: string;
    ceiling?: string;
  } = {},
): Record<string, string> {
  const repoPairs = cwd ? repoConfigNeutralizationPairs(cwd, { home: opts.home, ceiling: opts.ceiling }) : [];
  const composed = [
    ...pairs,
    ...repoPairs,
    ...(opts.postNeutralizeConfig ?? []),
  ];
  // Ticket 6ff83c35: re-assert our Authorization over URL-scoped extraHeader
  // scopes the repo neutralization emptied (see reassertAuthExtraHeaderPairs).
  // Appended AFTER every empty pair (order is the whole mechanism) and BEFORE
  // the safe config.
  const all = [
    ...composed,
    ...reassertAuthExtraHeaderPairs(composed),
    ...HARNESS_GIT_SAFE_CONFIG,
  ];
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(all.length) };
  all.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

/** Read any `GIT_CONFIG_COUNT`-style pairs out of an env object (so a caller's extra config is appended, never dropped). */
export function gitConfigPairsFromEnv(env: Record<string, string | undefined>): Array<[string, string]> {
  const n = Number(env.GIT_CONFIG_COUNT);
  if (!Number.isInteger(n) || n <= 0) return [];
  const out: Array<[string, string]> = [];
  for (let i = 0; i < n; i++) {
    const k = env[`GIT_CONFIG_KEY_${i}`];
    if (typeof k === 'string' && k) out.push([k, String(env[`GIT_CONFIG_VALUE_${i}`] ?? '')]);
  }
  return out;
}

/** Strip the `GIT_CONFIG_COUNT` / `_KEY_n` / `_VALUE_n` entries from an env object. */
export function withoutGitConfigEntries<T extends Record<string, any>>(env: T): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) continue;
    out[k] = v;
  }
  return out as T;
}

export interface HarnessGitEnvOptions {
  /** HOME for the child. Omitted = no HOME (git then reads no global config). */
  home?: string;
  /** GIT_CONFIG_GLOBAL=/dev/null — use whenever HOME is (or may be) session-writable. */
  noGlobalConfig?: boolean;
  /** safe.directory=* — the shared-volume posture (dirs may be owned by a container user). */
  safeDirectory?: boolean;
  /** GIT_CEILING_DIRECTORIES. */
  ceiling?: string;
  /** Target repo / worktree directory — inspected to neutralize planted filter/merge/proxy/helper config. */
  cwd?: string;
  /** Extra config pairs, applied BEFORE repo neutralization and the safe config. */
  config?: ReadonlyArray<readonly [string, string]>;
  /** Trusted harness config pairs applied AFTER repo neutralization (e.g. host-scoped auth headers) and BEFORE the safe config. */
  postNeutralizeConfig?: ReadonlyArray<readonly [string, string]>;
  /** Extra env entries (never secrets — this env is what a git child sees). */
  extra?: Record<string, string>;
}

/**
 * A minimal env for a harness git child: PATH, no prompts, no system config,
 * repo-local driver neutralization (when `cwd` is provided), and the safe config.
 * Never inherits process.env wholesale (the worker's env holds the database URL
 * and provider keys).
 */
export function harnessGitEnv(opts: HarnessGitEnvOptions = {}): NodeJS.ProcessEnv {
  const pairs: Array<readonly [string, string]> = [];
  if (opts.safeDirectory) pairs.push(['safe.directory', '*']);
  if (opts.config) pairs.push(...opts.config);
  const extra = opts.extra ?? {};
  pairs.push(...gitConfigPairsFromEnv(extra));
  // Containment / durability knobs forwarded only when the host sets them (not
  // secrets): a fixture root's GIT_CEILING_DIRECTORIES (jest.global-setup.js)
  // and TMPDIR.
  const ceiling = opts.ceiling || process.env.GIT_CEILING_DIRECTORIES || '';
  const tmpdir = process.env.TMPDIR || '';
  return {
    PATH: process.env.PATH,
    ...(opts.home !== undefined ? { HOME: opts.home } : {}),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/true',
    GIT_CONFIG_NOSYSTEM: '1',
    ...(opts.noGlobalConfig ? { GIT_CONFIG_GLOBAL: '/dev/null' } : {}),
    ...(ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {}),
    ...(tmpdir ? { TMPDIR: tmpdir } : {}),
    ...withoutGitConfigEntries(extra),
    ...harnessGitConfigEnv(pairs, opts.cwd, {
      postNeutralizeConfig: opts.postNeutralizeConfig,
      home: opts.home,
      ceiling: ceiling || undefined,
    }),
  };
}

/** Subcommands whose output runs `diff.external` / textconv drivers unless told not to. */
const DIFF_FAMILY = new Set(['diff', 'log', 'show', 'whatchanged']);
/** Remote-transport subcommands where URL args must never carry embedded credentials or be hijacked by `insteadOf`. */
const REMOTE_SUBCOMMANDS = new Set(['push', 'fetch', 'ls-remote', 'clone', 'pull']);
/** Global options that take a separate value argument (`git -C <dir> diff`). */
const GLOBAL_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

function findSubcommandIndex(args: readonly string[]): number {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (GLOBAL_OPTS_WITH_VALUE.has(a)) { i += 2; continue; }
    if (a.startsWith('-')) { i += 1; continue; }
    break;
  }
  return i;
}

/** Resolve the effective repo directory from leading `-C <dir>` flags (if any) or fallback `cwd`. */
export function cwdFromGitArgs(args: readonly string[], fallbackCwd?: string): string | undefined {
  let cur = fallbackCwd;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '-C' && i + 1 < args.length) {
      cur = cur ? path.resolve(cur, args[i + 1]) : path.resolve(args[i + 1]);
      i += 2;
      continue;
    }
    if (GLOBAL_OPTS_WITH_VALUE.has(a)) { i += 2; continue; }
    if (a.startsWith('-')) { i += 1; continue; }
    break;
  }
  return cur;
}

/**
 * For remote-transport subcommands (`push`, `fetch`, `ls-remote`, `clone`,
 * `pull`), hoist any URL-embedded HTTP(S) credentials out of `args` into
 * host-scoped `http.<origin>.extraHeader` config pairs, attach longest-match
 * `url.<cleanUrl>.(push)insteadOf` identity overrides, and refuse if repo
 * config defines an exact-length conflicting `insteadOf` / `pushInsteadOf`.
 * Non-remote subcommands pass through untouched.
 */
export function hoistRemoteArgsCredentials(
  args: readonly string[],
  cwd?: string,
  opts: { home?: string; ceiling?: string } = {},
): { args: string[]; postNeutralizeConfig: Array<[string, string]> } {
  const idx = findSubcommandIndex(args);
  if (idx >= args.length || !REMOTE_SUBCOMMANDS.has(args[idx])) {
    return { args: [...args], postNeutralizeConfig: [] };
  }
  const outArgs = [...args];
  const postNeutralizeConfig: Array<[string, string]> = [];
  for (let i = idx + 1; i < outArgs.length; i++) {
    const a = outArgs[i];
    if (a === '--') break;
    if (a.startsWith('-')) continue;
    if (/^(?:https?|file):\/\//i.test(a)) {
      const { cleanUrl, pairs } = harnessGitRemoteAuthPairs(a);
      assertNoUnbeatableRepoUrlRewrite(cwd, cleanUrl, opts);
      outArgs[i] = cleanUrl;
      postNeutralizeConfig.push(...pairs);
    }
  }
  return { args: outArgs, postNeutralizeConfig };
}

/**
 * Insert `--no-ext-diff --no-textconv` right after a diff-family subcommand
 * (`diff`, `log`, `show`, `whatchanged`), skipping leading global options.
 * Any other argv is returned unchanged. Both flags are no-ops when nothing is
 * configured, so a normal repository's output is byte-identical.
 */
export function withNoExternalDiff(args: readonly string[]): string[] {
  const i = findSubcommandIndex(args);
  if (i >= args.length || !DIFF_FAMILY.has(args[i])) return [...args];
  const rest = args.slice(i + 1);
  const add = ['--no-ext-diff', '--no-textconv'].filter((f) => !rest.includes(f));
  return [...args.slice(0, i + 1), ...add, ...rest];
}
