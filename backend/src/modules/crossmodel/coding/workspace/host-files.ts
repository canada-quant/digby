/**
 * The host copy of the worktree as WorkspaceFiles (ENG-11). Every target's
 * `files` is this object: the Digby host holds the authoritative worktree (see
 * types.ts), and a remote target syncs it around each command. The calls are
 * the exact fs calls tools.ts made before the Workspace interface existed
 * (fs/promises readFile/writeFile/mkdir/readdir/stat), so behaviour — and the
 * error text a model sees for a missing file — is unchanged.
 */

import * as fs from 'fs/promises';
import type { WorkspaceFiles, WorkspaceFileStat } from './types';

export const HOST_WORKTREE_FILES: WorkspaceFiles = {
  readText: (abs: string) => fs.readFile(abs, 'utf8'),
  writeText: (abs: string, content: string) => fs.writeFile(abs, content, 'utf8'),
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
