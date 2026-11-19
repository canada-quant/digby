/**
 * Test helpers for ENG-13: start the fake language server (fake-lsp-server.js)
 * as a real child process, either bare (client tests) or through an
 * LspSpawner (session / tool tests).
 */

import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';
import type { LspSpawner, LspSpawnRequest } from '../session';

export const FAKE_LSP_SERVER = path.join(__dirname, 'fake-lsp-server.js');

export interface FakeLspEnv {
  FAKE_LSP_BEHAVIOR?: string;
  FAKE_LSP_RENAME_MODE?: string;
  FAKE_LSP_EXTERNAL?: string;
  FAKE_LSP_LOG?: string;
}

export function spawnFakeLsp(env: FakeLspEnv = {}): ChildProcess {
  return spawn(process.execPath, [FAKE_LSP_SERVER], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, ...env } });
}

/** An LspSpawner backed by the fake server; records every spawn request. */
export function fakeSpawner(env: FakeLspEnv | ((req: LspSpawnRequest) => FakeLspEnv) = {}): LspSpawner & { calls: LspSpawnRequest[]; procs: ChildProcess[] } {
  const calls: LspSpawnRequest[] = [];
  const procs: ChildProcess[] = [];
  const fn = (async (req: LspSpawnRequest) => {
    calls.push(req);
    const child = spawnFakeLsp(typeof env === 'function' ? env(req) : env);
    procs.push(child);
    return { ok: true as const, proc: child };
  }) as unknown as LspSpawner & { calls: LspSpawnRequest[]; procs: ChildProcess[] };
  fn.calls = calls;
  fn.procs = procs;
  return fn;
}

/** Resolves once the child has exited (immediately if it already has). */
export function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((res) => child.once('exit', () => res()));
}
