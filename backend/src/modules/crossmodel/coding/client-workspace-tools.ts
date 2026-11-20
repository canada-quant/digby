/**
 * ENG-12 — coding tools on a CLIENT WORKSPACE (the user's local checkout via
 * the Digby CLI). executeCodingTool (tools.ts) hands every call here AFTER its
 * permission gate (so Plan / Ask modes apply unchanged) whenever
 * ctx.clientWorkspace is set:
 *
 *  - workspace tools (files, shell, git) run through the adapter's ops — the
 *    same results and failure envelopes as their server twins, so receipts,
 *    guards and the UI read them identically;
 *  - tools that need the SERVER workspace (push / PR / CI, background rail,
 *    language servers, the code index, …) are refused with an honest note —
 *    they must never quietly act on the server scratch directory instead;
 *  - every other tool (plan, memory, web, ask_user, platform tools) returns
 *    null and runs as usual: it does not touch the workspace.
 *
 * Imported lazily by tools.ts (no static cycle); this module imports tools.ts.
 */

import type { ToolContext } from './tools';
import { detectPublishIntent, scanDiffForSecrets } from './tools';
import { ClientOpError, CLIENT_UNAVAILABLE_TOOLS, sha256, type ClientWorkspace } from './client-workspace';
import { parseApplyPatchArgs, planFilePatch, renderApplyPatchFailure, renderApplyPatchSuccess, formatHunkFailure, type FilePatchPlan } from './apply-patch';
import { editFileMissDiagnostic, editFileMultiDiagnostic, clipEditFileHint } from './edit-file-hint';

/** Same cut as tools.ts cap(). */
const OUTPUT_CAP = 60_000;
const cap = (text: string): string => (text.length <= OUTPUT_CAP ? text : text.slice(0, OUTPUT_CAP) + `\n…[truncated ${text.length - OUTPUT_CAP} chars]`);
/** run_command's foreground window (tools.ts CMD_TIMEOUT_MS) — the CLI's own --op-timeout caps it further. */
const CMD_TIMEOUT_MS = 300_000;

/** The tools this module implements on the client. */
export const CLIENT_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'write_file', 'edit_file', 'apply_patch', 'list_dir', 'glob', 'grep', 'run_command',
  'git_status', 'git_diff', 'git_log', 'git_show', 'git_commit',
]);

function infra(name: string, err: unknown): string {
  const e = err as ClientOpError | Error;
  const code = (e as ClientOpError)?.code;
  const msg = e?.message || String(err);
  // Path refusals are the model's argument, not infra.
  if (code === 'outside_root' || code === 'symlink_escape' || code === 'protected') return `Tool ${name} failed: ${msg}`;
  if (code === 'not_found') return `Tool ${name} failed: ${msg}`;
  if (code === 'policy_denied') return `[command REFUSED — local policy] NOTHING was executed. ${msg}`;
  return `[INFRA] Tool ${name} failed on the local checkout: ${msg}${code === 'disconnected' ? ' — the run is stopping.' : ''}`;
}

function rootRefusal(name: string, rel: string): string | null {
  if (rel !== '.' && rel !== '') return null;
  return `Tool ${name} failed: no file path was given — the path argument resolves to the checkout ROOT, which is a directory, not a file. Give the file's checkout-relative path; list candidates with list_dir or glob.`;
}

/**
 * Route one tool call on a client workspace. Returns the tool's result text, or
 * null when the tool does not touch the workspace (the caller runs it as usual).
 */
export async function executeClientWorkspaceTool(ctx: ToolContext, name: string, args: any): Promise<string | null> {
  const ws = ctx.clientWorkspace as ClientWorkspace | undefined;
  if (!ws) return null;
  if (CLIENT_UNAVAILABLE_TOOLS.has(name)) {
    return `Tool ${name} is not available in local-checkout mode: this session works on the user's own machine through the Digby CLI, and ${name} needs the server workspace. ${localAlternative(name)}`;
  }
  if (!CLIENT_WORKSPACE_TOOLS.has(name)) return null;
  try {
    switch (name) {
      case 'read_file': {
        const rel = ws.toRelative(args?.path);
        const refusal = rootRefusal('read_file', rel);
        if (refusal) return refusal;
        let { content } = await ws.readFile(rel);
        if (args?.start_line || args?.end_line) {
          const lines = content.split('\n');
          const s = Math.max(1, Number(args.start_line) || 1);
          const e = Math.min(lines.length, Number(args.end_line) || lines.length);
          content = lines.slice(s - 1, e).map((l, i) => `${s + i}\t${l}`).join('\n');
        }
        return cap(content);
      }

      case 'list_dir': {
        const entries = await ws.listDir(ws.toRelative(args?.path || '.'));
        return entries
          .filter((e) => e.name !== '.git')
          .map((e) => (e.type === 'dir' ? `${e.name}/` : e.name))
          .sort()
          .join('\n') || '(empty)';
      }

      case 'glob': {
        const pattern = String(args?.pattern || '');
        if (!pattern.trim()) return 'Tool glob failed: a pattern is required (e.g. "src/**/*.ts").';
        const r = await ws.glob(pattern, 300);
        return cap(r.paths.join('\n') || '(no matches)') + (r.truncated ? '\n…[truncated — more than 300 paths; narrow the pattern]' : '');
      }

      case 'grep': {
        let pattern = String(args?.pattern || '');
        if (!pattern.trim()) return 'Tool grep failed: a pattern is required (a regular expression — an empty pattern would match every line).';
        // The CLI matches with JavaScript regular expressions; honor the common
        // leading inline flag the server's PCRE→ERE preflight translates.
        let ignoreCase = false;
        const m = /^\(\?i\)/.exec(pattern);
        if (m) { ignoreCase = true; pattern = pattern.slice(m[0].length); }
        const r = await ws.grep({ pattern, ignoreCase, path: args?.path ? String(args.path) : '.', ...(args?.glob ? { glob: String(args.glob) } : {}), limit: 200 });
        if (!r.matches.length) return '(no matches)';
        return cap(r.matches.join('\n')) + (r.truncated ? '\n…[truncated — more than 200 matches; narrow the pattern or scope]' : '');
      }

      case 'write_file': {
        const rel = ws.toRelative(args?.path);
        const refusal = rootRefusal('write_file', rel);
        if (refusal) return refusal;
        const content = String(args?.content ?? '');
        await ws.writeFile(rel, content);
        ctx.emit('file_changed', { path: rel, action: 'write' });
        const lines = content.length ? content.split('\n') : [];
        const preview = lines.length && lines.length <= 20 ? `\n+++ ${rel}\n${lines.map((l) => `+${l}`).join('\n')}` : '';
        return `Wrote ${rel} (${content.length} bytes, ${lines.length} lines).${preview}`;
      }

      case 'edit_file': {
        const rel = ws.toRelative(args?.path);
        const refusal = rootRefusal('edit_file', rel);
        if (refusal) return refusal;
        const { content: cur, sha256: curSha } = await ws.readFile(rel);
        const oldStr = String(args?.old_string ?? '');
        const count = oldStr ? cur.split(oldStr).length - 1 : 0;
        if (count === 0) {
          const hint = oldStr ? editFileMissDiagnostic(cur, oldStr) : '';
          return `old_string not found in ${rel}. Read the file and match exactly.${hint ? ` [edit_file hint: ${clipEditFileHint(hint)}]` : ''}`;
        }
        if (count > 1) {
          const hint = editFileMultiDiagnostic(cur, oldStr);
          return `old_string appears ${count}× in ${rel} — it must be unique. Add surrounding context.${hint ? ` [edit_file hint: ${clipEditFileHint(hint)}]` : ''}`;
        }
        const newStr = String(args?.new_string ?? '');
        // Function form: newStr is inserted literally (never as $-patterns).
        const next = cur.replace(oldStr, () => newStr);
        // ifMatch: the CLI refuses the write if the file changed since this read.
        await ws.writeFile(rel, next, { ifMatchSha256: curSha });
        ctx.emit('file_changed', { path: rel, action: 'edit' });
        const clip = (s: string) => { const l = s.split('\n'); return l.length > 16 ? [...l.slice(0, 15), `… (+${l.length - 15} more lines)`] : l; };
        return [`Edited ${rel}`, `--- ${rel}`, `+++ ${rel}`, ...clip(oldStr).map((l) => `-${l}`), ...clip(newStr).map((l) => `+${l}`)].join('\n');
      }

      case 'apply_patch': {
        const parsed = parseApplyPatchArgs(args);
        if (!parsed.ok) return renderApplyPatchFailure(parsed.errors);
        const plans: Array<{ path: string; plan: FilePatchPlan; sha: string }> = [];
        const problems: string[] = [];
        for (const f of parsed.files) {
          let rel: string;
          try { rel = ws.toRelative(f.path); } catch (e: any) { problems.push(`${f.path}: ${e?.message ?? e}`); continue; }
          let cur: { content: string; sha256: string };
          try { cur = await ws.readFile(rel); } catch (e: any) { problems.push(`${rel}: ${e?.message ?? e}`); continue; }
          const plan = planFilePatch(cur.content, f.hunks);
          for (const fail of plan.failures) problems.push(formatHunkFailure(rel, f.hunks.length, fail));
          plans.push({ path: rel, plan, sha: cur.sha256 });
        }
        if (problems.length) return renderApplyPatchFailure(problems);
        for (const p of plans) {
          await ws.writeFile(p.path, p.plan.next, { ifMatchSha256: p.sha });
          ctx.emit('file_changed', { path: p.path, action: 'edit' });
        }
        return renderApplyPatchSuccess(plans.map((p) => ({ path: p.path, plan: p.plan })), { checkpointed: false });
      }

      case 'run_command': {
        const command = String(args?.command || '');
        if (!command.trim()) return 'No command provided.';
        const intent = detectPublishIntent(command);
        const publishWarn = intent
          ? `[publish-intent notice] this command looks like "${intent.what}" — it runs on the user's machine with their own credentials. Make sure the user asked for it.\n`
          : '';
        let r;
        try {
          r = await ws.exec(command, '.', CMD_TIMEOUT_MS);
        } catch (err) {
          return infra('run_command', err);
        }
        if (r.timedOut) {
          const out = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
          return cap(`[command FAILED — timed out on the local machine; the command was killed]\n${publishWarn}${out || '(no output)'}\n[exit: 124]`);
        }
        const failed = r.exitCode !== 0;
        const out = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
        const truncNote = r.truncated ? '\n…[output truncated by the local client]' : '';
        return cap((failed ? `[command FAILED — exit ${r.exitCode ?? 'error'}]\n` : '[command OK]\n') + publishWarn + (out || '(no output)') + truncNote + (failed ? `\n[exit: ${r.exitCode ?? 'error'}]` : '\n[exit: 0]'));
      }

      case 'git_status': {
        const r = await ws.git(['status', '--porcelain=v1', '--branch']);
        if (r.exitCode !== 0) return `git status failed: ${cap((r.stderr || r.stdout).trim())}`;
        return cap(r.stdout.trim() || '(clean)');
      }

      case 'git_diff': {
        const gitArgs = ['diff'];
        if (args?.path) {
          const p = String(args.path);
          if (p.startsWith('-')) return 'Invalid path (must not start with "-").';
          gitArgs.push('--', ws.toRelative(p));
        }
        const r = await ws.git(gitArgs);
        if (r.exitCode !== 0) return `git diff failed: ${cap((r.stderr || r.stdout).trim())}`;
        return cap(r.stdout.trim() || '(no uncommitted changes)');
      }

      case 'git_log': {
        const rev = String(args?.rev || 'HEAD');
        const scopePath = args?.path ? String(args.path) : '';
        if (rev.startsWith('-') || scopePath.startsWith('-')) return 'Invalid rev/path (must not start with "-").';
        const max = Math.min(100, Math.max(1, Number(args?.max) || 30));
        const gitArgs = ['log', '--no-color', '--date=short', '--pretty=format:%h %ad %s', '-n', String(max), rev];
        if (scopePath) gitArgs.push('--', ws.toRelative(scopePath));
        const r = await ws.git(gitArgs);
        if (r.exitCode !== 0) return `git log failed: ${cap((r.stderr || r.stdout).trim())}`;
        return cap(r.stdout.trim() || '(no commits)');
      }

      case 'git_show': {
        const ref = String(args?.ref || 'HEAD');
        const blobPath = args?.path ? String(args.path) : '';
        if (!blobPath) return 'path is required (repo-relative file to read, e.g. { ref: "main", path: "src/foo.ts" }).';
        if (ref.startsWith('-') || blobPath.startsWith('-')) return 'Invalid ref/path (must not start with "-").';
        const r = await ws.git(['show', `${ref}:${ws.toRelative(blobPath)}`]);
        if (r.exitCode !== 0) return `git show failed: ${cap((r.stderr || r.stdout).trim())}`;
        if (r.stdout.includes('\u0000')) return `(binary file at ${ref}:${blobPath} — not shown)`;
        return cap(r.stdout.trimEnd() || `(empty file at ${ref}:${blobPath})`);
      }

      case 'git_commit': {
        const message = String(args?.message || 'Digby Code changes');
        const add = await ws.git(['add', '-A']);
        if (add.exitCode !== 0) return `git commit failed: ${cap((add.stderr || add.stdout).trim())}`;
        if (!/\[allow-secrets\]/.test(message)) {
          const staged = await ws.git(['diff', '--cached', '--unified=0']).catch(() => null);
          const hits = staged && staged.exitCode === 0 ? scanDiffForSecrets(staged.stdout) : [];
          if (hits.length) {
            return `COMMIT BLOCKED — the staged changes appear to contain secrets: ${hits.join('; ')}. Remove them (use .env + .gitignore and reference via env vars, or add placeholders in a .env.example). If these are deliberate non-secret fixtures, re-run git_commit with "[allow-secrets]" in the message. (The changes are still staged in the local checkout.)`;
          }
        }
        const r = await ws.git(['commit', '-m', message]);
        if (r.exitCode !== 0) return `git commit failed: ${cap((r.stdout || r.stderr).trim())}`;
        ctx.emit('git_committed', { message });
        return cap(r.stdout.trim() || 'Committed.');
      }
    }
  } catch (err) {
    return infra(name, err);
  }
  return null;
}

function localAlternative(name: string): string {
  switch (name) {
    case 'git_push': case 'open_pull_request': case 'merge_pull_request': case 'check_ci':
      return 'Commit locally with git_commit and tell the user the branch is ready to push — they push from their machine.';
    case 'verify':
      return "Run the project's checks with run_command (e.g. its test / typecheck scripts).";
    case 'start_background_process': case 'read_process_output': case 'wait_for_process_output': case 'list_processes': case 'stop_process':
      return 'Long-running processes are not started on the user\'s machine; run bounded commands with run_command, or ask the user to start a dev server.';
    case 'lsp_diagnostics': case 'lsp_definition': case 'lsp_references': case 'lsp_rename':
      return "Use grep / read_file, and run the project's typecheck with run_command.";
    case 'ast_search': case 'ast_rewrite':
      return 'Use grep to find code and apply_patch / edit_file to change it.';
    case 'search_code_semantic':
      return 'Use grep and glob on the checkout.';
    case 'rewind_to_step':
      return 'Revert by re-reading and re-editing the files (or ask the user to use git).';
    default:
      return 'Use the file, grep and run_command tools instead.';
  }
}

/** Exported for tests: the content hash the adapter's ifMatch uses. */
export const contentSha256 = sha256;
