/**
 * Digby Lite secrets on disk (roadmap SEC-5): one KEY=value file in the data
 * volume, mode 0600 in a 0700 directory, generated on first boot and reused
 * after. The merge rules (generate / adopt / override / refuse) are the pure
 * resolveLiteSecrets in lite-env.ts; this file only reads and writes.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { parseSecretsFile, resolveLiteSecrets, serializeSecretsFile, type RandomBytes, type SecretsResolution } from './lite-env';

export interface LoadSecretsOptions {
  env?: NodeJS.ProcessEnv;
  random?: RandomBytes;
  /** chown the dir + file to this owner (the supervisor runs as root). */
  owner?: { uid: number; gid: number };
}

export function loadOrCreateLiteSecrets(file: string, opts: LoadSecretsOptions = {}): SecretsResolution {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const res = resolveLiteSecrets(parseSecretsFile(text), opts.env ?? process.env, opts.random ?? crypto.randomBytes);
  if (res.changed) {
    // Atomic replace: a crash mid-write never leaves a truncated secrets file.
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, serializeSecretsFile(res.stored), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }
  fs.chmodSync(file, 0o600); // re-tighten a file someone loosened
  if (opts.owner) {
    fs.chownSync(dir, opts.owner.uid, opts.owner.gid);
    fs.chownSync(file, opts.owner.uid, opts.owner.gid);
  }
  return res;
}
