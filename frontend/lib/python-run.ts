/**
 * CHAT-10 — the chat code interpreter's result text, parsed for the "Ran Python"
 * card (app/crossmodel/components/python-run-card.tsx).
 *
 * The backend's run_python result (backend/src/modules/crossmodel/code-interpreter.ts
 * formatRunPythonResult) is written for the model AND laid out as a contract this
 * parser reads: a status header line, then "Saved files" lines, "Not saved"
 * lines, then a `--- stdout (…) ---` and a `--- stderr (…) ---` section (stderr
 * first on a failure). Anything else — a refusal ("The code interpreter is
 * turned off…"), a tool error — parses as `refused` with its text as the
 * headline. Pure; no React.
 */

export type PythonRunStatus = 'ok' | 'error' | 'timeout' | 'killed' | 'refused';

export interface PythonRunFile {
  filename: string;
  format: string;
  sizeLabel: string;
  fileId: string;
  /** The generated-file download route (what FileLinkCard recognizes). */
  href: string;
  /** PNG/JPEG: rendered inline under the card by the transcript's image part. */
  inline: boolean;
}

export interface PythonRunStream {
  /** Characters the program printed (before the 20,000-char cap). */
  chars: number;
  capped: boolean;
  text: string;
}

export interface ParsedPythonRun {
  status: PythonRunStatus;
  /** The header line (or, for a refusal, the whole message). */
  headline: string;
  exitCode: number | null;
  /** "1.2 s" — absent on a timeout / refusal. */
  elapsed: string | null;
  files: PythonRunFile[];
  skipped: Array<{ filename: string; reason: string }>;
  stdout: PythonRunStream | null;
  stderr: PythonRunStream | null;
  /** The transcript's display slice cut this result (the model saw all of it). */
  truncatedView: boolean;
}

const HEADERS: ReadonlyArray<[PythonRunStatus, RegExp]> = [
  ['ok', /^Python finished — exit code (\d+) · ([\d.]+ s)\./],
  ['error', /^Python failed — exit code (-?\d+|unknown) · ([\d.]+ s)\./],
  ['timeout', /^Python timed out — stopped after (\d+) s/],
  ['killed', /^Python was stopped — exit code (\d+|unknown) · ([\d.]+ s)/],
];
const FILE_RE = /^- (.+) \(([a-z0-9]+), ([\d.]+ (?:B|KB|MB))(, shown inline)?\) · File id (\S+) · (\/api\/crossmodel\/generated-files\/\S+\/download)$/;
const SKIPPED_RE = /^Not saved: (.+?) — (.+)$/;
const SECTION_RE = /^--- (stdout|stderr) \((empty|([\d,]+) chars(; capped at [\d,]+)?)\) ---$/;
/** The agent loop's display-slice marker (coding/agent.ts DISPLAY_RESULT_CAP). */
const DISPLAY_CUT_RE = /\n…\[truncated \d+ chars[^\]]*\]\s*$/;

export function parsePythonRunResult(raw: string | null | undefined): ParsedPythonRun {
  let text = String(raw ?? '');
  const truncatedView = DISPLAY_CUT_RE.test(text);
  if (truncatedView) text = text.replace(DISPLAY_CUT_RE, '');
  const lines = text.split('\n');
  const first = lines[0] ?? '';
  const base: ParsedPythonRun = { status: 'refused', headline: text.trim(), exitCode: null, elapsed: null, files: [], skipped: [], stdout: null, stderr: null, truncatedView };
  const header = HEADERS.find(([, re]) => re.test(first));
  if (!header) return base;
  const [status, re] = header;
  const m = re.exec(first)!;
  const out: ParsedPythonRun = { ...base, status, headline: first };
  if (status === 'timeout') {
    out.exitCode = null;
  } else {
    out.exitCode = m[1] === 'unknown' ? null : Number(m[1]);
    out.elapsed = m[2] ?? null;
  }
  let section: { name: 'stdout' | 'stderr'; stream: PythonRunStream; body: string[] } | null = null;
  const close = () => {
    if (!section) return;
    section.stream.text = section.body.join('\n');
    out[section.name] = section.stream;
    section = null;
  };
  for (const line of lines.slice(1)) {
    const s = SECTION_RE.exec(line);
    if (s) {
      close();
      section = { name: s[1] as 'stdout' | 'stderr', stream: { chars: s[2] === 'empty' ? 0 : Number(String(s[3]).replace(/,/g, '')), capped: !!s[4], text: '' }, body: [] };
      continue;
    }
    if (section) { section.body.push(line); continue; }
    const f = FILE_RE.exec(line);
    if (f) {
      out.files.push({ filename: f[1], format: f[2], sizeLabel: f[3], inline: !!f[4], fileId: f[5], href: f[6] });
      continue;
    }
    const k = SKIPPED_RE.exec(line);
    if (k) out.skipped.push({ filename: k[1], reason: k[2] });
  }
  close();
  return out;
}

/** The card's one-line label — plain English, never the tool id. */
export function pythonRunLabel(p: Pick<ParsedPythonRun, 'status' | 'exitCode'> | null, opts: { running?: boolean } = {}): string {
  if (opts.running) return 'Running Python…';
  if (!p) return 'Ran Python';
  switch (p.status) {
    case 'ok': return 'Ran Python';
    case 'error': return `Ran Python — failed${p.exitCode !== null ? ` (exit ${p.exitCode})` : ''}`;
    case 'timeout': return 'Ran Python — timed out';
    case 'killed': return 'Ran Python — stopped (out of memory)';
    default: return 'Python did not run';
  }
}
