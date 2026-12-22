/** Shared plumbing for the commands: process I/O, credentials → API client, small prompts. */

import * as os from 'node:os';
import * as readline from 'node:readline';
import { execFile } from 'node:child_process';
import { DigbyApi } from '../api';
import { configPath, loadConfig, resolveCredentials, resolveProfileConfig, type CliConfig } from '../config';

export interface Io {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Test seam: the fetch the API client uses. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Test seam: the config file path. */
  configFile?: string;
  /** Test seam: open a URL in the user's browser (`digby login --browser`). */
  openUrl?: (url: string) => Promise<boolean>;
}

export const EXIT = { ok: 0, failed: 1, usage: 2, auth: 3, interrupted: 130 } as const;

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export function resolveConfigPath(io: Io): string {
  return io.configFile ?? configPath({ env: io.env, platform: process.platform, home: os.homedir() });
}

export async function connect(
  io: Io,
  opts: { profile?: string } = {},
): Promise<{ api: DigbyApi; config: CliConfig; file: string; url: string; token: string; profile: string }> {
  const file = resolveConfigPath(io);
  const rawConfig = await loadConfig(file);
  const creds = resolveCredentials(rawConfig, io.env, opts.profile);
  const profileView = resolveProfileConfig(rawConfig, opts.profile, io.env);
  if (!creds.url || !creds.token) {
    const profHint = opts.profile ? ` --profile ${opts.profile}` : '';
    throw new AuthError(`not logged in — run "digby login${profHint}" (or set DIGBY_URL and DIGBY_TOKEN). Config: ${file}`);
  }
  const effectiveConfig: CliConfig = {
    ...rawConfig,
    url: creds.url,
    token: creds.token,
    ...(profileView.local ? { local: profileView.local } : {}),
  };
  return {
    api: new DigbyApi(creds.url, creds.token, io.fetch),
    config: effectiveConfig,
    file,
    url: creds.url,
    token: creds.token,
    profile: profileView.profile,
  };
}

/** Open an http(s) URL in the user's default browser (best-effort; never throws). */
export function openExternalUrl(url: string, io?: Io): Promise<boolean> {
  if (io?.openUrl) return io.openUrl(url).catch(() => false);
  if (!/^https?:\/\//i.test(url)) return Promise.resolve(false);
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd, args, { timeout: 5_000 }, (err) => resolve(!err));
      child.unref?.();
    } catch {
      resolve(false);
    }
  });
}

export function ask(io: Io, question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: io.stdin, output: io.stdout, terminal: !!io.stdin.isTTY });
    rl.question(question, (a) => { rl.close(); resolve(a); });
    rl.once('close', () => resolve(''));
  });
}

/** A prompt whose typed characters are not echoed (tokens). */
export function askHidden(io: Io, question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: io.stdin, output: io.stdout, terminal: true });
    let muted = false;
    (rl as any)._writeToOutput = (s: string) => { if (!muted) io.stdout.write(s); };
    rl.question(question, (a) => { muted = false; rl.close(); io.stdout.write('\n'); resolve(a.trim()); });
    muted = true;
    rl.once('close', () => resolve(''));
  });
}

export async function readAllStdin(io: Io): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of io.stdin as AsyncIterable<Buffer | string>) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

export function relTime(iso: string | undefined | null, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
