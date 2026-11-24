/**
 * The host copy of the worktree as WorkspaceFiles (ENG-11). Every target's
 * `files` is this object: the Digby host holds the authoritative worktree (see
 * types.ts), and a remote target syncs it around each command. The calls are
 * the exact fs calls tools.ts made before the Workspace interface existed
 * (fs/promises readFile/writeFile/mkdir/readdir/stat), so behaviour — and the
 * error text a model sees for a missing file — is unchanged. The one addition:
 * writeText never follows a symlink at the final segment (NO_FOLLOW_WRITE_FLAG).
 */

import * as fs from 'fs/promises';
import type { WorkspaceFiles, WorkspaceFileStat } from './types';

/**
 * Open flags for a write that must never follow a symlink at the final path
 * segment: what plain fs.writeFile ('w') opens with, plus O_NOFOLLOW. The
 * caller has already resolved the path to a real location inside the worktree;
 * if a symlink appears there after that check (a background process can plant
 * one), the open fails with ELOOP instead of writing wherever the link points.
 * O_NOFOLLOW is undefined on platforms without it (Windows) — the caller's
 * path checks still apply there.
 */
export const NO_FOLLOW_WRITE_FLAG: number =
  fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);

/** fs.writeFile that refuses (ELOOP) to write through a symlink at the final segment. */
export function writeFileNoFollow(abs: string, data: string | Buffer): Promise<void> {
  return typeof data === 'string'
    ? fs.writeFile(abs, data, { encoding: 'utf8', flag: NO_FOLLOW_WRITE_FLAG })
    : fs.writeFile(abs, data, { flag: NO_FOLLOW_WRITE_FLAG });
}

export const HOST_WORKTREE_FILES: WorkspaceFiles = {
  readText: (abs: string) => fs.readFile(abs, 'utf8'),
  writeText: (abs: string, content: string) => writeFileNoFollow(abs, content),
  mkdirp: async (abs: string) => { await fs.mkdir(abs, { recursive: true }); },
  stat: async (abs: string): Promise<WorkspaceFileStat> => {
    const st = await fs.stat(abs);
    return { isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
  },
  list: async (abs: string) => {
    const entries = await fs.readdir(abs, { withFileTypes: true });
    return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  },
};
