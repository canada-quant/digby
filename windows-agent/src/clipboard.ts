/**
 * Windows clipboard writer (ticket 8f173260).
 *
 * WHY THIS EXISTS: computer use could only TYPE. A ~1500-char JS one-liner
 * typed into a DevTools console came out corrupted and silently did nothing
 * (dispatch ct_bbdbd81c7f52b776, 2026-11-07) — one mangled character is enough
 * for a script to be a no-op, and the harness's pixel-diff cannot tell "the
 * script ran and changed nothing visible" from "the script never ran". The
 * clipboard is the only transport that delivers a long string as ONE insertion,
 * so `computer_paste` sets it and presses the paste chord.
 *
 * TRANSPORT (deliberately boring): the text is written to a UTF-8 temp file
 * whose path travels to PowerShell in an ENVIRONMENT VARIABLE — never on the
 * command line. That matters:
 *   - no quoting hazards (a script full of ", ', $, `, % and newlines is just
 *     file content — the class of corruption that caused the defect);
 *   - no command-line length limit for realistic payloads;
 *   - deterministic encoding (ReadAllText with an explicit UTF8 Encoding, so a
 *     non-ASCII character cannot arrive as mojibake);
 *   - no new Rust helper method (and no helper release) is needed: Set-Clipboard
 *     is part of Windows PowerShell 5.1. A box WITHOUT it reports
 *     `could not set the clipboard: …` and the caller falls back to typing —
 *     the failure is loud, never a silent no-op.
 *
 * SIDE EFFECT, stated plainly: this REPLACES the user's clipboard contents and
 * does not restore them (the payload is often something the caller wants
 * pasted; restoring afterwards would race the target app's own paste).
 *
 * The temp file is deleted by the PowerShell side AND by this module's finally
 * block, on every path — including a failed write.
 */

import { execFile as nodeExecFile } from 'child_process';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/** A pasted payload this large is a bug upstream, not a task. The backend
 *  caps far lower (tool-arg budget); this is the agent's own backstop. */
export const MAX_CLIPBOARD_TEXT_CHARS = 200_000;

/** The PowerShell program, exported so a test can pin it without duplicating
 *  the string. It reads the payload from the env-var path — the payload is
 *  never part of any command or script text. */
export const CLIPBOARD_PS_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$p = $env:DIGBY_CLIP_TEMP_FILE',
  '$t = [IO.File]::ReadAllText($p, [Text.Encoding]::UTF8)',
  'Set-Clipboard -Value $t',
  'Remove-Item -LiteralPath $p -Force',
].join('; ');

/** The seam commands.ts depends on — injectable so the paste handler stays
 *  unit-testable on Linux CI (where powershell.exe does not exist). */
export interface ClipboardWriter {
  setText(text: string): Promise<void>;
}

/** Injectable runner (tests substitute this; production uses child_process). */
export type FileRunner = (
  file: string,
  args: string[],
  opts: { timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
  cb: (err: Error | null, stdout: string, stderr: string) => void,
) => void;

const defaultRunner: FileRunner = (file, args, opts, cb) =>
  nodeExecFile(file, args, opts, (err, stdout, stderr) =>
    cb(err as Error | null, String(stdout ?? ''), String(stderr ?? '')),
  );

export interface SetClipboardOptions {
  /** Test seam only — production callers omit it. */
  run?: FileRunner;
  /** Test seam only — production writes under the OS temp dir. */
  tempDir?: string;
}

/** Real implementation: UTF-8 temp file → PowerShell Set-Clipboard. */
export async function setClipboardText(text: string, opts: SetClipboardOptions = {}): Promise<void> {
  if (!text) throw new Error('clipboard text is empty');
  if (text.length > MAX_CLIPBOARD_TEXT_CHARS) {
    throw new Error(
      `clipboard text is ${text.length} chars (limit ${MAX_CLIPBOARD_TEXT_CHARS}) — split the payload`,
    );
  }
  const run = opts.run ?? defaultRunner;
  const file = join(opts.tempDir ?? tmpdir(), `digby-clip-${randomBytes(8).toString('hex')}.txt`);
  try {
    // INSIDE the try (review fix): a throw mid-write (ENOSPC, an AV lock) must
    // still reach the finally block, or the payload file is left on disk.
    await fs.writeFile(file, text, { encoding: 'utf8', mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      run(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', CLIPBOARD_PS_SCRIPT],
        {
          timeout: 15_000,
          windowsHide: true,
          env: { ...process.env, DIGBY_CLIP_TEMP_FILE: file },
        },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = String(stderr || '').trim() || err.message;
            reject(new Error(`could not set the clipboard: ${detail}`));
            return;
          }
          resolve();
        },
      );
    });
  } finally {
    // The PowerShell side removes it on success; this covers every failure
    // path (and is a no-op when it is already gone).
    await fs.rm(file, { force: true }).catch(() => {});
  }
}

/** The writer the agent loop wires into CommandHandlers. */
export const systemClipboard: ClipboardWriter = { setText: setClipboardText };