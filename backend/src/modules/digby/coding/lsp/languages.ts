/**
 * The languages the coding agent's language-server client knows (ENG-13), how a
 * file maps to one, and how each server is started.
 *
 *   typescript  .ts .tsx .mts .cts .js .jsx .mjs .cjs
 *               `typescript-language-server --stdio` (it drives tsserver from a
 *               `typescript` package: the repo's own node_modules/typescript when
 *               present, else the bundled one next to the server)
 *   python      .py .pyi
 *               `pyright-langserver --stdio`
 *
 * The digby-coding-runner image ships both servers (docker/images/coding-runner,
 * versions pinned there). The server binary is always the sandbox's own, found
 * on PATH — never one from the repository.
 *
 * Pure leaf.
 */

import * as path from 'path';

export type LspLanguage = 'typescript' | 'python';
export const LSP_LANGUAGES: readonly LspLanguage[] = ['typescript', 'python'];

/** What the user / model reads for a language. */
export const LSP_LANGUAGE_LABEL: Readonly<Record<LspLanguage, string>> = Object.freeze({
  typescript: 'TypeScript/JavaScript',
  python: 'Python',
});

const EXT_LANGUAGE: Readonly<Record<string, { language: LspLanguage; languageId: string }>> = Object.freeze({
  '.ts': { language: 'typescript', languageId: 'typescript' },
  '.mts': { language: 'typescript', languageId: 'typescript' },
  '.cts': { language: 'typescript', languageId: 'typescript' },
  '.tsx': { language: 'typescript', languageId: 'typescriptreact' },
  '.js': { language: 'typescript', languageId: 'javascript' },
  '.mjs': { language: 'typescript', languageId: 'javascript' },
  '.cjs': { language: 'typescript', languageId: 'javascript' },
  '.jsx': { language: 'typescript', languageId: 'javascriptreact' },
  '.py': { language: 'python', languageId: 'python' },
  '.pyi': { language: 'python', languageId: 'python' },
});

/** The language of a file by extension, or null when no server covers it. */
export function lspLanguageForPath(p: string): LspLanguage | null {
  return EXT_LANGUAGE[path.extname(String(p ?? '')).toLowerCase()]?.language ?? null;
}

/** The LSP languageId for didOpen. */
export function lspLanguageId(p: string): string {
  return EXT_LANGUAGE[path.extname(String(p ?? '')).toLowerCase()]?.languageId ?? 'plaintext';
}

/** "language server not available for <lang>" — the one degradation sentence every lsp_* tool answers with. */
export function lspUnavailableText(language: LspLanguage | string, why?: string): string {
  return `language server not available for ${language}${why ? ` (${why})` : ''} — continue with grep / read_file / verify.`;
}

/** The extensions a model can ask about, for the "no server for .xyz" answer. */
export function lspSupportedExtensions(): string {
  return Object.keys(EXT_LANGUAGE).join(' ');
}

export interface LspServerSpec {
  language: LspLanguage;
  /** The executable, resolved on the sandbox's PATH. */
  command: string;
  args: string[];
  initializationOptions?: Record<string, unknown>;
  /** The `typescript` library the server will load, when the client chose one explicitly. */
  tsserverPath?: string | null;
}

/** tsserver heap cap (MB) handed to typescript-language-server. LSP_TSSERVER_MAX_MEMORY_MB overrides. */
export function lspTsserverMaxMemoryMb(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.LSP_TSSERVER_MAX_MEMORY_MB);
  return Number.isFinite(n) && n >= 256 ? Math.floor(n) : 3072;
}

/**
 * How to start the server for `language`. `tsserverPath` pins the TypeScript
 * library (typescript-language-server's `tsserver.path`); null leaves the
 * server's own order (the workspace's node_modules/typescript, then the one
 * bundled next to it). Automatic type acquisition is always off: it would run
 * npm installs from inside the language server.
 */
export function lspServerSpec(language: LspLanguage, opts: { tsserverPath?: string | null } = {}): LspServerSpec {
  if (language === 'python') {
    return { language, command: 'pyright-langserver', args: ['--stdio'] };
  }
  const tsserver: Record<string, unknown> = {};
  if (opts.tsserverPath) tsserver.path = opts.tsserverPath;
  return {
    language,
    command: 'typescript-language-server',
    args: ['--stdio'],
    tsserverPath: opts.tsserverPath ?? null,
    initializationOptions: {
      hostInfo: 'digby',
      disableAutomaticTypingAcquisition: true,
      maxTsServerMemory: lspTsserverMaxMemoryMb(),
      ...(Object.keys(tsserver).length ? { tsserver } : {}),
    },
  };
}

/** Workspace settings answered to `workspace/configuration` (pyright asks for `python` / `python.analysis`). */
export function lspWorkspaceConfiguration(section: string | undefined): unknown {
  const analysis = { autoSearchPaths: true, useLibraryCodeForTypes: true, diagnosticMode: 'openFilesOnly' };
  if (section === 'python.analysis') return analysis;
  if (section === 'python') return { analysis };
  return null;
}
