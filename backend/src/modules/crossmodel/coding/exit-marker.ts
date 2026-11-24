/**
 * The `[exit: N]` marker contract between the exec backends and run_command.
 *
 * STAMPING. Every exec backend (container.service execInContainer,
 * workspace/local.ts execOnHost + its streamed twin, workspace/remote-base.ts
 * for ssh / kubernetes / the remote runner, client-workspace.ts) appends ONE
 * marker as the LAST line of stderr when a command did not exit 0, and nothing
 * on a clean exit 0. The marker's head is numeric whenever the code is known:
 *   - a command the harness killed at its timeout is stamped 124 (GNU
 *     timeout(1)'s code), with a " — timed out" annotation after it;
 *   - a command that never ran (refused, target unavailable) is stamped 126;
 *   - only a code that is genuinely LOST stays non-numeric ("error", a Node
 *     error code such as ERR_CHILD_PROCESS_STDIO_MAXBUFFER).
 *
 * PARSING. runCommandExitVerdict reads the marker from the END of stderr — the
 * backend stamps after everything the command printed, so a command that
 * prints its own "[exit: 0]" early cannot be mistaken for success — and fails
 * closed: exactly "0" is the only OK marker; a numeric head with an annotation
 * ("124 — timed out") or a non-numeric marker is FAILED.
 *
 * Pure leaf: no imports, so the backends, tools.ts and the receipt parsers can
 * all share it without widening any module-load graph.
 */

/** The code stamped for a command the harness killed at its timeout (GNU timeout(1)'s). */
export const TIMEOUT_EXIT_CODE = 124;

/** The full timed-out marker: numeric head, then the annotation the transport classifiers read. */
export const TIMED_OUT_EXIT_MARKER = `[exit: ${TIMEOUT_EXIT_CODE} — timed out]`;

/**
 * The marker for a rejected Node child_process exec (the execFile callback
 * error). A timeout kill has no exit code of its own (`code` is null, `killed`
 * is true), so it is stamped 124 instead of a non-numeric placeholder. A
 * string code (e.g. the maxBuffer kill's ERR_CHILD_PROCESS_STDIO_MAXBUFFER) is
 * kept as-is: the verify chain reads it to name the cause.
 */
export function execErrorExitCode(e: { code?: unknown; killed?: boolean } | null | undefined): number | string {
  const code = e?.code;
  if (typeof code === 'number' || (typeof code === 'string' && code)) return code;
  return e?.killed ? TIMEOUT_EXIT_CODE : 'error';
}

export function execErrorExitMarker(e: { code?: unknown; killed?: boolean } | null | undefined): string {
  return `[exit: ${execErrorExitCode(e)}${e?.killed ? ' — timed out' : ''}]`;
}

/** The marker as the LAST line of stderr (any shape, ≤ 40 chars inside the brackets). */
const EXIT_MARKER_TAIL_PARSE_RE = /(?:^|\n)\[exit: ([^\]\n]{0,40})\]\s*$/;
/** Strips the tail marker (any shape) for display — run_command re-appends it normalized as the last line. */
export const EXIT_MARKER_TAIL_STRIP_RE = /(?:^|\n)\[exit: [^\]\n]{0,40}\]\s*$/;

export interface RunCommandExitVerdict {
  failed: boolean;
  /** The numeric exit code when the marker carries one; null when the code was lost or the command exited 0 unmarked. */
  exitCode: string | null;
  /** The marker's inner text (for the normalized tail), or null when there was none. */
  marker: string | null;
}

function verdictOfMarker(marker: string): RunCommandExitVerdict {
  const num = marker.match(/^(\d+)/);
  if (num && marker === num[1]) return { failed: num[1] !== '0', exitCode: num[1], marker }; // exactly numeric: 0 is the only OK
  if (num) return { failed: true, exitCode: num[1], marker: marker.slice(0, 40) }; // "124 — timed out": killed mid-run
  return { failed: true, exitCode: null, marker: marker.slice(0, 40) }; // "error", "ENOENT…": the code was lost — fail closed
}

/** Fail-closed exit verdict for a command's stderr (see the header for the stamping contract). */
export function runCommandExitVerdict(stderr: string): RunCommandExitVerdict {
  const s = stderr || '';
  const tail = (s.match(EXIT_MARKER_TAIL_PARSE_RE)?.[1] || '').trim();
  if (tail) return verdictOfMarker(tail);
  // No parseable tail marker. Some failure paths append an advisory AFTER the
  // backend's marker (the container's disk-full / container-replaced notes,
  // a remote target's sync notes), which buries it. Those notes only exist on
  // failure paths, and backend markers always start a line, so the LAST
  // line-start marker decides: the backend stamps after everything the command
  // printed, so a command's own planted marker can only precede it. (Backends
  // never stamp "0", so a buried "0" can only be the command's own text on an
  // exit that left no marker — i.e. exit 0.) A marker merely quoted mid-line
  // does not count; a line-start marker that never closes within 200 chars is
  // not clean, and neither is one that follows the last closed marker.
  const starts = [...s.matchAll(/(?:^|\n)\[exit: /g)];
  if (starts.length) {
    const lastStart = starts[starts.length - 1].index!;
    const closed = [...s.matchAll(/(?:^|\n)\[exit: ([^\]\n]{0,200})\]/g)];
    const lastClosed = closed[closed.length - 1];
    const inner = lastClosed?.[1]?.trim();
    if (lastClosed && lastClosed.index === lastStart && inner) return verdictOfMarker(inner);
    return { failed: true, exitCode: null, marker: null };
  }
  // No marker at all: the exec resolved with exit 0 (backends stamp only on failure).
  return { failed: false, exitCode: null, marker: null };
}

/**
 * run_command's verdict for the background rail, whose wait reports the code
 * the command's runner wrote to its exit file. Only the string '0' is OK: a
 * null or empty code (the file read before it was written, the process lost)
 * is FAILED, never success.
 */
export function backgroundExitVerdict(exitCode: string | null | undefined): { failed: boolean; shown: string } {
  const code = (exitCode ?? '').trim();
  return { failed: code !== '0', shown: code || 'error' };
}

/**
 * The short reason a tool quotes when a shell call failed before producing
 * output: the first exit marker (a timeout or a lost code says more than the
 * command's first stderr line), except the never-ran marker 126, whose reason
 * is the refusal text itself ("Isolated execution is unavailable: …").
 */
export function shellFailureReason(stderr: string, fallback: string): string {
  const text = String(stderr || '');
  const marker = text.match(/\[exit:[^\]]*\]/)?.[0];
  const firstLine = text.split('\n').find((l) => l.trim() && !/^\s*\[exit:[^\]]*\]\s*$/.test(l));
  const why = marker && !(marker === '[exit: 126]' && firstLine) ? marker : (firstLine || marker || fallback);
  return why.slice(0, 300);
}
