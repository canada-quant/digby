/**
 * ENG-13 — OPTIONAL integration against REAL language servers, through the real
 * local transport (bash start script on this host). Each block runs only when
 * its binary is on PATH and SKIPS otherwise (CI has neither); nothing here
 * needs the network:
 *   - typescript-language-server (+ the backend's own `typescript`, linked in
 *     as the repo's node_modules/typescript — the "repo TypeScript first" path);
 *   - pyright-langserver.
 * Real servers load a project before answering, so the timeouts are generous.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { LspSession, __resetLspSessionsForTests } from './session';
import { createLspSpawner } from './transport';
import { executeLspTool, type LspToolHost, type StagedTextWrite } from './lsp-tools';
import { relativeInside } from './workspace-edit';

function onPath(bin: string): boolean {
  try { execFileSync('bash', ['-c', `command -v ${bin}`], { stdio: 'ignore' }); return true; } catch { return false; }
}
const HAS_TS = onPath('typescript-language-server');
const HAS_PY = onPath('pyright-langserver');
jest.setTimeout(90_000);

let WT = '';
let session: LspSession | null = null;

function host(): LspToolHost {
  return {
    worktree: WT,
    lsp: session!,
    allowRepoCode: true,
    resolveReal: async (rel) => {
      const abs = path.resolve(WT, rel);
      if (!relativeInside(WT, abs)) throw new Error(`path escapes the project root: ${rel}`);
      return fs.realpath(abs).catch(() => abs);
    },
    rootRefusal: () => null,
    commit: async (_tool, staged: StagedTextWrite[]) => {
      for (const s of staged) await fs.writeFile(s.abs, s.next, 'utf8');
      return { ok: true, notes: [] };
    },
    checkpointed: false,
  };
}

async function makeSession(): Promise<void> {
  WT = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'digby-lsp-real-')));
  session = new LspSession({
    sessionId: `real-${path.basename(WT)}`,
    worktree: WT,
    spawn: createLspSpawner({ useContainer: () => false, containerMode: () => false, interactiveExecArgv: () => [] }),
    clientProcessId: process.pid,
  }, { startupTimeoutMs: 60_000, requestTimeoutMs: 60_000 });
}

afterEach(async () => {
  await __resetLspSessionsForTests();
  if (session) await session.close();
  session = null;
  if (WT) await fs.rm(WT, { recursive: true, force: true });
});

/** Retry a query while the server is still loading the project (it may answer "nothing" at first). */
async function settle(fn: () => Promise<string>, ok: (s: string) => boolean, tries = 20): Promise<string> {
  let last = '';
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return last;
}

(HAS_TS ? describe : describe.skip)('typescript-language-server (real)', () => {
  beforeEach(async () => {
    await makeSession();
    await fs.mkdir(path.join(WT, 'src'));
    await fs.mkdir(path.join(WT, 'node_modules'));
    await fs.symlink(path.dirname(require.resolve('typescript/package.json')), path.join(WT, 'node_modules', 'typescript'));
    await fs.writeFile(path.join(WT, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'commonjs' }, include: ['src'] }), 'utf8');
    await fs.writeFile(path.join(WT, 'src/a.ts'), 'export function greet(name: string): string {\n  return `hi ${name}`;\n}\n', 'utf8');
    await fs.writeFile(path.join(WT, 'src/b.ts'), 'import { greet } from "./a";\nconst s = "😀" + greet("x");\nexport const n: number = greet("y");\n', 'utf8');
  });

  it('definition, references, diagnostics and an atomic rename', async () => {
    const def = await settle(() => executeLspTool(host(), 'lsp_definition', { path: 'src/b.ts', line: 2, column: 17 }), (s) => s.includes('src/a.ts'));
    expect(def).toContain('src/a.ts:1:17  export function greet(name: string): string {');
    const refs = await settle(() => executeLspTool(host(), 'lsp_references', { path: 'src/a.ts', line: 1, column: 17 }), (s) => /^4 references/.test(s));
    expect(refs.split('\n')[0]).toBe('4 references to `greet` in 2 files:');
    expect(refs).toContain('src/b.ts:2:17  const s = "😀" + greet("x");'); // the emoji is ONE column (two UTF-16 units)
    const diags = await settle(() => executeLspTool(host(), 'lsp_diagnostics', { path: 'src/b.ts' }), (s) => s.includes(' error '));
    expect(diags).toMatch(/src\/b\.ts:3:14 error Type 'string' is not assignable to type 'number'\. \[typescript 2322\]/);
    const renamed = await executeLspTool(host(), 'lsp_rename', { path: 'src/a.ts', line: 1, column: 17, newName: 'welcome' });
    expect(renamed.split('\n')[0]).toBe('Renamed greet → welcome in 2 files (4 edits).');
    expect(await fs.readFile(path.join(WT, 'src/b.ts'), 'utf8')).toBe('import { welcome } from "./a";\nconst s = "😀" + welcome("x");\nexport const n: number = welcome("y");\n');
  });
});

(HAS_PY ? describe : describe.skip)('pyright-langserver (real)', () => {
  beforeEach(async () => {
    await makeSession();
    await fs.writeFile(path.join(WT, 'pyrightconfig.json'), JSON.stringify({ include: ['.'] }), 'utf8');
    await fs.writeFile(path.join(WT, 'util.py'), 'def greet(name: str) -> str:\n    return "hi " + name\n', 'utf8');
    await fs.writeFile(path.join(WT, 'main.py'), 'from util import greet\n\nx = greet("a")\ny: int = greet("b")\n', 'utf8');
  });

  it('definition, references, diagnostics and an atomic rename', async () => {
    const def = await settle(() => executeLspTool(host(), 'lsp_definition', { path: 'main.py', line: 3, column: 5 }), (s) => s.includes('util.py'));
    expect(def).toContain('util.py:1:5  def greet(name: str) -> str:');
    const refs = await settle(() => executeLspTool(host(), 'lsp_references', { path: 'util.py', line: 1, column: 5 }), (s) => /^4 references/.test(s));
    expect(refs.split('\n')[0]).toBe('4 references to `greet` in 2 files:');
    const diags = await settle(() => executeLspTool(host(), 'lsp_diagnostics', { path: 'main.py' }), (s) => s.includes(' error '));
    expect(diags).toMatch(/main\.py:4:10 error .*"str".*"int"/);
    const renamed = await executeLspTool(host(), 'lsp_rename', { path: 'util.py', line: 1, column: 5, newName: 'welcome' });
    expect(renamed.split('\n')[0]).toBe('Renamed greet → welcome in 2 files (4 edits).');
    expect(await fs.readFile(path.join(WT, 'main.py'), 'utf8')).toBe('from util import welcome\n\nx = welcome("a")\ny: int = welcome("b")\n');
  });
});
