/**
 * CLI config: ~/.config/digby/config.json ($XDG_CONFIG_HOME respected;
 * %APPDATA%\digby on Windows). The file holds an agent token, so it is written
 * owner-only (0600, directory 0700) atomically — a temp file in the same
 * directory, chmod, then rename — and its permissions are re-asserted on every
 * save. DIGBY_URL / DIGBY_TOKEN override the file (CI, containers).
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
}

export interface CliConfig {
  url?: string;
  token?: string;
  local?: LocalDefaults;
}

export interface ConfigEnv {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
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
  const local = c.local && typeof c.local === 'object' ? c.local as Record<string, unknown> : undefined;
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
  return {
    ...(typeof c.url === 'string' ? { url: c.url } : {}),
    ...(typeof c.token === 'string' ? { token: c.token } : {}),
    ...(local ? {
      local: {
        ...(strs(local.allow) ? { allow: strs(local.allow) } : {}),
        ...(strs(local.deny) ? { deny: strs(local.deny) } : {}),
        ...(typeof local.opTimeoutSec === 'number' ? { opTimeoutSec: local.opTimeoutSec } : {}),
        ...(typeof local.trustProjectHooks === 'boolean' ? { trustProjectHooks: local.trustProjectHooks } : {}),
      },
    } : {}),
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

export interface Credentials {
  url: string | null;
  token: string | null;
  urlSource: 'env' | 'config' | 'none';
  tokenSource: 'env' | 'config' | 'none';
}

export function resolveCredentials(config: CliConfig, env: NodeJS.ProcessEnv = process.env): Credentials {
  const envUrl = env.DIGBY_URL?.trim();
  const envToken = env.DIGBY_TOKEN?.trim();
  return {
    url: envUrl || config.url || null,
    token: envToken || config.token || null,
    urlSource: envUrl ? 'env' : config.url ? 'config' : 'none',
    tokenSource: envToken ? 'env' : config.token ? 'config' : 'none',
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
