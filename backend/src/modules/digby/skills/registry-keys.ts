/**
 * ENG-20 — the registry's KEYS: the signing key (env or a mounted secret) and
 * the trusted public keys. Never the database.
 *
 *   DIGBY_SKILL_REGISTRY_SIGNING_KEY       the PKCS#8 PEM ed25519 PRIVATE key
 *                                          ("\n"-escaped accepted), or
 *   DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE  a path to it (a mounted secret).
 *   DIGBY_SKILL_REGISTRY_TRUSTED_KEYS      public keys of other publishers,
 *                                          comma- or newline-separated, each
 *                                          `[label=]<key>` (64 hex, base64 of
 *                                          the raw key, or one-line SPKI base64), or
 *   DIGBY_SKILL_REGISTRY_TRUSTED_KEYS_FILE a file of them (PEM blocks with an
 *                                          optional "# label" line above each,
 *                                          and/or the one-line forms).
 *
 * ALL OPTIONAL (no new required env). No signing key ⇒ publishing is disabled
 * with a clear admin message; the instance's own public key (derived from the
 * signing key) is trusted automatically, so its own versions verify. No
 * trusted key at all ⇒ nothing verifies: imports are refused and installed
 * registry skills do not load.
 *
 * WHY NOT THE DATABASE. A trust list an attacker with database write access
 * could extend would let them re-sign a tampered row. Keeping the keys in the
 * deployment's configuration means a row edited in the database is refused at
 * load ("tampered"), whatever else changed with it.
 *
 * The resolved keys are cached per process and recomputed when the four env
 * values change (tests and a config reload); a key FILE is re-read at most
 * every 60 s. Nothing here logs a key.
 */

import { readFileSync, statSync } from 'fs';
import type { KeyObject } from 'crypto';
import { createPublicKey } from 'crypto';
import { keyIdFor, parseEd25519PrivateKey, parseEd25519PublicKey, publicKeyBase64 } from './registry-signing';

export const SIGNING_KEY_ENV = 'DIGBY_SKILL_REGISTRY_SIGNING_KEY';
export const SIGNING_KEY_FILE_ENV = 'DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE';
export const TRUSTED_KEYS_ENV = 'DIGBY_SKILL_REGISTRY_TRUSTED_KEYS';
export const TRUSTED_KEYS_FILE_ENV = 'DIGBY_SKILL_REGISTRY_TRUSTED_KEYS_FILE';

/** A key file larger than this is refused (a key list is small). */
const MAX_KEY_FILE_BYTES = 256 * 1024;
const FILE_TTL_MS = 60_000;
const MAX_TRUSTED_KEYS = 64;

export type TrustedKeySource = 'signing' | 'env' | 'file';

export interface TrustedKeyInfo {
  keyId: string;
  label: string;
  source: TrustedKeySource;
  /** The raw public key, base64 — safe to show. */
  publicKey: string;
}

export interface RegistryKeys {
  /** The signing key, or null (publishing disabled). */
  signingKey: KeyObject | null;
  signingKeyId: string | null;
  /** Why the signing key is unusable, when one was configured but is not. */
  signingProblem: string | null;
  /** keyId → public key: what verification trusts. */
  trusted: ReadonlyMap<string, KeyObject>;
  trustedInfo: TrustedKeyInfo[];
  /** One line per unreadable / malformed trusted-key entry (never the key itself). */
  problems: string[];
}

type FileRead = { text: string | null; problem: string | null };
const fileCache = new Map<string, { at: number; mtimeMs: number; read: FileRead }>();

function readKeyFile(path: string, what: string): FileRead {
  const now = Date.now();
  const cached = fileCache.get(path);
  try {
    const st = statSync(path);
    if (cached && now - cached.at < FILE_TTL_MS && cached.mtimeMs === st.mtimeMs) return cached.read;
    const read: FileRead = !st.isFile()
      ? { text: null, problem: `${what} (${path}) is not a regular file` }
      : st.size > MAX_KEY_FILE_BYTES
        ? { text: null, problem: `${what} (${path}) is larger than ${MAX_KEY_FILE_BYTES / 1024} KB` }
        : { text: readFileSync(path, 'utf8'), problem: null };
    fileCache.set(path, { at: now, mtimeMs: st.mtimeMs, read });
    return read;
  } catch (err: any) {
    return { text: null, problem: `${what} (${path}) could not be read (${err?.code || 'error'})` };
  }
}

/** Split a trusted-keys text into { label, key } entries: PEM blocks first, then one-line forms. Pure. Exported for tests. */
export function parseTrustedKeyEntries(text: string): Array<{ label: string | null; key: string }> {
  const out: Array<{ label: string | null; key: string }> = [];
  const src = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\\n/g, '\n');
  const pemRe = /(?:^#[ \t]{0,8}([^\n]{1,120})\n)?(-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]{40,2000}?-----END PUBLIC KEY-----)/gm;
  const rest = src.replace(pemRe, (_m, label: string | undefined, pem: string) => {
    out.push({ label: label?.trim() || null, key: pem });
    return '\n';
  });
  for (const raw of rest.split(/[\n,]/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    // `label=key` — but a base64 key may itself end in "=" padding: only split when the left part is a plain label.
    const m = /^([^=]{1,120}?)[ \t]*=[ \t]*([A-Za-z0-9+/_-]{43,}={0,2})$/.exec(line);
    if (m && !/^[A-Za-z0-9+/_-]{40,}$/.test(m[1])) out.push({ label: m[1].trim(), key: m[2] });
    else out.push({ label: null, key: line });
  }
  return out;
}

let cache: { fingerprint: string; at: number; keys: RegistryKeys } | null = null;

function envFingerprint(env: NodeJS.ProcessEnv): string {
  return [SIGNING_KEY_ENV, SIGNING_KEY_FILE_ENV, TRUSTED_KEYS_ENV, TRUSTED_KEYS_FILE_ENV].map((k) => `${k}=${env[k] ?? ''}`).join('\u0000');
}

function resolve(env: NodeJS.ProcessEnv): RegistryKeys {
  const problems: string[] = [];
  const trusted = new Map<string, KeyObject>();
  const trustedInfo: TrustedKeyInfo[] = [];

  // Signing key.
  let signingKey: KeyObject | null = null;
  let signingProblem: string | null = null;
  const inline = String(env[SIGNING_KEY_ENV] ?? '').trim();
  const file = String(env[SIGNING_KEY_FILE_ENV] ?? '').trim();
  let signingText: string | null = null;
  if (inline) signingText = inline;
  else if (file) {
    const r = readKeyFile(file, SIGNING_KEY_FILE_ENV);
    if (r.problem) signingProblem = r.problem; else signingText = r.text;
  }
  if (signingText !== null) {
    signingKey = parseEd25519PrivateKey(signingText);
    if (!signingKey) signingProblem = `${inline ? SIGNING_KEY_ENV : SIGNING_KEY_FILE_ENV} is not an ed25519 private key in PKCS#8 PEM form`;
  }
  let signingKeyId: string | null = null;
  if (signingKey) {
    const pub = createPublicKey(signingKey);
    signingKeyId = keyIdFor(pub);
    trusted.set(signingKeyId, pub);
    trustedInfo.push({ keyId: signingKeyId, label: 'This Digby (its signing key)', source: 'signing', publicKey: publicKeyBase64(pub) });
  }

  // Trusted keys (env, then file).
  const add = (text: string, source: TrustedKeySource) => {
    parseTrustedKeyEntries(text).forEach((e, i) => {
      if (trustedInfo.length >= MAX_TRUSTED_KEYS) return;
      const key = parseEd25519PublicKey(e.key);
      const where = source === 'env' ? TRUSTED_KEYS_ENV : TRUSTED_KEYS_FILE_ENV;
      if (!key) { problems.push(`${where}: entry ${i + 1}${e.label ? ` (${e.label.slice(0, 60)})` : ''} is not an ed25519 public key`); return; }
      const keyId = keyIdFor(key);
      if (trusted.has(keyId)) return;
      trusted.set(keyId, key);
      trustedInfo.push({ keyId, label: e.label?.slice(0, 120) || `Trusted key ${trustedInfo.length + 1}`, source, publicKey: publicKeyBase64(key) });
    });
  };
  const trustedInline = String(env[TRUSTED_KEYS_ENV] ?? '').trim();
  if (trustedInline) add(trustedInline, 'env');
  const trustedFile = String(env[TRUSTED_KEYS_FILE_ENV] ?? '').trim();
  if (trustedFile) {
    const r = readKeyFile(trustedFile, TRUSTED_KEYS_FILE_ENV);
    if (r.problem) problems.push(r.problem); else if (r.text) add(r.text, 'file');
  }
  return { signingKey, signingKeyId, signingProblem, trusted, trustedInfo, problems };
}

/** The registry's keys for this process (cached; recomputed when the env changes or a key file may have). */
export function registryKeys(env: NodeJS.ProcessEnv = process.env): RegistryKeys {
  const fingerprint = envFingerprint(env);
  const now = Date.now();
  const usesFile = !!(env[SIGNING_KEY_FILE_ENV] || env[TRUSTED_KEYS_FILE_ENV]);
  if (cache && cache.fingerprint === fingerprint && (!usesFile || now - cache.at < FILE_TTL_MS)) return cache.keys;
  const keys = resolve(env);
  cache = { fingerprint, at: now, keys };
  return keys;
}

/** Tests only: forget the cached keys and key files. */
export function __resetRegistryKeysForTests(): void {
  cache = null;
  fileCache.clear();
}

/** The admin's sentence when publishing is disabled (null when it is enabled). */
export function publishDisabledReason(keys: RegistryKeys = registryKeys()): string | null {
  if (keys.signingKey) return null;
  if (keys.signingProblem) return `Publishing is disabled: ${keys.signingProblem}. Fix the key and restart Digby.`;
  return `Publishing is disabled: no registry signing key is configured. Set ${SIGNING_KEY_FILE_ENV} to a mounted ed25519 private key (or ${SIGNING_KEY_ENV} to the PEM) and restart Digby — see the Skill registry section of docs/SELF_HOST.md.`;
}
