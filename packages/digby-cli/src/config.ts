/**
 * CLI config: ~/.config/digby/config.json ($XDG_CONFIG_HOME respected;
 * %APPDATA%\digby on Windows). The file holds an agent token, so it is written
 * owner-only (0600, directory 0700) atomically — a temp file in the same
 * directory, chmod, then rename — and its permissions are re-asserted on every
 * save. DIGBY_URL / DIGBY_TOKEN override the file (CI, containers).
 *
 * Named profiles (`--profile <name>` or `DIGBY_PROFILE`) live under
 * `config.profiles[name]` with isolated `url`, `token`, and `local` defaults.
 * Top-level `url`/`token`/`local` remain the default profile for full backward
 * compatibility with single-instance configs.
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

export interface LocalDefaults {
  allow?: string[];
  deny?: string[];
  opTimeoutSec?: number;
  trustProjectHooks?: boolean;
  trustedProjectHookRoots?: string[];
}

export interface CliProfile {
  url?: string;
  token?: string;
  local?: LocalDefaults;
}

export interface CliConfig extends CliProfile {
  /** Optional active named profile used when `--profile` / `DIGBY_PROFILE` is omitted. */
  activeProfile?: string;
  /** Named profiles (`digby login --profile work`, `digby code --profile work`). */
  profiles?: Record<string, CliProfile>;
}

export interface ConfigEnv {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
}

export const DEFAULT_PROFILE_NAME = 'default';
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateProfileName(name: string): string {
  const trimmed = String(name ?? '').trim();
  if (!trimmed || !PROFILE_NAME_RE.test(trimmed)) {
    throw new Error(`invalid profile name "${trimmed}" (use 1-64 letters, digits, ".", "_" or "-")`);
  }
  return trimmed;
}

const defaultEnv = (): ConfigEnv => ({ env: process.env, platform: process.platform, home: os.homedir() });

export function configDir(e: ConfigEnv = defaultEnv()): string {
  if (e.env.DIGBY_CONFIG_DIR) return path.resolve(e.env.DIGBY_CONFIG_DIR);
  if (e.platform === 'win32') return path.join(e.env.APPDATA || path.join(e.home, 'AppData', 'Roaming'), 'digby');
  const xdg = e.env.XDG_CONFIG_HOME && path.isAbsolute(e.env.XDG_CONFIG_HOME) ? e.env.XDG_CONFIG_HOME : path.join(e.home, '.config');
  return path.join(xdg, 'digby');
}

export function configPath(e: ConfigEnv = defaultEnv()): string {
  return path.join(configDir(e), 'config.json');
}

function parseLocalDefaults(raw: unknown): LocalDefaults | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const local = raw as Record<string, unknown>;
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
  const out: LocalDefaults = {
    ...(strs(local.allow) ? { allow: strs(local.allow) } : {}),
    ...(strs(local.deny) ? { deny: strs(local.deny) } : {}),
    ...(typeof local.opTimeoutSec === 'number' ? { opTimeoutSec: local.opTimeoutSec } : {}),
    ...(typeof local.trustProjectHooks === 'boolean' ? { trustProjectHooks: local.trustProjectHooks } : {}),
    ...(strs(local.trustedProjectHookRoots) ? { trustedProjectHookRoots: strs(local.trustedProjectHookRoots) } : {}),
  };
  return Object.keys(out).length ? out : {};
}

function parseProfile(raw: unknown): CliProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const local = parseLocalDefaults(c.local);
  return {
    ...(typeof c.url === 'string' ? { url: c.url } : {}),
    ...(typeof c.token === 'string' ? { token: c.token } : {}),
    ...(local ? { local } : {}),
  };
}

export async function loadConfig(file: string = configPath()): Promise<CliConfig> {
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return {};
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON — fix it or delete it and run digby login`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const c = parsed as Record<string, unknown>;
  const base = parseProfile(c) ?? {};
  let profiles: Record<string, CliProfile> | undefined;
  if (c.profiles && typeof c.profiles === 'object' && !Array.isArray(c.profiles)) {
    const out: Record<string, CliProfile> = {};
    for (const [k, v] of Object.entries(c.profiles as Record<string, unknown>)) {
      if (!PROFILE_NAME_RE.test(k) || k === DEFAULT_PROFILE_NAME) continue;
      const p = parseProfile(v);
      if (p) out[k] = p;
    }
    if (Object.keys(out).length) profiles = out;
  }
  const activeProfile =
    typeof c.activeProfile === 'string' && PROFILE_NAME_RE.test(c.activeProfile)
      ? c.activeProfile
      : undefined;
  return {
    ...base,
    ...(activeProfile ? { activeProfile } : {}),
    ...(profiles ? { profiles } : {}),
  };
}

/** Write the config owner-only and atomically. Returns the path written. */
export async function saveConfig(config: CliConfig, file: string = configPath()): Promise<string> {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by the umask and ignored for an existing dir.
  if (process.platform !== 'win32') await fsp.chmod(dir, 0o700).catch(() => undefined);
  const tmp = path.join(dir, `.config.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const body = JSON.stringify(config, null, 2) + '\n';
  const fh = await fsp.open(tmp, 'wx', 0o600);
  try {
    await fh.writeFile(body, 'utf8');
    await fh.sync().catch(() => undefined);
  } finally {
    await fh.close();
  }
  if (process.platform !== 'win32') await fsp.chmod(tmp, 0o600);
  await fsp.rename(tmp, file);
  if (process.platform !== 'win32') await fsp.chmod(file, 0o600);
  return file;
}

/** The file's permission bits, or null (absent / Windows). */
export async function configMode(file: string = configPath()): Promise<number | null> {
  if (process.platform === 'win32') return null;
  try {
    return (await fsp.stat(file)).mode & 0o777;
  } catch {
    return null;
  }
}

/** True when group/other can read or write the file. */
export function modeTooOpen(mode: number | null): boolean {
  return mode !== null && (mode & 0o077) !== 0;
}

export interface ResolvedProfile extends CliProfile {
  profile: string;
}

/**
 * Resolve the effective profile view (`default` or a named entry in `config.profiles`).
 * Named profiles stay isolated for `url` / `token` (never leaking the default token into
 * another instance), while inheriting `local` defaults only if the profile omits `local`.
 */
export function resolveProfileConfig(
  config: CliConfig,
  profileName?: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedProfile {
  const requested = (profileName ?? env.DIGBY_PROFILE ?? '').trim();
  const effective = requested || config.activeProfile || DEFAULT_PROFILE_NAME;
  if (effective === DEFAULT_PROFILE_NAME) {
    return {
      profile: DEFAULT_PROFILE_NAME,
      ...(config.url ? { url: config.url } : {}),
      ...(config.token ? { token: config.token } : {}),
      ...(config.local ? { local: config.local } : {}),
    };
  }
  const entry = config.profiles?.[effective];
  if (!entry) {
    // Explicit named profile not found → isolated empty credentials (do NOT fall back to default token).
    if (requested) {
      return {
        profile: effective,
        ...(config.local ? { local: config.local } : {}),
      };
    }
    // Stale activeProfile pointer → fall back to default profile cleanly.
    return {
      profile: DEFAULT_PROFILE_NAME,
      ...(config.url ? { url: config.url } : {}),
      ...(config.token ? { token: config.token } : {}),
      ...(config.local ? { local: config.local } : {}),
    };
  }
  return {
    profile: effective,
    ...(entry.url ? { url: entry.url } : {}),
    ...(entry.token ? { token: entry.token } : {}),
    ...(entry.local ? { local: entry.local } : config.local ? { local: config.local } : {}),
  };
}

/** Return an updated config with `patch` applied to `profileName` (or top-level default). Pure. */
export function withProfileUpdate(
  config: CliConfig,
  profileName: string | undefined,
  patch: Partial<CliProfile>,
  opts: { setActive?: boolean } = {},
): CliConfig {
  const target = profileName?.trim();
  if (!target || target === DEFAULT_PROFILE_NAME) {
    const next: CliConfig = { ...config, ...patch };
    if (opts.setActive) delete next.activeProfile;
    return next;
  }
  const name = validateProfileName(target);
  const existing = config.profiles?.[name] ?? {};
  const merged: CliProfile = { ...existing, ...patch };
  return {
    ...config,
    ...(opts.setActive ? { activeProfile: name } : {}),
    profiles: { ...(config.profiles ?? {}), [name]: merged },
  };
}

/** Remove the saved token from `profileName` (or default). Pure. */
export function removeProfileToken(config: CliConfig, profileName?: string): { next: CliConfig; removed: boolean; profile: string } {
  const target = (profileName ?? '').trim() || config.activeProfile || DEFAULT_PROFILE_NAME;
  if (target === DEFAULT_PROFILE_NAME) {
    if (!config.token) return { next: config, removed: false, profile: DEFAULT_PROFILE_NAME };
    const { token: _drop, ...rest } = config;
    void _drop;
    return { next: rest, removed: true, profile: DEFAULT_PROFILE_NAME };
  }
  const entry = config.profiles?.[target];
  if (!entry?.token) return { next: config, removed: false, profile: target };
  const { token: _drop, ...restEntry } = entry;
  void _drop;
  const profiles = { ...(config.profiles ?? {}), [target]: restEntry };
  return { next: { ...config, profiles }, removed: true, profile: target };
}

/** List all configured profiles (default + named) for status/doctor output. Pure. */
export function listProfiles(config: CliConfig): Array<{ name: string; active: boolean; url?: string; hasToken: boolean }> {
  const active = config.activeProfile && config.profiles?.[config.activeProfile] ? config.activeProfile : DEFAULT_PROFILE_NAME;
  const rows: Array<{ name: string; active: boolean; url?: string; hasToken: boolean }> = [];
  if (config.url || config.token || !config.profiles || !Object.keys(config.profiles).length) {
    rows.push({
      name: DEFAULT_PROFILE_NAME,
      active: active === DEFAULT_PROFILE_NAME,
      ...(config.url ? { url: config.url } : {}),
      hasToken: Boolean(config.token),
    });
  }
  for (const [name, p] of Object.entries(config.profiles ?? {})) {
    rows.push({
      name,
      active: active === name,
      ...(p.url ? { url: p.url } : {}),
      hasToken: Boolean(p.token),
    });
  }
  return rows;
}

export interface Credentials {
  url: string | null;
  token: string | null;
  urlSource: 'env' | 'config' | 'none';
  tokenSource: 'env' | 'config' | 'none';
  profile?: string;
}

export function resolveCredentials(
  config: CliConfig,
  env: NodeJS.ProcessEnv = process.env,
  profileName?: string,
): Credentials {
  const envUrl = env.DIGBY_URL?.trim();
  const envToken = env.DIGBY_TOKEN?.trim();
  const hasNamedSelection = Boolean(profileName?.trim() || env.DIGBY_PROFILE?.trim() || config.activeProfile);
  const view = hasNamedSelection ? resolveProfileConfig(config, profileName, env) : { profile: DEFAULT_PROFILE_NAME, url: config.url, token: config.token };
  return {
    url: envUrl || view.url || null,
    token: envToken || view.token || null,
    urlSource: envUrl ? 'env' : view.url ? 'config' : 'none',
    tokenSource: envToken ? 'env' : view.token ? 'config' : 'none',
    ...(hasNamedSelection ? { profile: view.profile } : {}),
  };
}

/** Normalize an instance URL: https by default, no trailing slash, no API path. */
export function normalizeUrl(input: string): string {
  let s = input.trim();
  if (!s) throw new Error('the instance URL is empty');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`"${input}" is not a valid URL`);
  }
  const pathname = u.pathname.replace(/\/+$/, '').replace(/\/api(\/digby(\/platform(\/code)?)?)?$/, '');
  return `${u.protocol}//${u.host}${pathname}`;
}

/** dgt_abcd…wxyz — never print a whole token. */
export function maskToken(token: string | null | undefined): string {
  if (!token) return '(none)';
  if (token.length <= 12) return `${token.slice(0, 4)}…`;
  return `${token.slice(0, 8)}…${token.slice(-4)}`;
}
