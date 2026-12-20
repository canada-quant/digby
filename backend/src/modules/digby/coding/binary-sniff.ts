/**
 * Binary sniff — the ONE text-vs-binary test shared by the Files tab viewer
 * (worktree-files.ts: 415 for binary) and the apply_patch tool (ENG-14: a
 * binary target is refused before anything is written).
 *
 * Moved verbatim out of worktree-files.ts so tools.ts can reuse it: that
 * module imports coding-data.service → prisma → config/env, which must never
 * sit on tools.ts's module-load path (env-less suites would fail to load).
 * worktree-files.ts re-exports both names, so its callers are unchanged.
 * (worktree-snapshot.service.ts keeps its own deliberate copy — see its header.)
 *
 * Pure leaf: no imports.
 */

/** Binary sniff window — NUL byte or a high non-text ratio in this prefix ⇒ binary. */
export const SNIFF_BYTES = 8192;

/** Binary sniff: a NUL byte is decisive; otherwise >10% non-text codepoints in
 *  the window means this isn't UTF-8-readable source (ticket 999e3dbe: 415). */
export function isProbablyBinary(buf: Buffer): boolean {
  if (!buf.length) return false;
  let suspicious = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0) return true;
    // Allowed text bytes: printable ASCII, \t \n \r, and any byte that can be
    // part of a multi-byte UTF-8 sequence (>= 0x80).
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c && b !== 0x08) suspicious++;
    else if (b === 0x7f) suspicious++;
  }
  return suspicious / buf.length > 0.1;
}
