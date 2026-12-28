/**
 * Scoped Local-Folder Access ("Cowork Mode" — G19) platform tools.
 *
 * Modular tool pack wired into `platform-tools.ts` (same pure-leaf + lazy
 * executor pattern as `memory-tools.ts` so keyless Jest tests never pull
 * Prisma/Redis/env into their static import graph):
 *   - local_list_files   (READ)     : list allowed local folders or directory contents
 *   - local_read_file    (READ)     : read a UTF-8 text file inside an allowed folder (<= 256 KiB)
 *   - local_search_files (READ)     : search filenames & text contents inside allowed folders (<= 50 hits)
 *   - local_write_file   (MUTATING) : create/overwrite a UTF-8 file inside a read_write allowed folder
 *                                     (<= 512 KiB; consequential + never-autonomous + refuses unattended runs)
 */

import type { ToolContext } from '../coding/tools';

export const LOCAL_FILE_READ_TOOL_NAMES = [
  'local_list_files',
  'local_read_file',
  'local_search_files',
] as const;

export const LOCAL_FILE_MUTATING_TOOL_NAMES = [
  'local_write_file',
] as const;

export const LOCAL_FILE_TOOL_NAMES = [
  ...LOCAL_FILE_READ_TOOL_NAMES,
  ...LOCAL_FILE_MUTATING_TOOL_NAMES,
] as const;

export type LocalFileToolName = (typeof LOCAL_FILE_TOOL_NAMES)[number];

export const isLocalFileTool = (name: string): name is LocalFileToolName =>
  (LOCAL_FILE_TOOL_NAMES as readonly string[]).includes(name);

export const LOCAL_FILES_TOOL_SCHEMA = [
  {
    type: 'function' as const,
    function: {
      name: 'local_list_files',
      description:
        'List the user\'s allowed local folders (when path is omitted) or list files and subdirectories inside an allowed folder on their paired Mac or Windows desktop agent. Strictly allowlisted and read-only; sensitive files and symlinks escaping allowed folders are hidden.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Optional absolute folder path inside an allowed local folder. Omit to list the configured allowed folders.',
          },
          limit: {
            type: 'number',
            description: 'Maximum entries to return (default 200, max 200).',
          },
          device: {
            type: 'string',
            description: 'Optional paired device name or ID when the user has multiple paired computers.',
          },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'local_read_file',
      description:
        'Read a UTF-8 text file inside one of the user\'s allowed local folders on their paired Mac or Windows computer (up to 256 KiB per call). Read-only; rejects paths outside allowed folders, symlink escapes, and sensitive files.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path to the file inside an allowed local folder.',
          },
          maxBytes: {
            type: 'number',
            description: 'Maximum bytes to read (default 262144, max 262144).',
          },
          offsetBytes: {
            type: 'number',
            description: 'Optional byte offset to start reading from (default 0).',
          },
          device: {
            type: 'string',
            description: 'Optional paired device name or ID.',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'local_search_files',
      description:
        'Search filenames and UTF-8 text file contents inside the user\'s allowed local folders on their paired Mac or Windows computer (literal case-insensitive match, up to 50 results). Read-only; skips sensitive files and symlinks escaping allowed folders.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Case-insensitive text substring to search for in filenames and file contents (1-200 chars).',
          },
          path: {
            type: 'string',
            description: 'Optional allowed subfolder to restrict the search to. Omit to search all allowed folders.',
          },
          filenameOnly: {
            type: 'boolean',
            description: 'When true, match only filenames without reading file contents (default false).',
          },
          maxMatches: {
            type: 'number',
            description: 'Maximum matches to return (default 50, max 50).',
          },
          device: {
            type: 'string',
            description: 'Optional paired device name or ID.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'local_write_file',
      description:
        'Create or overwrite a UTF-8 text file inside an allowed local folder configured with read_write access on the user\'s paired Mac or Windows computer (max 512 KiB). Always requires explicit user confirmation on a live turn; refused on unattended runs and read-only folders.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path of the file to write inside a read_write allowed local folder.',
          },
          content: {
            type: 'string',
            description: 'UTF-8 text content to write (max 512 KiB).',
          },
          overwrite: {
            type: 'boolean',
            description: 'Set to false to fail if the file already exists (default true).',
          },
          device: {
            type: 'string',
            description: 'Optional paired device name or ID.',
          },
          confirmationId: {
            type: 'string',
            description: 'Confirmation ID returned by the staged confirmation card after the user approves the write.',
          },
        },
        required: ['path', 'content'],
      },
    },
  },
];

const j = (obj: Record<string, unknown>) => JSON.stringify(obj);

export const UNATTENDED_LOCAL_WRITE_REFUSAL =
  'local_write_file is refused on unattended or machine-triggered runs — writing files to a user\'s computer requires a live user turn and explicit confirmation.';

/**
 * Staging-time guard for `local_write_file` (called from `gateConsequentialPlatformTool`
 * BEFORE any confirmation card is created):
 *  1. Fails closed on unattended / machine-triggered runs (never stages a card).
 *  2. Runs backend lexical allowlist + `read_write` mode + size validation so
 *     doomed writes fail immediately with an actionable message.
 */
export async function stageLocalWriteFile(
  ctx: Pick<ToolContext, 'userId' | 'userTurnAt' | 'machineTriggered'>,
  args: any,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!ctx.userId) {
    return { ok: false, error: 'Sign in to access local folders on your paired computer.' };
  }
  if (!ctx.userTurnAt || ctx.machineTriggered === true) {
    return { ok: false, error: UNATTENDED_LOCAL_WRITE_REFUSAL };
  }
  const { prevalidateLocalWrite } = await import('../computer-agent/local-folders.service');
  const check = await prevalidateLocalWrite(ctx.userId, {
    path: args?.path,
    content: args?.content,
    device: typeof args?.device === 'string' ? args.device : null,
  });
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  return { ok: true };
}

/**
 * Execute a scoped local-folder tool (called from `executeConfirmedPlatformTool`).
 * `local_write_file` re-checks the live-user-turn requirement as defense in depth.
 */
export async function executeLocalFileTool(
  ctx: Pick<ToolContext, 'userId' | 'userTurnAt' | 'machineTriggered'>,
  name: LocalFileToolName,
  args: any,
): Promise<string> {
  if (!ctx.userId) {
    return j({
      ok: false,
      tool: name,
      reason: 'anonymous',
      error: 'Sign in to access local folders on your paired computer.',
    });
  }

  if (name === 'local_write_file' && (!ctx.userTurnAt || ctx.machineTriggered === true)) {
    return j({
      ok: false,
      tool: name,
      reason: 'unattended_refused',
      error: UNATTENDED_LOCAL_WRITE_REFUSAL,
    });
  }

  const { dispatchLocalFileOperation } = await import('../computer-agent/local-folders.service');
  const op =
    name === 'local_list_files'
      ? 'list'
      : name === 'local_read_file'
        ? 'read'
        : name === 'local_search_files'
          ? 'search'
          : 'write';

  const result = await dispatchLocalFileOperation(ctx.userId, op, {
    path: typeof args?.path === 'string' ? args.path : undefined,
    query: typeof args?.query === 'string' ? args.query : undefined,
    filenameOnly: args?.filenameOnly === true,
    limit: typeof args?.limit === 'number' ? args.limit : undefined,
    maxMatches: typeof args?.maxMatches === 'number' ? args.maxMatches : undefined,
    maxBytes: typeof args?.maxBytes === 'number' ? args.maxBytes : undefined,
    offsetBytes: typeof args?.offsetBytes === 'number' ? args.offsetBytes : undefined,
    content: typeof args?.content === 'string' ? args.content : undefined,
    overwrite: args?.overwrite === false ? false : undefined,
    device: typeof args?.device === 'string' ? args.device : null,
  });
  return j(result);
}
