/**
 * Shell quoting + input validation for the remote targets (ENG-11). Pure.
 *
 * Every value that reaches a remote shell is single-quoted with shq(): single
 * quotes disable ALL expansion ($(…), backticks, $VAR, globbing), so the only
 * escape needed is the quote itself ('\'' closes, escapes, reopens). A NUL byte
 * cannot be carried in a shell word at all, so it is refused rather than
 * silently truncated.
 *
 * Connection fields that end up as ssh / docker ARGUMENTS (not shell words) are
 * validated against strict character sets instead: a host or user that starts
 * with '-' would be read as an option (`-oProxyCommand=…`).
 */

/** Single-quote a string for a POSIX shell. Throws on a NUL byte (unrepresentable). */
export function shq(s: string): string {
  const v = String(s);
  if (v.includes('\0')) throw new Error('a NUL byte cannot be passed to a shell');
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** Hostname / IPv4 / bracket-free IPv6 literal. Never starts with '-'. */
export const HOST_RE = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^[0-9a-fA-F:]{2,39}$/;
/** POSIX-ish login name. */
export const SSH_USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/i;
/** An absolute remote directory with no shell- or option-special characters. */
export const REMOTE_PATH_RE = /^\/(?:[A-Za-z0-9._-]+\/?)*$/;
/** Docker OCI runtime / Kubernetes RuntimeClass / namespace / storage class names. */
export const RUNTIME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export const K8S_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A container image reference (registry/repo:tag@digest). */
export const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@+-]{0,254}$/;

export function isValidHost(h: unknown): h is string { return typeof h === 'string' && HOST_RE.test(h) && !h.startsWith('-'); }
export function isValidSshUser(u: unknown): u is string { return typeof u === 'string' && SSH_USER_RE.test(u); }
export function isValidRemotePath(p: unknown): p is string {
  return typeof p === 'string' && p.length <= 200 && REMOTE_PATH_RE.test(p) && !p.split('/').some((seg) => seg === '..' || seg === '.');
}
export function isValidPort(n: unknown): n is number { return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535; }

/**
 * Replace every occurrence of `from` with `to` (plain text, no regex). Used to
 * translate the host worktree path into a remote checkout path in a command
 * and back in its output (targets without path parity).
 */
export function replaceAllLiteral(text: string, from: string, to: string): string {
  if (!from || from === to || !text.includes(from)) return text;
  return text.split(from).join(to);
}
