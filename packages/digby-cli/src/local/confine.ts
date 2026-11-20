/**
 * Checkout-root CONFINEMENT for every file operation the server asks for.
 *
 * A path is accepted only if, after resolving every symlink, it still lies
 * inside the realpath of the checkout root:
 *  - `..` segments and absolute paths outside the root are refused (outside_root);
 *  - a symlink anywhere along the path that points out of the root is refused
 *    (symlink_escape) — including a dangling one at the final component, which
 *    a write would otherwise follow and create outside;
 *  - writes into the repository's own `.git` directory are refused (protected).
 * The resolved real path is what the executor then opens, so the check and the
 * use name the same file.
 */

import { promises as fsp } from 'node:fs';
import * as path from 'node:path';

export type ConfineCode = 'outside_root' | 'symlink_escape' | 'not_found' | 'protected' | 'bad_request';

export class ConfineError extends Error {
  constructor(public readonly code: ConfineCode, message: string) {
    super(message);
    this.name = 'ConfineError';
  }
}

export type ConfineMode = 'read' | 'write' | 'list' | 'cwd';

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export class Confinement {
  private constructor(readonly root: string) {}

  /** The root itself must exist and be a directory; it is realpath'd once. */
  static async create(root: string): Promise<Confinement> {
    let real: string;
    try {
      real = await fsp.realpath(path.resolve(root));
    } catch {
      throw new ConfineError('not_found', `checkout root ${root} does not exist`);
    }
    const st = await fsp.stat(real);
    if (!st.isDirectory()) throw new ConfineError('bad_request', `checkout root ${root} is not a directory`);
    return new Confinement(real);
  }

  /** The repo-relative POSIX form of a resolved path (for messages and listings). */
  relative(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/') || '.';
  }

  async resolve(rel: unknown, mode: ConfineMode): Promise<string> {
    if (typeof rel !== 'string' || rel.includes('\0')) throw new ConfineError('bad_request', 'path must be a string');
    const input = rel.trim() || '.';
    const candidate = path.resolve(this.root, input);
    if (!isInside(this.root, candidate)) {
      throw new ConfineError('outside_root', `"${input}" is outside the checkout root`);
    }
    let real: string;
    try {
      real = await fsp.realpath(candidate);
    } catch (err: any) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      // A dangling symlink at the final component: realpath fails, but a write
      // would follow it — refuse it outright.
      const lst = await fsp.lstat(candidate).catch(() => null);
      if (lst?.isSymbolicLink()) throw new ConfineError('symlink_escape', `"${input}" is a symlink whose target does not exist — refusing to follow it`);
      if (mode !== 'write') throw new ConfineError('not_found', `"${input}" does not exist`);
      // A new file: its nearest EXISTING ancestor must really be inside the root.
      let dir = path.dirname(candidate);
      let realDir: string | null = null;
      for (;;) {
        try {
          realDir = await fsp.realpath(dir);
          break;
        } catch (e: any) {
          if (e?.code !== 'ENOENT') throw e;
          const ldir = await fsp.lstat(dir).catch(() => null);
          if (ldir?.isSymbolicLink()) throw new ConfineError('symlink_escape', `"${input}" goes through a dangling symlink — refusing to follow it`);
          const up = path.dirname(dir);
          if (up === dir) break;
          dir = up;
        }
      }
      if (!realDir || !isInside(this.root, realDir)) {
        throw new ConfineError('symlink_escape', `"${input}" resolves outside the checkout root (through a symlink)`);
      }
      real = path.join(realDir, path.relative(dir, candidate));
    }
    if (!isInside(this.root, real)) {
      throw new ConfineError('symlink_escape', `"${input}" resolves outside the checkout root (through a symlink)`);
    }
    if (mode === 'write') {
      const parts = path.relative(this.root, real).split(path.sep);
      if (parts.includes('.git')) throw new ConfineError('protected', `"${input}" is inside the repository's .git directory — refusing to write there`);
    }
    return real;
  }
}
