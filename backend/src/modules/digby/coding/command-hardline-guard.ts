/**
 * Hardline command floor, obfuscation normalizer, and per-pattern learned allowlist.
 *
 * Pure, dependency-free command safety layer for `run_command` and local CLI policies:
 *   1. Obfuscation normalizer:
 *      - ANSI-C `$'...'` escape decoding (quote-aware, matching bash/zsh rules)
 *      - Invisible, bidirectional (Trojan Source), and hidden variation-selector Unicode stripping/detection
 *      - Option-aware exec-wrapper peeling (`sudo`, `doas`, `env`, `busybox`, `toybox`, `timeout`, `command`, `nohup`, ...)
 *      - Benign prose quote-masking while leaving `sh -c`/`bash -c`/`eval`/`env -S`/heredocs inspectable
 *      - Download-then-run (`curl|sh`, `wget|sh`, `curl -o f && sh f`) detection
 *      - Fail-closed parser limits on oversized or deeply-nested payloads
 *   2. Unbypassable `checkHardlineCommand(cmd)`:
 *      Blocks irreversible/catastrophic operations (`rm -rf /`, system root dirs, home dir wipes,
 *      `mkfs*`, `dd of=/dev/sd*`/`nvme*`, `> /dev/sd*`, fork bombs, `kill -1`, `shutdown`/`reboot`/`halt`,
 *      `sudo -S` password piping) even in AUTO permission mode.
 *   3. `hasAllowlistShellOperator(cmd)` + `deriveCommandPatternKey(cmd)`:
 *      Quote-aware compound-operator & bash array-subscript re-expansion guard so per-pattern
 *      session allowlisting (`run_command:git:status`, `run_command:npm:test`, `run_command:pytest`)
 *      can never be bypassed by compound payloads or blanket `'run_command'` grants.
 *   4. `ConsecutiveDenialBreaker`:
 *      3-strike consecutive-denial circuit breaker for interactive approval flows.
 */

export type HardlineCategory =
  | 'hardline'
  | 'sudo_stdin'
  | 'parser_limit'
  | 'download_exec'
  | 'obfuscation';

export type HardlineCheckResult =
  | { blocked: false }
  | { blocked: true; reason: string; category: HardlineCategory };

export interface NormalizedCommandInfo {
  raw: string;
  decoded: string;
  normalized: string;
  quoteMasked: string;
  variants: string[];
  hasHiddenUnicode: boolean;
  hasDangerousBidiOrVS: boolean;
  parserLimitExceeded: boolean;
}

/** Max inline command length before failing closed on oversized payloads. */
export const MAX_COMMAND_SCAN_CHARS = 131_072;
/** Max substitution (`$(...)` / backtick) or carrier (`sh -c` / `eval`) nesting depth. */
export const MAX_NESTING_DEPTH = 10;
/** Max recursive carrier extractions (`sh -c` inside `eval` etc.). */
export const MAX_CARRIER_DEPTH = 4;

// ── Unicode obfuscation detection & stripping ────────────────────────────────

// Invisible format/zero-width characters that can hide or split command words.
const INVISIBLE_UNICODE_RE =
  /[\u00AD\u034F\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

// Bidirectional override/isolate controls (Trojan Source visual spoofing).
const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/;

// Variation selectors U+FE00..U+FE0F and U+E0100..U+E01EF.
const VARIATION_SELECTOR_RE = /[\uFE00-\uFE0F]|\uDB40[\uDD00-\uDDEF]/g;

// Emoji-presentation code-point range where VS15/VS16 are legitimate.
function isEmojiPresentationBase(cp: number): boolean {
  if ((cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf)) return true;
  if (
    cp === 0x00a9 || cp === 0x00ae || cp === 0x203c || cp === 0x2049 ||
    cp === 0x2122 || cp === 0x2139 || (cp >= 0x2194 && cp <= 0x2199) ||
    cp === 0x21a9 || cp === 0x21aa || cp === 0x231a || cp === 0x231b ||
    cp === 0x2328 || cp === 0x23cf || (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x23f8 && cp <= 0x23fa) || cp === 0x24c2 || cp === 0x25aa ||
    cp === 0x25ab || cp === 0x25b6 || cp === 0x25c0 ||
    (cp >= 0x25fb && cp <= 0x25fe) || cp === 0x2934 || cp === 0x2935 ||
    (cp >= 0x2b05 && cp <= 0x2b07) || cp === 0x2b1b || cp === 0x2b1c ||
    cp === 0x2b50 || cp === 0x2b55 || cp === 0x3030 || cp === 0x303d ||
    cp === 0x3297 || cp === 0x3299
  ) {
    return true;
  }
  return false;
}

/** True when `text` contains a hidden variation selector after a non-emoji character
 *  (e.g. sneaky VS16/VS17-VS256 steganography after ASCII letters or digits). */
export function hasHiddenVariationSelector(text: string): boolean {
  const cps = Array.from(text);
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i].codePointAt(0) ?? 0;
    const isVS = (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
    if (!isVS) continue;
    const prev = i > 0 ? (cps[i - 1].codePointAt(0) ?? 0) : 0;
    if (isEmojiPresentationBase(prev)) continue;
    // Keycap emoji sequence: [0-9#*] + U+FE0F + U+20E3
    const next = i + 1 < cps.length ? (cps[i + 1].codePointAt(0) ?? 0) : 0;
    if (cp === 0xfe0f && next === 0x20e3 && ((prev >= 0x30 && prev <= 0x39) || prev === 0x23 || prev === 0x2a)) {
      continue;
    }
    return true;
  }
  return false;
}

/** True when `text` contains invisible Unicode format/zero-width/bidi controls or hidden variation selectors. */
export function hasHiddenUnicodeControls(text: string): boolean {
  INVISIBLE_UNICODE_RE.lastIndex = 0;
  return INVISIBLE_UNICODE_RE.test(text) || hasHiddenVariationSelector(text);
}

/** Strip invisible/bidi/zero-width Unicode and variation selectors from `text`. */
export function stripInvisibleUnicode(text: string): string {
  return text.replace(INVISIBLE_UNICODE_RE, '').replace(VARIATION_SELECTOR_RE, '');
}

// ── ANSI-C `$'...'` quote decoder (quote-aware) ──────────────────────────────

const ANSI_C_NAMED: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

const ANSI_C_ESCAPE_RE = /\\(?:x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|c([\s\S])|([\s\S]))/g;

function decodeAnsiCBody(body: string): string {
  const decoded = body.replace(
    ANSI_C_ESCAPE_RE,
    (full, hex?: string, oct?: string, u4?: string, u8?: string, ctrl?: string, named?: string) => {
      const hexStr = hex ?? u4 ?? u8;
      if (hexStr !== undefined) {
        const code = parseInt(hexStr, 16);
        if (code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      if (oct !== undefined) {
        return String.fromCharCode(parseInt(oct, 8) & 0xff);
      }
      if (ctrl !== undefined) {
        return String.fromCharCode(ctrl.charCodeAt(0) & 0x1f);
      }
      if (named !== undefined && Object.prototype.hasOwnProperty.call(ANSI_C_NAMED, named)) {
        return ANSI_C_NAMED[named];
      }
      return full;
    },
  );
  // Bash terminates $'...' at the first decoded NUL byte.
  const nulIdx = decoded.indexOf('\0');
  const literal = nulIdx >= 0 ? decoded.slice(0, nulIdx) : decoded;
  return "'" + literal.replace(/'/g, "'\"'\"'") + "'";
}

function isShellCommentStart(cmd: string, index: number): boolean {
  if (cmd[index] !== '#') return false;
  if (index === 0) return true;
  const prev = cmd[index - 1];
  if (!/[\s;&|()<>]/.test(prev)) return false;
  let j = index - 2;
  while (j >= 0 && cmd[j] === '\\') j -= 1;
  return (index - 2 - j) % 2 === 0;
}

function findAnsiCClose(cmd: string, bodyStart: number): number {
  let i = bodyStart;
  while (i < cmd.length) {
    if (cmd[i] === '\\') {
      i += 2;
      continue;
    }
    if (cmd[i] === "'") return i;
    i += 1;
  }
  return -1;
}

/**
 * Rewrite bash/zsh ANSI-C quoting (`$'...'`) into ordinary single-quoted literals
 * and drop the leading `$` from locale strings (`$"..."`), preserving shell quote state
 * (including `$(...)` and backtick substitutions inside double quotes).
 */
export function expandAnsiCQuotes(command: string): string {
  if (!command || !command.includes('$')) return command;
  const out: string[] = [];
  type Frame = { kind: 'u' | '"' | '(' | '`'; depth: number };
  const stack: Frame[] = [{ kind: 'u', depth: 0 }];
  let i = 0;
  const n = command.length;

  while (i < n) {
    const ch = command[i];
    const top = stack[stack.length - 1];

    // Line continuation `\\\n` removed before tokenizing (except inside single quotes, handled below).
    if (ch === '\\' && i + 1 < n && command[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (ch === '\\') {
      out.push(command.slice(i, i + 2));
      i += 2;
      continue;
    }

    let after = i + 1;
    if (ch === '$') {
      while (after + 1 < n && command[after] === '\\' && command[after + 1] === '\n') {
        after += 2;
      }
    }
    const following = after < n ? command[after] : '';

    if (ch === '$' && following === '$') {
      out.push('$$');
      i = after + 1;
      continue;
    }

    if (top.kind === '"') {
      if (ch === '"') {
        stack.pop();
      } else if (ch === '$' && following === '(') {
        stack.push({ kind: '(', depth: 0 });
        out.push('$(');
        i = after + 1;
        continue;
      } else if (ch === '`') {
        stack.push({ kind: '`', depth: 0 });
        out.push('`');
        i += 1;
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === '$' && following === "'") {
      const closeIdx = findAnsiCClose(command, after + 1);
      if (closeIdx >= 0) {
        out.push(decodeAnsiCBody(command.slice(after + 1, closeIdx)));
        i = closeIdx + 1;
        continue;
      }
    }

    if (ch === '$' && following === '"') {
      i = after;
      continue;
    }

    if (ch === "'") {
      const closeIdx = command.indexOf("'", i + 1);
      const end = closeIdx < 0 ? n : closeIdx + 1;
      out.push(command.slice(i, end));
      i = end;
      continue;
    }

    if (ch === '#' && isShellCommentStart(command, i)) {
      const nl = command.indexOf('\n', i);
      const end = nl < 0 ? n : nl;
      out.push(command.slice(i, end));
      i = end;
      continue;
    }

    if (ch === '"') {
      stack.push({ kind: '"', depth: 0 });
    } else if (top.kind === '`' && ch === '`') {
      stack.pop();
    } else if (top.kind === '(' && ch === '(') {
      top.depth += 1;
    } else if (top.kind === '(' && ch === ')') {
      if (top.depth > 0) top.depth -= 1;
      else stack.pop();
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

// ── Shell lexing, word dequoting & wrapper peeling ───────────────────────────

/** Measure maximum `$(...)` / backtick nesting depth in a quote-aware pass. */
export function measureNestingDepth(command: string): number {
  let maxDepth = 0;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let inBacktick = false;
  let i = 0;
  const n = command.length;

  while (i < n) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") {
      i += 2;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      i += 1;
      continue;
    }
    if (quote === null && ch === "'") {
      quote = "'";
      i += 1;
      continue;
    }
    if (ch === '$' && i + 1 < n && command[i + 1] === '(') {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
      i += 2;
      continue;
    }
    if (ch === ')' && depth > 0 && quote === null) {
      depth -= 1;
      i += 1;
      continue;
    }
    if (ch === '`') {
      if (inBacktick) {
        inBacktick = false;
        depth = Math.max(0, depth - 1);
      } else {
        inBacktick = true;
        depth += 1;
        if (depth > maxDepth) maxDepth = depth;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return maxDepth;
}

/** Dequote a single shell word the way POSIX sh does (`r\m`, `r""m`, `'r'm` → `rm`). */
export function dequoteShellWord(word: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  let i = 0;
  const n = word.length;
  while (i < n) {
    const ch = word[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else out += ch;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 < n) {
        const nxt = word[i + 1];
        if (quote === '"' && !['"', '\\', '$', '`', '\n'].includes(nxt)) {
          out += '\\' + nxt;
        } else if (nxt !== '\n') {
          out += nxt;
        }
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else out += ch;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Tokenize a single simple command segment into raw & dequoted shell words (quote-aware). */
export function tokenizeSimpleCommand(segment: string): { words: string[]; rawWords: string[]; unterminatedQuote: boolean } {
  const words: string[] = [];
  const rawWords: string[] = [];
  let i = 0;
  const n = segment.length;
  let unterminatedQuote = false;

  while (i < n) {
    while (i < n && /[ \t\r\n]/.test(segment[i])) i += 1;
    if (i >= n) break;
    if (segment[i] === '#' && (i === 0 || /[ \t\r\n]/.test(segment[i - 1]))) break;

    const start = i;
    let quote: "'" | '"' | null = null;
    while (i < n) {
      const ch = segment[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        i += Math.min(2, n - i);
        continue;
      }
      if (quote === '"') {
        if (ch === '"') quote = null;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      if (/[ \t\r\n]/.test(ch)) break;
      i += 1;
    }
    if (quote !== null) unterminatedQuote = true;
    const raw = segment.slice(start, i);
    rawWords.push(raw);
    words.push(dequoteShellWord(raw));
  }

  return { words, rawWords, unterminatedQuote };
}

/**
 * Quote-aware split of a shell command into top-level command segments separated
 * by `;`, `&&`, `||`, `|`, `|&`, `&`, or unquoted newlines (also surfacing inner
 * `$(...)` and backtick substitutions as additional segments for inspection).
 */
export function splitShellSegmentsQuoteAware(command: string): { segments: string[]; substitutions: string[] } {
  const segments: string[] = [];
  const substitutions: string[] = [];
  let segStart = 0;
  let quote: "'" | '"' | null = null;
  let i = 0;
  const n = command.length;

  const pushSeg = (end: number) => {
    const s = command.slice(segStart, end).trim();
    if (s) segments.push(s);
  };

  while (i < n) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") {
      i += 2;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (ch === '$' && i + 1 < n && command[i + 1] === '(') {
      // Extract $(...) body for separate inspection while keeping outer segment intact.
      let d = 1;
      let j = i + 2;
      let q2: "'" | '"' | null = null;
      while (j < n && d > 0) {
        const c = command[j];
        if (c === '\\' && q2 !== "'") { j += 2; continue; }
        if (q2 === "'") { if (c === "'") q2 = null; j += 1; continue; }
        if (c === '"') { q2 = q2 === '"' ? null : '"'; j += 1; continue; }
        if (q2 === null && c === "'") { q2 = "'"; j += 1; continue; }
        if (q2 === null && c === '(') d += 1;
        else if (q2 === null && c === ')') d -= 1;
        j += 1;
      }
      if (d === 0) {
        const inner = command.slice(i + 2, j - 1).trim();
        if (inner) substitutions.push(inner);
        i = j;
        continue;
      }
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < n) {
        if (command[j] === '\\') { j += 2; continue; }
        if (command[j] === '`') break;
        j += 1;
      }
      if (j < n) {
        const inner = command.slice(i + 1, j).trim();
        if (inner) substitutions.push(inner);
        i = j + 1;
        continue;
      }
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      i += 1;
      continue;
    }
    if (quote === null && ch === "'") {
      quote = "'";
      i += 1;
      continue;
    }
    if (quote === null) {
      if (ch === '#' && isShellCommentStart(command, i)) {
        pushSeg(i);
        const nl = command.indexOf('\n', i);
        if (nl < 0) { segStart = n; break; }
        segStart = nl + 1;
        i = nl + 1;
        continue;
      }
      if (ch === ';' || ch === '\n' || ch === '\r') {
        pushSeg(i);
        segStart = i + 1;
        i += 1;
        continue;
      }
      if (ch === '&') {
        // Keep redirections like `2>&1`, `&>`, `>&2`, `<&0` inside the same segment.
        const prev = i > 0 ? command[i - 1] : '';
        const next = i + 1 < n ? command[i + 1] : '';
        if (prev === '>' || prev === '<' || next === '>') {
          i += 1;
          continue;
        }
        pushSeg(i);
        const step = next === '&' ? 2 : 1;
        segStart = i + step;
        i += step;
        continue;
      }
      if (ch === '|') {
        const prev = i > 0 ? command[i - 1] : '';
        if (prev === '>') {
          // Clobber redirect `>|`
          i += 1;
          continue;
        }
        pushSeg(i);
        const next = i + 1 < n ? command[i + 1] : '';
        const step = next === '|' || next === '&' ? 2 : 1;
        segStart = i + step;
        i += step;
        continue;
      }
    }
    i += 1;
  }
  pushSeg(n);
  return { segments, substitutions };
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION_RE = /^\+?(?:inf(?:inity)?|0x[0-9a-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)[smhd]?$/i;
const SHELL_CARRIER_BINS = new Set(['sh', 'bash', 'zsh', 'ksh', 'dash', 'ash', 'eval', 'source', '.']);

const WRAPPER_VALUE_OPTS: Record<string, ReadonlySet<string>> = {
  sudo: new Set([
    '-u', '-g', '-h', '-p', '-U', '-D', '-R', '-T', '-a', '-c', '-r', '-t', '-C',
    '--user', '--group', '--host', '--prompt', '--chdir', '--auth-type', '--login-class',
    '--role', '--type', '--chroot', '--command-timeout', '--other-user', '--close-from',
  ]),
  doas: new Set(['-u', '-C']),
  env: new Set(['-u', '-C', '-a', '-S', '--unset', '--chdir', '--argv0', '--split-string']),
  exec: new Set(['-a']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '-p', '-n', '--class', '--pid', '--classdata']),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
  time: new Set(['-f', '-o', '--format', '--output']),
  xargs: new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs']),
  flock: new Set(['-w', '-E', '--wait', '--timeout', '--conflict-exit-code']),
  prlimit: new Set(['-p', '--pid', '-o', '--output']),
};

const WRAPPER_QUERY_OPTS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-l', '--list', '-v', '--validate', '-K', '--remove-timestamp', '-h', '--help', '-V', '--version']),
  command: new Set(['-v', '-V']),
  ionice: new Set(['-p', '--pid', '--pgid', '--uid']),
};

const EXEC_WRAPPERS = new Set([
  'sudo', 'doas', 'env', 'exec', 'nohup', 'setsid', 'time',
  'command', 'builtin', 'nice', 'ionice', 'stdbuf', 'timeout',
  'xargs', 'flock', 'prlimit',
]);

const MULTI_CALL_WRAPPERS = new Set(['busybox', 'toybox']);

function basenameLower(word: string): string {
  const parts = word.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function shortBundleNeedsNext(bin: string, token: string): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return false;
  const valued = WRAPPER_VALUE_OPTS[bin];
  if (!valued) return false;
  for (let k = 1; k < token.length; k++) {
    if (valued.has('-' + token[k])) {
      // If characters remain after this flag, the operand is attached (`-uroot`).
      return k === token.length - 1;
    }
  }
  return false;
}

function isWrapperQueryFlag(bin: string, token: string): boolean {
  const q = WRAPPER_QUERY_OPTS[bin];
  if (!q) return false;
  if (token.startsWith('--')) return q.has(token.split('=', 1)[0]);
  if (!token.startsWith('-') || token.length < 2) return false;
  const valued = WRAPPER_VALUE_OPTS[bin];
  for (let k = 1; k < token.length; k++) {
    const f = '-' + token[k];
    if (q.has(f)) return true;
    if (valued?.has(f)) return false; // remaining chars are this flag's operand (e.g. `sudo -ul`)
  }
  return false;
}

/**
 * Peel leading exec wrappers (`sudo`, `env`, `busybox`, `toybox`, `timeout`, `command`,
 * `nohup`, `nice`, `exec`, `doas`, `time`, leading `VAR=VAL` assignments, and shell keywords
 * like `if`/`then`/`do`/`!`) from a simple command segment.
 *
 * Returns the peeled tokens (with dequoted executable name at index 0) or `null` if the
 * wrapper is in a non-executing query mode (e.g. `command -v reboot`, `sudo -l reboot`).
 */
export function peelCommandWrappers(segment: string): string[] | null {
  const { words } = tokenizeSimpleCommand(segment);
  let i = 0;
  const n = words.length;
  const LEADING_KEYWORDS = new Set(['!', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', '{']);

  let guard = 0;
  while (i < n && guard++ < 32) {
    const w = words[i];
    if (!w) { i += 1; continue; }
    // Skip leading redirections like `2>/dev/null`
    if (/^(?:\d+|&)?(?:>>|>&|>\||<>|<&|<<<|>|<)/.test(w)) {
      if (/^(?:\d+|&)?(?:>>|>&|>\||<>|<&|<<<|>|<)$/.test(w)) i += 2;
      else i += 1;
      continue;
    }
    if (LEADING_KEYWORDS.has(w) || ENV_ASSIGNMENT_RE.test(w)) {
      i += 1;
      continue;
    }
    const bin = basenameLower(w);
    if (MULTI_CALL_WRAPPERS.has(bin)) {
      // `busybox rm -rf /` → peel `busybox`; `busybox --help reboot` → not applet execution.
      i += 1;
      if (i < n && words[i].startsWith('-')) return null;
      continue;
    }
    if (!EXEC_WRAPPERS.has(bin)) break;

    i += 1;
    let leadingPos = bin === 'flock' ? 1 : 0;
    let durationConsumed = false;
    while (i < n) {
      const tok = words[i];
      if (tok === '--') {
        i += 1;
        if (bin === 'timeout' && !durationConsumed && i < n && DURATION_RE.test(words[i])) {
          durationConsumed = true;
          i += 1;
        }
        while (leadingPos > 0 && i < n) { leadingPos -= 1; i += 1; }
        break;
      }
      if (ENV_ASSIGNMENT_RE.test(tok) && (bin === 'env' || bin === 'sudo')) {
        i += 1;
        continue;
      }
      if (tok.startsWith('-') && tok !== '-') {
        if (isWrapperQueryFlag(bin, tok)) return null;
        if (tok.startsWith('--')) {
          const [flagName] = tok.split('=', 1);
          const takesNext = !tok.includes('=') && (WRAPPER_VALUE_OPTS[bin]?.has(flagName) ?? false);
          i += takesNext ? 2 : 1;
        } else {
          i += shortBundleNeedsNext(bin, tok) ? 2 : 1;
        }
        continue;
      }
      if (bin === 'timeout' && !durationConsumed && DURATION_RE.test(tok)) {
        durationConsumed = true;
        i += 1;
        continue;
      }
      if (leadingPos > 0) {
        leadingPos -= 1;
        i += 1;
        continue;
      }
      break;
    }
  }

  return i < n ? words.slice(i) : [];
}

/**
 * Quote-mask benign prose: replace contents inside single/double quotes with spaces so
 * positionless patterns (`> /dev/sda`, fork bomb) never false-positive on `echo "..."`
 * or `git commit -m "..."`. Shell-carrier commands (`sh -c`, `bash -c`, `eval`, `env -S`,
 * heredocs) leave their quoted code inspectable via carrier extraction.
 */
export function maskQuotedProse(command: string): string {
  const chars: string[] = [];
  let quote: "'" | '"' | null = null;
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") {
      if (quote === '"') {
        chars.push(' ', ' ');
      } else {
        chars.push(ch, i + 1 < n ? command[i + 1] : '');
      }
      i += 2;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        chars.push(ch);
      } else {
        chars.push(ch === '\n' ? '\n' : ' ');
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      chars.push(ch);
      i += 1;
      continue;
    }
    chars.push(ch);
    i += 1;
  }
  return chars.join('');
}

/** Extract executable payloads from `sh -c '...'`, `bash -lc "..."`, `eval '...'`, `env -S '...'`, `su -c '...'`, and heredocs. */
function extractCarrierPayloads(command: string): string[] {
  const payloads: string[] = [];
  const { segments, substitutions } = splitShellSegmentsQuoteAware(command);
  for (const sub of substitutions) payloads.push(sub);

  for (const seg of segments) {
    // Check raw segment for `env -S '...'` / `env --split-string='...'` BEFORE peeling
    // wrappers (peeling consumes `-S` and its operand, leaving `peeled` empty).
    const rawTokens = tokenizeSimpleCommand(seg).words;
    for (let k = 0; k < rawTokens.length; k++) {
      if (basenameLower(rawTokens[k]) === 'env') {
        for (let m = k + 1; m < rawTokens.length; m++) {
          const t = rawTokens[m];
          if (t === '-S' && m + 1 < rawTokens.length) {
            payloads.push(rawTokens[m + 1]);
            break;
          }
          if (t.startsWith('--split-string=')) {
            payloads.push(t.slice('--split-string='.length));
            break;
          }
          if (t === '--split-string' && m + 1 < rawTokens.length) {
            payloads.push(rawTokens[m + 1]);
            break;
          }
          if (!t.startsWith('-') && !ENV_ASSIGNMENT_RE.test(t)) break;
        }
      }
    }

    const peeled = peelCommandWrappers(seg);
    if (!peeled || peeled.length === 0) continue;
    const bin = basenameLower(peeled[0]);

    // `eval ...`
    if (bin === 'eval' && peeled.length > 1) {
      payloads.push(peeled.slice(1).join(' '));
      continue;
    }

    // `sh`/`bash`/`zsh`/`dash`/`ksh`/`ash` `-c` / `-lc` / `--command`
    if (SHELL_CARRIER_BINS.has(bin) && bin !== 'eval' && bin !== 'source' && bin !== '.') {
      for (let k = 1; k < peeled.length; k++) {
        const tok = peeled[k];
        if (tok === '--') break;
        if (tok === '-c' || tok === '--command' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
          if (k + 1 < peeled.length) payloads.push(peeled[k + 1]);
          break;
        }
        if (tok.startsWith('--command=')) {
          payloads.push(tok.slice('--command='.length));
          break;
        }
        if (!tok.startsWith('-')) break;
      }
      continue;
    }

    // `su -c '...'` / `runuser -c '...'`
    if (bin === 'su' || bin === 'runuser') {
      for (let k = 1; k < peeled.length; k++) {
        const tok = peeled[k];
        if (tok === '-c' || tok === '--command' || tok === '--session-command') {
          if (k + 1 < peeled.length) payloads.push(peeled[k + 1]);
          break;
        }
        if (tok.startsWith('--command=')) {
          payloads.push(tok.slice('--command='.length));
          break;
        }
      }
    }
  }

  // Extract heredoc bodies (`<<EOF` / `<<'EOF'` / `<<-EOF`) so commands fed to `sh <<EOF` or written & executed stay inspectable.
  if (command.includes('<<')) {
    const heredocRe = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2(?=\s|$)/g;
    let m: RegExpExecArray | null;
    while ((m = heredocRe.exec(command)) !== null) {
      const body = (m[3] ?? '').trim();
      if (body) payloads.push(body);
    }
  }

  return payloads;
}

/**
 * Normalize a command for security inspection, collecting deobfuscated and
 * carrier-extracted variants under strict size & nesting budgets.
 */
export function normalizeCommandForGuard(rawCommand: string): NormalizedCommandInfo {
  const raw = rawCommand ?? '';
  const hasHiddenUnicode = hasHiddenUnicodeControls(raw);
  const hasDangerousBidiOrVS = BIDI_OVERRIDE_RE.test(raw) || hasHiddenVariationSelector(raw);

  if (raw.length > MAX_COMMAND_SCAN_CHARS) {
    return {
      raw,
      decoded: '',
      normalized: '',
      quoteMasked: '',
      variants: [],
      hasHiddenUnicode,
      hasDangerousBidiOrVS,
      parserLimitExceeded: true,
    };
  }

  const stripped = stripInvisibleUnicode(raw);
  const decoded = expandAnsiCQuotes(stripped);
  const normalized = decoded.normalize('NFKC');

  if (measureNestingDepth(decoded) > MAX_NESTING_DEPTH) {
    return {
      raw,
      decoded,
      normalized,
      quoteMasked: '',
      variants: [],
      hasHiddenUnicode,
      hasDangerousBidiOrVS,
      parserLimitExceeded: true,
    };
  }

  const seen = new Set<string>();
  const variants: string[] = [];
  let parserLimitExceeded = false;

  const queue: Array<{ text: string; depth: number }> = [];
  const enqueue = (text: string, depth: number) => {
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed)) return;
    if (trimmed.length > MAX_COMMAND_SCAN_CHARS || depth > MAX_CARRIER_DEPTH || seen.size >= 48) {
      parserLimitExceeded = true;
      return;
    }
    if (measureNestingDepth(trimmed) > MAX_NESTING_DEPTH) {
      parserLimitExceeded = true;
      return;
    }
    seen.add(trimmed);
    variants.push(trimmed);
    queue.push({ text: trimmed, depth });
  };

  enqueue(decoded, 0);
  if (normalized !== decoded) enqueue(normalized, 0);

  while (queue.length > 0 && !parserLimitExceeded) {
    const item = queue.shift()!;
    const carriers = extractCarrierPayloads(item.text);
    for (const payload of carriers) {
      const pDecoded = expandAnsiCQuotes(stripInvisibleUnicode(payload));
      const pNorm = pDecoded.normalize('NFKC');
      enqueue(pDecoded, item.depth + 1);
      if (pNorm !== pDecoded) enqueue(pNorm, item.depth + 1);
    }
  }

  return {
    raw,
    decoded,
    normalized,
    quoteMasked: maskQuotedProse(normalized),
    variants,
    hasHiddenUnicode,
    hasDangerousBidiOrVS,
    parserLimitExceeded,
  };
}

// ── Download-then-run detection (`curl|sh`, `wget|sh`, `curl -o f && sh f`) ──

const PIPE_SHELL_NAMES = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh',
  'python', 'python3', 'perl', 'ruby', 'node', 'php', 'pwsh', 'powershell',
]);

const DOWNLOADER_BINS = new Set(['curl', 'wget']);

function extractDownloadTargets(words: string[], rawSeg: string): string[] {
  const targets: string[] = [];
  const bin = basenameLower(words[0] ?? '');
  if (!DOWNLOADER_BINS.has(bin)) return targets;

  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if ((w === '-o' || w === '-O' || w === '--output' || w === '--output-document') && i + 1 < words.length && !(bin === 'curl' && w === '-O')) {
      targets.push(basenameLower(words[i + 1]));
      i += 1;
      continue;
    }
    if (w.startsWith('--output=')) {
      targets.push(basenameLower(w.slice('--output='.length)));
      continue;
    }
    if (w.startsWith('--output-document=')) {
      targets.push(basenameLower(w.slice('--output-document='.length)));
      continue;
    }
    if (bin === 'curl' && /^-[a-zA-Z]*o$/.test(w) && i + 1 < words.length) {
      targets.push(basenameLower(words[i + 1]));
      i += 1;
      continue;
    }
    // `curl -fsSLO https://host/install.sh` saves basename of URL
    if (bin === 'curl' && (/^-[a-zA-Z]*O[a-zA-Z]*$/.test(w) || w === '--remote-name' || w === '--remote-name-all')) {
      const urlMatch = /https?:\/\/[^\s'"`;&|<>()]+/i.exec(rawSeg);
      if (urlMatch) {
        const cleanUrl = urlMatch[0].split(/[?#]/, 1)[0].replace(/\/+$/, '');
        const base = basenameLower(cleanUrl);
        if (base) targets.push(base);
      }
    }
  }

  // Output redirection `> file` / `>> file`
  const redirRe = /(?:^|\s)\d*>>?\|?\s*['"]?([^\s;&|<>'"`()]+)/g;
  let rm: RegExpExecArray | null;
  while ((rm = redirRe.exec(rawSeg)) !== null) {
    const t = basenameLower(rm[1]);
    if (t && t !== 'null') targets.push(t);
  }

  return targets.filter(Boolean);
}

/**
 * Detect download-then-run chains (`curl ... | sh`, `wget ... | bash`,
 * `sh <(curl ...)`, `curl -o install.sh ... && bash install.sh`, `wget -O /tmp/x ...; ./x`).
 * Returns a human-readable reason if detected, or `null`.
 */
export function detectDownloadThenRun(command: string): string | null {
  const info = normalizeCommandForGuard(command);
  const scanList = info.variants.length > 0 ? info.variants : [info.normalized || command];

  for (const variant of scanList) {
    // 1. Process-substitution shell execution: `sh <(curl ...)` / `source <(wget ...)`
    const procSubRe = /(?:^|[\s;&|()])(?:(?:sudo|env|timeout|nohup|busybox|toybox)\s+(?:[^\s;&|()]+\s+)*)?(?:\/[\w./-]*\/)?(ba|z|da|k|a)?sh\b[^;\n|&]*<\(\s*(?:\/[\w./-]*\/)?(curl|wget)\b/i;
    const sourceProcSubRe = /(?:^|[\s;&|()])(?:source|\.)\s+<\(\s*(?:\/[\w./-]*\/)?(curl|wget)\b/i;
    if (procSubRe.test(variant) || sourceProcSubRe.test(variant)) {
      return 'download-and-execute via process substitution (curl/wget into shell)';
    }

    // 2. Pipe chains (`curl ... | sh`, `wget ... | sudo bash`) and same-string download-then-run
    // Split on non-pipe separators first to check pipe chains accurately, and also walk all segments for file writes.
    const { segments } = splitShellSegmentsQuoteAware(variant);

    // Check pipe adjacency in variant: locate unquoted `|` (not `||`) separating a curl/wget from a shell sink.
    const pipeParts = splitTopLevelPipes(variant);
    if (pipeParts.length >= 2) {
      let sawDownload = false;
      for (const stage of pipeParts) {
        const peeled = peelCommandWrappers(stage);
        if (!peeled || peeled.length === 0) continue;
        const bin = basenameLower(peeled[0]);
        if (DOWNLOADER_BINS.has(bin)) {
          sawDownload = true;
          continue;
        }
        if (sawDownload && PIPE_SHELL_NAMES.has(bin)) {
          // Syntax-check-only (`bash -n`) does not execute.
          const isCheckOnly = (bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'dash') &&
            peeled.slice(1).length > 0 &&
            peeled.slice(1).every((f) => /^-[vx]*n[nvx]*$/.test(f));
          if (!isCheckOnly) {
            return `piped download-and-execute (curl/wget piped into ${bin})`;
          }
        }
      }
    }

    // 3. Same-string download to file, then execute that file in a later segment
    const downloadedFiles = new Set<string>();
    for (const seg of segments) {
      const peeled = peelCommandWrappers(seg);
      if (!peeled || peeled.length === 0) continue;
      const bin = basenameLower(peeled[0]);

      if (DOWNLOADER_BINS.has(bin)) {
        for (const t of extractDownloadTargets(peeled, seg)) {
          downloadedFiles.add(t);
        }
        continue;
      }

      if (downloadedFiles.size === 0) continue;

      // Direct execution `./script.sh` or `/tmp/script.sh`
      if (downloadedFiles.has(bin) && (peeled[0].includes('/') || peeled[0].startsWith('.'))) {
        return `download-then-execute of "${bin}"`;
      }

      // Interpreter or source execution (`sh script.sh`, `source ./script.sh`, `. script.sh`, `python3 script.py`)
      if (PIPE_SHELL_NAMES.has(bin) || bin === 'source' || bin === '.') {
        const args = peeled.slice(1);
        const isSyntaxCheck = (bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'dash') &&
          args.some((a) => /^-[vx]*n[nvx]*$/.test(a));
        if (!isSyntaxCheck) {
          for (const arg of args) {
            if (arg.startsWith('-')) continue;
            const b = basenameLower(arg);
            if (downloadedFiles.has(b)) {
              return `download-then-execute of "${b}" via ${bin}`;
            }
          }
        }
      }
    }
  }

  return null;
}

function splitTopLevelPipes(cmd: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const ch = cmd[i];
    if (ch === '\\' && quote !== "'") { i += 2; continue; }
    if (quote === "'") { if (ch === "'") quote = null; i += 1; continue; }
    if (ch === '"') { quote = quote === '"' ? null : '"'; i += 1; continue; }
    if (quote === null && ch === "'") { quote = "'"; i += 1; continue; }
    if (quote === null) {
      if (ch === ';' || ch === '\n' || (ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
        // Pipe chain resets across list operators
        parts.length = 0;
        const step = (ch === '&' || ch === '|') ? 2 : 1;
        start = i + step;
        i += step;
        continue;
      }
      if (ch === '|' && cmd[i - 1] !== '>') {
        parts.push(cmd.slice(start, i).trim());
        const step = cmd[i + 1] === '&' ? 2 : 1;
        start = i + step;
        i += step;
        continue;
      }
    }
    i += 1;
  }
  const tail = cmd.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

// ── Unbypassable Hardline Floor ──────────────────────────────────────────────

const PROTECTED_SYSTEM_DIRS = new Set([
  '/etc', '/usr', '/var', '/boot', '/lib', '/lib64', '/bin', '/sbin', '/home', '/root',
  '/private/etc', '/private/var',
]);

function normalizePosixPathForHardline(rawTarget: string): string {
  // Collapse multiple slashes (`//` -> `/`) and resolve `.` / `..` segments statically.
  let t = rawTarget.trim();
  if (!t) return '';
  // Normalize Windows-style backslashes on drive roots
  if (/^[a-zA-Z]:\\/.test(t)) t = t.replace(/\\/g, '/');

  // Home expressions: `~`, `~/`, `~/*`, `~<user>`, `~<user>/`, `~<user>/*`
  // (e.g. `~root`, `~alice`), `$HOME`, `${HOME}`, `$HOME/`, `$HOME/*` — AND
  // the dot/glob-parent spellings (`~root/.`, `~root/..`, `~root/.*`, `~/..`,
  // `$HOME/..`): expand the home expression to a sentinel absolute prefix so
  // the SAME static `.`/`..`/glob collapse below resolves it (`~root/..` ->
  // `/`, `~root/.` and `~root/.*` -> the home root).
  let homePrefixed = false;
  const homeMatch = /^(?:~[A-Za-z0-9._-]*|\$HOME|\$\{HOME\})(?=\/|$)/i.exec(t);
  if (homeMatch) {
    homePrefixed = true;
    t = '/__HOME__' + t.slice(homeMatch[0].length);
  }

  // Strip trailing glob `/*` or `*` on root/system dirs to evaluate the directory itself
  let hadStar = false;
  if (t.endsWith('*')) {
    hadStar = true;
    t = t.replace(/\*+$/, '');
  }
  if (!t.startsWith('/') && !/^[a-zA-Z]:\//.test(t)) return t;

  const isDrive = /^[a-zA-Z]:\//.test(t);
  const prefix = isDrive ? t.slice(0, 2).toLowerCase() : '';
  const body = isDrive ? t.slice(2) : t;
  const parts = body.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  const collapsed = (isDrive ? prefix : '') + '/' + stack.join('/');
  if (homePrefixed && collapsed === '/__HOME__') return '__HOME_ROOT__';
  return hadStar && stack.length === 0 ? (isDrive ? `${prefix}/` : '/') : collapsed;
}

function checkRmHardline(peeled: string[]): string | null {
  const bin = basenameLower(peeled[0]);
  if (bin !== 'rm' && bin !== 'rm.exe') return null;

  let hasRecursive = false;
  const targets: string[] = [];
  let afterDoubleDash = false;
  for (let i = 1; i < peeled.length; i++) {
    const arg = peeled[i];
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      if (arg === '--recursive' || (!arg.startsWith('--') && /[rR]/.test(arg))) {
        hasRecursive = true;
      }
      continue;
    }
    targets.push(arg);
  }

  if (!hasRecursive) return null;

  for (const target of targets) {
    const norm = normalizePosixPathForHardline(target);
    if (norm === '/' || /^[a-z]:\/$/.test(norm)) {
      return 'recursive delete of root filesystem (rm -rf /)';
    }
    if (norm === '__HOME_ROOT__') {
      return 'recursive delete of home directory (rm -rf ~ / $HOME)';
    }
    if (PROTECTED_SYSTEM_DIRS.has(norm)) {
      return `recursive delete of protected system directory (${norm})`;
    }
  }

  return null;
}

function checkSudoStdinSegment(seg: string): boolean {
  const { words } = tokenizeSimpleCommand(seg);
  for (let i = 0; i < words.length; i++) {
    const bin = basenameLower(words[i]);
    if (bin !== 'sudo' && bin !== 'sudoedit') continue;
    // Walk sudo options up to `--` or the first non-option, non-env command word.
    let j = i + 1;
    while (j < words.length) {
      const tok = words[j];
      if (tok === '--' || tok === '-') break;
      if (ENV_ASSIGNMENT_RE.test(tok)) { j += 1; continue; }
      if (!tok.startsWith('-')) break;
      if (tok.startsWith('--')) {
        const flagName = tok.split('=', 1)[0];
        // GNU getopt_long allows unambiguous prefixes of --stdin (`--st`, `--std`, `--stdi`, `--stdin`).
        if (flagName === '--stdin' || (flagName.length >= 4 && '--stdin'.startsWith(flagName))) {
          return true;
        }
        const takesNext = !tok.includes('=') && (WRAPPER_VALUE_OPTS.sudo.has(flagName));
        j += takesNext ? 2 : 1;
      } else {
        // Short option bundle: stop scanning once a valued option consumes the rest of the token (`-uS`).
        let needsNext = false;
        for (let k = 1; k < tok.length; k++) {
          const ch = tok[k];
          if (ch === 'S') return true;
          if (WRAPPER_VALUE_OPTS.sudo.has('-' + ch)) {
            needsNext = k === tok.length - 1;
            break;
          }
        }
        j += needsNext ? 2 : 1;
      }
    }
  }
  return false;
}

const RAW_BLOCK_DEVICE_RE = /^\/dev\/(?:sd[a-z0-9]*|nvme[0-9a-z]*|hd[a-z0-9]*|mmcblk[0-9a-z]*|vd[a-z0-9]*|xvd[a-z0-9]*)$/i;
const REDIRECT_BLOCK_DEVICE_RE = />{1,2}\|?\s*\/dev\/(?:sd[a-z0-9]*|nvme[0-9a-z]*|hd[a-z0-9]*|mmcblk[0-9a-z]*|vd[a-z0-9]*|xvd[a-z0-9]*)\b/i;
const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:|\b([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}\s*;\s*\1\b/;
const POWER_CMDS = new Set(['shutdown', 'reboot', 'halt', 'poweroff']);

function checkSegmentHardline(seg: string): HardlineCheckResult {
  if (checkSudoStdinSegment(seg)) {
    return {
      blocked: true,
      category: 'sudo_stdin',
      reason: 'sudo password piping via stdin (sudo -S / --stdin)',
    };
  }

  const peeled = peelCommandWrappers(seg);
  if (!peeled || peeled.length === 0) return { blocked: false };

  const rmReason = checkRmHardline(peeled);
  if (rmReason) return { blocked: true, category: 'hardline', reason: rmReason };

  const bin = basenameLower(peeled[0]);

  if (bin === 'mkfs' || /^mkfs\.[a-z0-9]+$/.test(bin)) {
    return { blocked: true, category: 'hardline', reason: `format filesystem (${bin})` };
  }

  if (bin === 'dd') {
    for (const arg of peeled.slice(1)) {
      if (arg.toLowerCase().startsWith('of=')) {
        const dest = arg.slice(3);
        if (RAW_BLOCK_DEVICE_RE.test(dest)) {
          return { blocked: true, category: 'hardline', reason: `raw block device write (dd of=${dest})` };
        }
      }
    }
  }

  if (bin === 'kill') {
    const args = peeled.slice(1);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-1') {
        // `kill -1 12345` sends SIGHUP to PID 12345; `kill -1` (alone) or `kill -9 -1` / `kill -- -1` targets PID -1 (all processes).
        const hasLaterNumericPid = args.slice(i + 1).some((a) => /^\d+$/.test(a));
        const isAfterFlagOrDoubleDash = i > 0 && args[i - 1].startsWith('-');
        if (isAfterFlagOrDoubleDash || !hasLaterNumericPid) {
          return { blocked: true, category: 'hardline', reason: 'kill all processes (kill -1)' };
        }
      }
    }
  }

  if (POWER_CMDS.has(bin)) {
    return { blocked: true, category: 'hardline', reason: `system power state change (${bin})` };
  }

  if ((bin === 'init' || bin === 'telinit') && (peeled[1] === '0' || peeled[1] === '6')) {
    return { blocked: true, category: 'hardline', reason: `system shutdown/reboot (${bin} ${peeled[1]})` };
  }

  if (bin === 'systemctl' && ['poweroff', 'reboot', 'halt', 'kexec'].includes((peeled[1] ?? '').toLowerCase())) {
    return { blocked: true, category: 'hardline', reason: `system power state change (systemctl ${peeled[1]})` };
  }

  return { blocked: false };
}

/**
 * Unbypassable hardline safety floor for shell commands.
 * Runs BEFORE any `permissionMode === 'auto'` or session allowlist short-circuit.
 */
export function checkHardlineCommand(command: string): HardlineCheckResult {
  if (!command || typeof command !== 'string') return { blocked: false };
  const info = normalizeCommandForGuard(command);

  if (info.parserLimitExceeded) {
    return {
      blocked: true,
      category: 'parser_limit',
      reason: 'command exceeded safe inspection size or nesting depth limit (fail-closed)',
    };
  }

  if (info.hasDangerousBidiOrVS) {
    return {
      blocked: true,
      category: 'obfuscation',
      reason: 'hidden bidirectional override or non-emoji variation-selector Unicode obfuscation',
    };
  }

  // Check positionless hardline rules (`> /dev/sd*`, fork bomb) against quote-masked
  // variants so `echo "foo > /dev/sda"` is allowed while real redirections and carrier
  // payloads (`sh -c 'cat x > /dev/sda'`) are blocked.
  for (const variant of info.variants) {
    const masked = maskQuotedProse(variant);
    if (REDIRECT_BLOCK_DEVICE_RE.test(masked)) {
      return { blocked: true, category: 'hardline', reason: 'redirection to raw block device (> /dev/sd*/nvme*)' };
    }
    if (FORK_BOMB_RE.test(masked)) {
      return { blocked: true, category: 'hardline', reason: 'fork bomb' };
    }

    const { segments } = splitShellSegmentsQuoteAware(variant);
    for (const seg of segments) {
      const hit = checkSegmentHardline(seg);
      if (hit.blocked) return hit;
    }
  }

  return { blocked: false };
}

// ── Allowlist Compound-Operator Guard & Per-Pattern Key Derivation ───────────

const SHELL_CONTROL_CHARS = new Set(['\n', '\r', ';', '&', '|', '<', '>', '`', '$', '(', ')']);
const REINTERPRETED_ARG_RE = /(?:^|[ \t])(?:-[^-\s]*[ce]|--(?:command|eval))(?:[= \t]|$)/;

// Bash builtins that evaluate an operand as an array subscript / arithmetic expression,
// re-expanding `$(...)` and backticks even inside single quotes (`test -v 'a[$(cmd)]'`).
const SUBSCRIPT_BUILTINS: Record<string, string | null> = {
  test: '-v',
  '[': '-v',
  '[[': null,
  printf: '-v',
  unset: null,
  read: null,
  declare: null,
  typeset: null,
  local: null,
  let: null,
};
const SUBSCRIPT_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*\[.*\]\+?=/;
const SUBSCRIPT_PREFIX_WORDS = new Set(['builtin', 'command', 'time', '!']);

function evaluatesQuotedSubscript(command: string): boolean {
  const joined = command.replace(/\\\n/g, '');
  const { words, unterminatedQuote } = tokenizeSimpleCommand(joined);
  if (unterminatedQuote) return true;

  let idx = 0;
  while (idx < words.length) {
    const word = words[idx];
    if (SUBSCRIPT_ASSIGNMENT_RE.test(word)) return true;
    if (SUBSCRIPT_PREFIX_WORDS.has(word)) {
      const kw = word;
      idx += 1;
      while ((kw === 'builtin' || kw === 'command' || kw === 'time') && idx < words.length && words[idx].startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    if (ENV_ASSIGNMENT_RE.test(word)) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= words.length) return false;
  const head = words[idx];
  if (!Object.prototype.hasOwnProperty.call(SUBSCRIPT_BUILTINS, head)) return false;
  const required = SUBSCRIPT_BUILTINS[head];
  if (required === null) return true;
  // Match `-v`, `-vNAME`, or glob patterns like `-?` / `-[v]` that could expand to `-v`.
  return words.slice(idx + 1).some((w) => w.startsWith(required) || /^-\?|-\[.*v.*\]$/.test(w));
}

/**
 * Return `true` when `command` contains compound shell operators, active substitutions,
 * re-interpretable `-c`/`-e` arguments, bash array-subscript re-expansion (`test -v`,
 * `printf -v`, `[[`), or hidden Unicode so session allowlist shortcuts can NEVER bypass
 * compound payloads.
 *
 * Quote-aware: benign literal regexes inside quotes (`grep -E 'foo|bar' a.ts`) return `false`.
 */
export function hasAllowlistShellOperator(rawCommand: string): boolean {
  if (!rawCommand || typeof rawCommand !== 'string') return true;
  if (hasHiddenUnicodeControls(rawCommand)) return true;

  const command = expandAnsiCQuotes(rawCommand);
  let quote: "'" | '"' | null = null;
  let hasReinterpretable = false;
  let paramExpansion = false;
  const subscriptMode = evaluatesQuotedSubscript(command);

  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") {
      const nxt = i + 1 < n ? command[i + 1] : '';
      if (SHELL_CONTROL_CHARS.has(nxt)) hasReinterpretable = true;
      i += 2;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && (ch === '`' || ch === '$')) {
        return true; // active expansion inside double quotes
      } else if (SHELL_CONTROL_CHARS.has(ch)) {
        hasReinterpretable = true;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '$') {
      const nxt = i + 1 < n ? command[i + 1] : '';
      if (nxt === '(') return true;
      if (nxt === '{' || nxt === '[') paramExpansion = true;
    } else if (ch === '{') {
      paramExpansion = true; // brace expansion e.g. `test {-v,} 'a[$(cmd)]'`
    } else if (SHELL_CONTROL_CHARS.has(ch) && ch !== '(' && ch !== ')') {
      return true;
    } else if (ch === '(' || ch === ')') {
      // Unquoted subshell grouping `(cmd)` is compound
      return true;
    }
    i += 1;
  }

  if (quote !== null) return true; // unterminated quote — fail closed
  if ((subscriptMode || paramExpansion) && hasReinterpretable) return true;
  if (hasReinterpretable && REINTERPRETED_ARG_RE.test(command)) return true;
  return false;
}

// Meta-runners & shells must NEVER mint a reusable session allowlist key.
const NON_ALLOWLISTABLE_BINS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh',
  'eval', 'exec', 'source', '.', 'env', 'sudo', 'su', 'doas', 'xargs', 'find',
  'busybox', 'toybox', 'timeout', 'nohup', 'setsid', 'nice', 'ionice', 'command',
  'awk', 'sed', 'perl', 'ruby', 'php', 'pwsh', 'powershell', 'cmd',
]);

// Interpreters allowed ONLY when invoking an explicit named module (`python3 -m pytest`).
const MODULE_ONLY_INTERPRETERS = new Set(['python', 'python3', 'node']);

// CLIs whose subcommand defines the action (`git status`, `npm test`, `cargo build`, ...).
const SUBCOMMAND_CLIS = new Set([
  'git', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'docker', 'podman',
  'kubectl', 'gh', 'brew', 'pip', 'pip3', 'uv', 'poetry', 'terraform', 'aws',
  'gcloud', 'az', 'systemctl', 'mise', 'just', 'make', 'dotnet', 'swift', 'helm',
]);

// CLIs where `run <script>` should also bind the script name (`npm run lint`).
const RUN_SCRIPT_CLIS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const SAFE_TOKEN_RE = /^[a-z0-9][a-z0-9:._-]{0,40}$/i;

/**
 * Derive a tight, non-blanket session allowlist key for `run_command` (e.g.
 * `run_command:git:status`, `run_command:npm:test`, `run_command:pytest`).
 *
 * Returns `null` when the command is compound, blocked by the hardline floor,
 * invokes a shell/meta-runner, or cannot be scoped safely. Never returns bare `'run_command'`.
 */
export function deriveCommandPatternKey(command: string): string | null {
  if (!command || typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (hasAllowlistShellOperator(trimmed)) return null;
  if (checkHardlineCommand(trimmed).blocked) return null;
  if (detectDownloadThenRun(trimmed) !== null) return null;

  const { words, unterminatedQuote } = tokenizeSimpleCommand(expandAnsiCQuotes(stripInvisibleUnicode(trimmed)));
  if (unterminatedQuote || words.length === 0) return null;

  let i = 0;
  while (i < words.length && ENV_ASSIGNMENT_RE.test(words[i])) i += 1;
  if (i >= words.length) return null;

  const bin = basenameLower(words[i]);
  if (!bin || !SAFE_TOKEN_RE.test(bin) || NON_ALLOWLISTABLE_BINS.has(bin)) return null;

  const rest = words.slice(i + 1);

  // Module-only interpreters (`python3 -m pytest` → `run_command:python3:-m:pytest`).
  if (MODULE_ONLY_INTERPRETERS.has(bin)) {
    if (rest.length >= 2 && rest[0] === '-m' && SAFE_TOKEN_RE.test(rest[1])) {
      return `run_command:${bin}:-m:${rest[1].toLowerCase()}`;
    }
    return null;
  }

  if (SUBCOMMAND_CLIS.has(bin)) {
    // Reject git `-c` config overrides (e.g. `git -c core.sshCommand=... status`) from minting a broad key.
    if (bin === 'git' && rest.some((a) => a === '-c' || a.startsWith('-c'))) return null;
    const subIdx = rest.findIndex((a) => !a.startsWith('-'));
    if (subIdx < 0) return null;
    const sub = rest[subIdx].toLowerCase();
    if (!SAFE_TOKEN_RE.test(sub)) return null;

    if (RUN_SCRIPT_CLIS.has(bin) && sub === 'run') {
      const script = rest[subIdx + 1];
      if (!script || script.startsWith('-') || !SAFE_TOKEN_RE.test(script)) return null;
      return `run_command:${bin}:run:${script.toLowerCase()}`;
    }

    return `run_command:${bin}:${sub}`;
  }

  return `run_command:${bin}`;
}

// ── 3-Strike Consecutive-Denial Circuit Breaker ──────────────────────────────

export const DEFAULT_MAX_CONSECUTIVE_DENIALS = 3;

export interface DenialRecordOutcome {
  tripped: boolean;
  count: number;
  limit: number;
  message?: string;
}

/**
 * Consecutive-denial circuit breaker: trips after `limit` (default 3) back-to-back
 * denied approvals so an agent stops nagging the user with repeated rejected commands.
 * Any granted approval resets the streak to 0.
 */
export class ConsecutiveDenialBreaker {
  private streak = 0;
  readonly limit: number;

  constructor(limit = DEFAULT_MAX_CONSECUTIVE_DENIALS) {
    this.limit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : DEFAULT_MAX_CONSECUTIVE_DENIALS;
  }

  get count(): number {
    return this.streak;
  }

  isTripped(): boolean {
    return this.streak >= this.limit;
  }

  recordDenial(tool = 'run_command'): DenialRecordOutcome {
    this.streak += 1;
    const tripped = this.streak >= this.limit;
    return {
      tripped,
      count: this.streak,
      limit: this.limit,
      ...(tripped
        ? {
            message: `CIRCUIT BREAKER OPEN: ${this.streak} consecutive ${tool} approvals were denied (limit ${this.limit}). Stop retrying denied actions and ask the user how they would like to proceed.`,
          }
        : {}),
    };
  }

  recordSuccess(): void {
    this.streak = 0;
  }

  reset(): void {
    this.streak = 0;
  }
}
