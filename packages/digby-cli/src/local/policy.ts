/**
 * The user's command POLICY for local mode: an unbypassable hardline safety floor,
 * quote-aware obfuscation normalizer, and allowlist/denylist checked before spawning.
 *
 * Zero runtime npm dependencies (pure TypeScript / Node stdlib only).
 *
 * Pattern syntax: a glob over the whole (trimmed) command — `*` = any run of
 * characters, `?` = one — or `re:<regex>` for a JavaScript regular expression.
 * Evaluation order:
 *   1. Unconditional hardline floor (`checkHardlineCommand`): blocks catastrophic
 *      commands (`rm -rf /`, system root dirs, `mkfs*`, `dd of=/dev/sd*`/`nvme*`,
 *      `> /dev/sd*`, fork bombs, `kill -1`, `shutdown`/`reboot`/`halt`, `sudo -S`,
 *      hidden bidi/variation-selector obfuscation, oversized/deeply-nested payloads)
 *      across raw, ANSI-C decoded, invisible-Unicode-stripped, wrapper-peeled, and
 *      extracted `sh -c`/`bash -c`/`eval`/heredoc variants — even if `--no-default-deny`
 *      or a broad allowlist is passed.
 *   2. User / default deny patterns: checked across whole command, quote-aware segments,
 *      and deobfuscated/wrapper-peeled variants (plus download-then-run chains when
 *      default deny is active).
 *   3. Optional allowlist: every segment must match an allow pattern and compound
 *      substitution/re-expansion tricks (`$(...)`, backticks, double-quoted `$`,
 *      `test -v 'a[$(...)]'`, `printf -v`, `[[`) are rejected.
 */

export interface CommandPolicy {
  allow: string[];
  deny: string[];
}

export const DEFAULT_DENY: readonly string[] = [
  'sudo *', 'sudo', 'su *', 'doas *',
  'rm -rf /', 'rm -rf /*', 'rm -rf ~', 'rm -rf ~/*', 'rm -fr /', 'rm -fr /*',
  'git push --force*', 'git push -f*', 'git push * --force*', 'git push * -f',
  'mkfs*', 'dd * of=/dev/*', 'shutdown*', 'reboot*', 'halt', 'poweroff',
  're:(curl|wget)\\b[^|]*\\|\\s*(sudo\\s+)?(ba|z|da)?sh\\b',
  're::\\(\\)\\s*\\{\\s*:\\|:&\\s*\\};:',
];

export type HardlineCategory = 'hardline' | 'sudo_stdin' | 'parser_limit' | 'obfuscation';
export type HardlineVerdict =
  | { blocked: false }
  | { blocked: true; reason: string; category: HardlineCategory };

export const MAX_COMMAND_SCAN_CHARS = 131_072;
export const MAX_NESTING_DEPTH = 10;
const MAX_CARRIER_DEPTH = 4;

// ── Unicode & ANSI-C obfuscation normalizer ──────────────────────────────────

const INVISIBLE_UNICODE_RE =
  /[\u00AD\u034F\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;
const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/;
const VARIATION_SELECTOR_RE = /[\uFE00-\uFE0F]|\uDB40[\uDD00-\uDDEF]/g;

function isEmojiPresentationBase(cp: number): boolean {
  if ((cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf)) return true;
  return (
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
  );
}

export function hasHiddenVariationSelector(text: string): boolean {
  const cps = Array.from(text);
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i].codePointAt(0) ?? 0;
    const isVS = (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
    if (!isVS) continue;
    const prev = i > 0 ? (cps[i - 1].codePointAt(0) ?? 0) : 0;
    if (isEmojiPresentationBase(prev)) continue;
    const next = i + 1 < cps.length ? (cps[i + 1].codePointAt(0) ?? 0) : 0;
    if (cp === 0xfe0f && next === 0x20e3 && ((prev >= 0x30 && prev <= 0x39) || prev === 0x23 || prev === 0x2a)) {
      continue;
    }
    return true;
  }
  return false;
}

export function hasHiddenUnicodeControls(text: string): boolean {
  INVISIBLE_UNICODE_RE.lastIndex = 0;
  return INVISIBLE_UNICODE_RE.test(text) || hasHiddenVariationSelector(text);
}

export function stripInvisibleUnicode(text: string): string {
  return text.replace(INVISIBLE_UNICODE_RE, '').replace(VARIATION_SELECTOR_RE, '');
}

const ANSI_C_NAMED: Record<string, string> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t',
  v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?',
};
const ANSI_C_ESCAPE_RE = /\\(?:x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|c([\s\S])|([\s\S]))/g;

function decodeAnsiCBody(body: string): string {
  const decoded = body.replace(
    ANSI_C_ESCAPE_RE,
    (full, hex?: string, oct?: string, u4?: string, u8?: string, ctrl?: string, named?: string) => {
      const hexStr = hex ?? u4 ?? u8;
      if (hexStr !== undefined) {
        const code = parseInt(hexStr, 16);
        if (code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
        return full;
      }
      if (oct !== undefined) return String.fromCharCode(parseInt(oct, 8) & 0xff);
      if (ctrl !== undefined) return String.fromCharCode(ctrl.charCodeAt(0) & 0x1f);
      if (named !== undefined && Object.prototype.hasOwnProperty.call(ANSI_C_NAMED, named)) return ANSI_C_NAMED[named];
      return full;
    },
  );
  const nulIdx = decoded.indexOf('\0');
  const literal = nulIdx >= 0 ? decoded.slice(0, nulIdx) : decoded;
  return "'" + literal.replace(/'/g, "'\"'\"'") + "'";
}

function isCommentStart(cmd: string, idx: number): boolean {
  if (cmd[idx] !== '#') return false;
  if (idx === 0) return true;
  if (!/[\s;&|()<>]/.test(cmd[idx - 1])) return false;
  let j = idx - 2;
  while (j >= 0 && cmd[j] === '\\') j -= 1;
  return (idx - 2 - j) % 2 === 0;
}

export function expandAnsiCQuotes(command: string): string {
  if (!command || !command.includes('$')) return command;
  const out: string[] = [];
  const stack: Array<{ kind: 'u' | '"' | '(' | '`'; depth: number }> = [{ kind: 'u', depth: 0 }];
  let i = 0;
  const n = command.length;

  while (i < n) {
    const ch = command[i];
    const top = stack[stack.length - 1];
    if (ch === '\\' && i + 1 < n && command[i + 1] === '\n') { i += 2; continue; }
    if (ch === '\\') { out.push(command.slice(i, i + 2)); i += 2; continue; }
    let after = i + 1;
    if (ch === '$') {
      while (after + 1 < n && command[after] === '\\' && command[after + 1] === '\n') after += 2;
    }
    const following = after < n ? command[after] : '';
    if (ch === '$' && following === '$') { out.push('$$'); i = after + 1; continue; }
    if (top.kind === '"') {
      if (ch === '"') stack.pop();
      else if (ch === '$' && following === '(') { stack.push({ kind: '(', depth: 0 }); out.push('$('); i = after + 1; continue; }
      else if (ch === '`') { stack.push({ kind: '`', depth: 0 }); out.push('`'); i += 1; continue; }
      out.push(ch); i += 1; continue;
    }
    if (ch === '$' && following === "'") {
      let j = after + 1;
      while (j < n) {
        if (command[j] === '\\') { j += 2; continue; }
        if (command[j] === "'") break;
        j += 1;
      }
      if (j < n) {
        out.push(decodeAnsiCBody(command.slice(after + 1, j)));
        i = j + 1;
        continue;
      }
    }
    if (ch === '$' && following === '"') { i = after; continue; }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? n : end + 1;
      out.push(command.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '#' && isCommentStart(command, i)) {
      const nl = command.indexOf('\n', i);
      const stop = nl < 0 ? n : nl;
      out.push(command.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '"') stack.push({ kind: '"', depth: 0 });
    else if (top.kind === '`' && ch === '`') stack.pop();
    else if (top.kind === '(' && ch === '(') top.depth += 1;
    else if (top.kind === '(' && ch === ')') { if (top.depth > 0) top.depth -= 1; else stack.pop(); }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function measureNestingDepth(command: string): number {
  let maxDepth = 0;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let inBt = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") { i += 1; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (ch === '"') { quote = quote === '"' ? null : '"'; continue; }
    if (quote === null && ch === "'") { quote = "'"; continue; }
    if (ch === '$' && command[i + 1] === '(') { depth += 1; if (depth > maxDepth) maxDepth = depth; i += 1; continue; }
    if (ch === ')' && depth > 0 && quote === null) { depth -= 1; continue; }
    if (ch === '`') {
      if (inBt) { inBt = false; depth = Math.max(0, depth - 1); }
      else { inBt = true; depth += 1; if (depth > maxDepth) maxDepth = depth; }
    }
  }
  return maxDepth;
}

function dequoteWord(word: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (quote === "'") { if (ch === "'") quote = null; else out += ch; continue; }
    if (ch === '\\') {
      if (i + 1 < word.length) {
        const nxt = word[i + 1];
        if (quote === '"' && !['"', '\\', '$', '`', '\n'].includes(nxt)) out += '\\' + nxt;
        else if (nxt !== '\n') out += nxt;
        i += 1;
      }
      continue;
    }
    if (quote === '"') { if (ch === '"') quote = null; else out += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    out += ch;
  }
  return out;
}

function tokenizeSimple(segment: string): { words: string[]; unterminatedQuote: boolean } {
  const words: string[] = [];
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
      if (quote === "'") { if (ch === "'") quote = null; i += 1; continue; }
      if (ch === '\\') { i += Math.min(2, n - i); continue; }
      if (quote === '"') { if (ch === '"') quote = null; i += 1; continue; }
      if (ch === "'" || ch === '"') { quote = ch; i += 1; continue; }
      if (/[ \t\r\n]/.test(ch)) break;
      i += 1;
    }
    if (quote !== null) unterminatedQuote = true;
    words.push(dequoteWord(segment.slice(start, i)));
  }
  return { words, unterminatedQuote };
}

function splitQuoteAware(command: string): { segments: string[]; substitutions: string[] } {
  const segments: string[] = [];
  const substitutions: string[] = [];
  let segStart = 0;
  let quote: "'" | '"' | null = null;
  let i = 0;
  const n = command.length;
  const push = (end: number) => {
    const s = command.slice(segStart, end).trim();
    if (s) segments.push(s);
  };
  while (i < n) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") { i += 2; continue; }
    if (quote === "'") { if (ch === "'") quote = null; i += 1; continue; }
    if (ch === '$' && command[i + 1] === '(') {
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
    if (ch === '"') { quote = quote === '"' ? null : '"'; i += 1; continue; }
    if (quote === null && ch === "'") { quote = "'"; i += 1; continue; }
    if (quote === null) {
      if (ch === '#' && isCommentStart(command, i)) {
        push(i);
        const nl = command.indexOf('\n', i);
        if (nl < 0) { segStart = n; break; }
        segStart = nl + 1; i = nl + 1; continue;
      }
      if (ch === ';' || ch === '\n' || ch === '\r') { push(i); segStart = i + 1; i += 1; continue; }
      if (ch === '&') {
        const prev = i > 0 ? command[i - 1] : '';
        const next = command[i + 1] ?? '';
        if (prev === '>' || prev === '<' || next === '>') { i += 1; continue; }
        push(i);
        const step = next === '&' ? 2 : 1;
        segStart = i + step; i += step; continue;
      }
      if (ch === '|') {
        if (i > 0 && command[i - 1] === '>') { i += 1; continue; }
        push(i);
        const next = command[i + 1] ?? '';
        const step = next === '|' || next === '&' ? 2 : 1;
        segStart = i + step; i += step; continue;
      }
    }
    i += 1;
  }
  push(n);
  return { segments, substitutions };
}

export function maskQuotedProse(command: string): string {
  const out: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") {
      out.push(quote === '"' ? '  ' : command.slice(i, i + 2));
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) { quote = null; out.push(ch); }
      else out.push(ch === '\n' ? '\n' : ' ');
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out.push(ch); continue; }
    out.push(ch);
  }
  return out.join('');
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION_RE = /^\+?(?:inf(?:inity)?|0x[0-9a-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)[smhd]?$/i;
const WRAPPER_VALUE_OPTS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-u', '-g', '-h', '-p', '-U', '-D', '-R', '-T', '-a', '-c', '-r', '-t', '-C', '--user', '--group', '--host', '--prompt', '--chdir', '--close-from']),
  doas: new Set(['-u', '-C']),
  env: new Set(['-u', '-C', '-a', '-S', '--unset', '--chdir', '--argv0', '--split-string']),
  exec: new Set(['-a']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '-p', '-n', '--class', '--pid', '--classdata']),
  stdbuf: new Set(['-i', '-o', '-e']),
  time: new Set(['-f', '-o']),
  xargs: new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s']),
  flock: new Set(['-w', '-E', '--wait', '--timeout']),
};
const WRAPPER_QUERY_OPTS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-l', '--list', '-v', '--validate', '-K', '--remove-timestamp', '-h', '--help', '-V', '--version']),
  command: new Set(['-v', '-V']),
  ionice: new Set(['-p', '--pid', '--pgid', '--uid']),
};
const EXEC_WRAPPERS = new Set(['sudo', 'doas', 'env', 'exec', 'nohup', 'setsid', 'time', 'command', 'builtin', 'nice', 'ionice', 'stdbuf', 'timeout', 'xargs', 'flock']);
const MULTI_CALL = new Set(['busybox', 'toybox']);
const SHELL_CARRIERS = new Set(['sh', 'bash', 'zsh', 'ksh', 'dash', 'ash']);

function baseLower(word: string): string {
  const parts = word.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function peelWrapperSteps(segment: string): string[][] {
  const { words } = tokenizeSimple(segment);
  const steps: string[][] = [];
  let i = 0;
  const n = words.length;
  const LEAD = new Set(['!', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', '{']);
  let guard = 0;
  while (i < n && guard++ < 32) {
    const w = words[i];
    if (!w) { i += 1; continue; }
    if (/^(?:\d+|&)?(?:>>|>&|>\||<>|<&|<<<|>|<)/.test(w)) {
      i += /^(?:\d+|&)?(?:>>|>&|>\||<>|<&|<<<|>|<)$/.test(w) ? 2 : 1;
      continue;
    }
    if (LEAD.has(w) || ENV_ASSIGN_RE.test(w)) { i += 1; continue; }
    const bin = baseLower(w);
    if (MULTI_CALL.has(bin)) {
      i += 1;
      if (i < n && words[i].startsWith('-')) return steps;
      if (i < n) steps.push(words.slice(i));
      continue;
    }
    if (!EXEC_WRAPPERS.has(bin)) break;
    i += 1;
    let leadPos = bin === 'flock' ? 1 : 0;
    let durDone = false;
    while (i < n) {
      const tok = words[i];
      if (tok === '--') {
        i += 1;
        if (bin === 'timeout' && !durDone && i < n && DURATION_RE.test(words[i])) { durDone = true; i += 1; }
        while (leadPos > 0 && i < n) { leadPos -= 1; i += 1; }
        break;
      }
      if (ENV_ASSIGN_RE.test(tok) && (bin === 'env' || bin === 'sudo')) { i += 1; continue; }
      if (tok.startsWith('-') && tok !== '-') {
        const q = WRAPPER_QUERY_OPTS[bin];
        if (q) {
          if (tok.startsWith('--') && q.has(tok.split('=', 1)[0])) return steps;
          if (!tok.startsWith('--')) {
            const val = WRAPPER_VALUE_OPTS[bin];
            for (let k = 1; k < tok.length; k++) {
              if (q.has('-' + tok[k])) return steps;
              if (val?.has('-' + tok[k])) break;
            }
          }
        }
        if (tok.startsWith('--')) {
          const [flag] = tok.split('=', 1);
          i += !tok.includes('=') && (WRAPPER_VALUE_OPTS[bin]?.has(flag) ?? false) ? 2 : 1;
        } else {
          const val = WRAPPER_VALUE_OPTS[bin];
          let needsNext = false;
          if (val) {
            for (let k = 1; k < tok.length; k++) {
              if (val.has('-' + tok[k])) { needsNext = k === tok.length - 1; break; }
            }
          }
          i += needsNext ? 2 : 1;
        }
        continue;
      }
      if (bin === 'timeout' && !durDone && DURATION_RE.test(tok)) { durDone = true; i += 1; continue; }
      if (leadPos > 0) { leadPos -= 1; i += 1; continue; }
      break;
    }
    if (i < n) steps.push(words.slice(i));
  }
  return steps;
}

export function peelCommandWrappers(segment: string): string[] | null {
  const { words } = tokenizeSimple(segment);
  let i = 0;
  const n = words.length;
  const LEAD = new Set(['!', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', '{']);
  let guard = 0;
  while (i < n && guard++ < 32) {
    const w = words[i];
    if (!w) { i += 1; continue; }
    if (/^(?:\d+|&)?(?:>>|>&|>\||<>|<&|<<<|>|<)/.test(w)) {
      i += /^(?:\d+|&)?(?:>>|>&|>\||<>|<&|<<<|>|<)$/.test(w) ? 2 : 1;
      continue;
    }
    if (LEAD.has(w) || ENV_ASSIGN_RE.test(w)) { i += 1; continue; }
    const bin = baseLower(w);
    if (MULTI_CALL.has(bin)) {
      i += 1;
      if (i < n && words[i].startsWith('-')) return null;
      continue;
    }
    if (!EXEC_WRAPPERS.has(bin)) break;
    i += 1;
    let leadPos = bin === 'flock' ? 1 : 0;
    let durDone = false;
    while (i < n) {
      const tok = words[i];
      if (tok === '--') {
        i += 1;
        if (bin === 'timeout' && !durDone && i < n && DURATION_RE.test(words[i])) { durDone = true; i += 1; }
        while (leadPos > 0 && i < n) { leadPos -= 1; i += 1; }
        break;
      }
      if (ENV_ASSIGN_RE.test(tok) && (bin === 'env' || bin === 'sudo')) { i += 1; continue; }
      if (tok.startsWith('-') && tok !== '-') {
        const q = WRAPPER_QUERY_OPTS[bin];
        if (q) {
          if (tok.startsWith('--') && q.has(tok.split('=', 1)[0])) return null;
          if (!tok.startsWith('--')) {
            const val = WRAPPER_VALUE_OPTS[bin];
            for (let k = 1; k < tok.length; k++) {
              if (q.has('-' + tok[k])) return null;
              if (val?.has('-' + tok[k])) break;
            }
          }
        }
        if (tok.startsWith('--')) {
          const [flag] = tok.split('=', 1);
          i += !tok.includes('=') && (WRAPPER_VALUE_OPTS[bin]?.has(flag) ?? false) ? 2 : 1;
        } else {
          const val = WRAPPER_VALUE_OPTS[bin];
          let needsNext = false;
          if (val) {
            for (let k = 1; k < tok.length; k++) {
              if (val.has('-' + tok[k])) { needsNext = k === tok.length - 1; break; }
            }
          }
          i += needsNext ? 2 : 1;
        }
        continue;
      }
      if (bin === 'timeout' && !durDone && DURATION_RE.test(tok)) { durDone = true; i += 1; continue; }
      if (leadPos > 0) { leadPos -= 1; i += 1; continue; }
      break;
    }
  }
  return i < n ? words.slice(i) : [];
}

function extractCarriers(command: string): string[] {
  const payloads: string[] = [];
  const { segments, substitutions } = splitQuoteAware(command);
  for (const s of substitutions) payloads.push(s);
  for (const seg of segments) {
    const rawWords = tokenizeSimple(seg).words;
    for (let k = 0; k < rawWords.length; k++) {
      if (baseLower(rawWords[k]) === 'env') {
        for (let m = k + 1; m < rawWords.length; m++) {
          const t = rawWords[m];
          if ((t === '-S' || t === '--split-string') && m + 1 < rawWords.length) { payloads.push(rawWords[m + 1]); break; }
          if (t.startsWith('--split-string=')) { payloads.push(t.slice('--split-string='.length)); break; }
          if (!t.startsWith('-') && !ENV_ASSIGN_RE.test(t)) break;
        }
      }
    }
    const peeled = peelCommandWrappers(seg);
    if (!peeled || !peeled.length) continue;
    const bin = baseLower(peeled[0]);
    if (bin === 'eval' && peeled.length > 1) { payloads.push(peeled.slice(1).join(' ')); continue; }
    if (SHELL_CARRIERS.has(bin)) {
      for (let k = 1; k < peeled.length; k++) {
        const t = peeled[k];
        if (t === '--') break;
        if (t === '-c' || t === '--command' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t)) {
          if (k + 1 < peeled.length) payloads.push(peeled[k + 1]);
          break;
        }
        if (t.startsWith('--command=')) { payloads.push(t.slice('--command='.length)); break; }
        if (!t.startsWith('-')) break;
      }
    }
  }
  if (command.includes('<<')) {
    const re = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2(?=\s|$)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(command)) !== null) {
      const body = (m[3] ?? '').trim();
      if (body) payloads.push(body);
    }
  }
  return payloads;
}

function collectVariants(command: string): { variants: string[]; limitExceeded: boolean; dangerousBidiOrVS: boolean } {
  const dangerousBidiOrVS = BIDI_OVERRIDE_RE.test(command) || hasHiddenVariationSelector(command);
  if (command.length > MAX_COMMAND_SCAN_CHARS) {
    return { variants: [], limitExceeded: true, dangerousBidiOrVS };
  }
  const stripped = stripInvisibleUnicode(command);
  const decoded = expandAnsiCQuotes(stripped);
  const norm = decoded.normalize('NFKC');
  if (measureNestingDepth(decoded) > MAX_NESTING_DEPTH) {
    return { variants: [], limitExceeded: true, dangerousBidiOrVS };
  }

  const seen = new Set<string>();
  const variants: string[] = [];
  const queue: Array<{ text: string; depth: number }> = [];
  let limitExceeded = false;

  const enqueue = (t: string, depth: number) => {
    const s = t.trim();
    if (!s || seen.has(s)) return;
    if (s.length > MAX_COMMAND_SCAN_CHARS || depth > MAX_CARRIER_DEPTH || seen.size >= 48 || measureNestingDepth(s) > MAX_NESTING_DEPTH) {
      limitExceeded = true;
      return;
    }
    seen.add(s);
    variants.push(s);
    queue.push({ text: s, depth });
  };

  enqueue(decoded, 0);
  if (norm !== decoded) enqueue(norm, 0);
  while (queue.length > 0 && !limitExceeded) {
    const item = queue.shift()!;
    for (const p of extractCarriers(item.text)) {
      const pd = expandAnsiCQuotes(stripInvisibleUnicode(p));
      const pn = pd.normalize('NFKC');
      enqueue(pd, item.depth + 1);
      if (pn !== pd) enqueue(pn, item.depth + 1);
    }
  }
  return { variants, limitExceeded, dangerousBidiOrVS };
}

// ── Unbypassable hardline floor ──────────────────────────────────────────────

const PROTECTED_SYSTEM_DIRS = new Set([
  '/etc', '/usr', '/var', '/boot', '/lib', '/lib64', '/bin', '/sbin', '/home', '/root',
  '/private/etc', '/private/var',
]);
const RAW_BLOCK_RE = /^\/dev\/(?:sd[a-z0-9]*|nvme[0-9a-z]*|hd[a-z0-9]*|mmcblk[0-9a-z]*|vd[a-z0-9]*|xvd[a-z0-9]*)$/i;
const REDIR_BLOCK_RE = />{1,2}\|?\s*\/dev\/(?:sd[a-z0-9]*|nvme[0-9a-z]*|hd[a-z0-9]*|mmcblk[0-9a-z]*|vd[a-z0-9]*|xvd[a-z0-9]*)\b/i;
const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:|\b([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}\s*;\s*\1\b/;
const POWER_CMDS = new Set(['shutdown', 'reboot', 'halt', 'poweroff']);

function normalizeTargetPath(rawTarget: string): string {
  let t = rawTarget.trim();
  if (!t) return '';
  if (/^[a-zA-Z]:\\/.test(t)) t = t.replace(/\\/g, '/');
  // Home expressions: `~`, `~/`, `~/*`, `~<user>`, `~<user>/`, `~<user>/*` (e.g.
  // `~root`, `~alice`), `$HOME`, `${HOME}`, `$HOME/`, `$HOME/*` — AND the
  // dot/glob-parent spellings (`~root/.`, `~root/..`, `~root/.*`, `~/..`,
  // `$HOME/..`): expand the home expression to a sentinel absolute prefix so
  // the SAME static `.`/`..`/glob collapse below resolves it (`~root/..` ->
  // `/`, `~root/.` and `~root/.*` -> the home root).
  let homePrefixed = false;
  const homeMatch = /^(?:~[A-Za-z0-9._-]*|\$HOME|\$\{HOME\})(?=\/|$)/i.exec(t);
  if (homeMatch) {
    homePrefixed = true;
    t = '/__HOME__' + t.slice(homeMatch[0].length);
  }
  let hadStar = false;
  if (t.endsWith('*')) { hadStar = true; t = t.replace(/\*+$/, ''); }
  if (!t.startsWith('/') && !/^[a-zA-Z]:\//.test(t)) return t;
  const isDrive = /^[a-zA-Z]:\//.test(t);
  const prefix = isDrive ? t.slice(0, 2).toLowerCase() : '';
  const parts = (isDrive ? t.slice(2) : t).split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  const collapsed = (isDrive ? prefix : '') + '/' + stack.join('/');
  if (homePrefixed && collapsed === '/__HOME__') return '__HOME_ROOT__';
  return hadStar && stack.length === 0 ? (isDrive ? `${prefix}/` : '/') : collapsed;
}

function hasSudoStdin(seg: string): boolean {
  const { words } = tokenizeSimple(seg);
  for (let i = 0; i < words.length; i++) {
    const bin = baseLower(words[i]);
    if (bin !== 'sudo' && bin !== 'sudoedit') continue;
    let j = i + 1;
    while (j < words.length) {
      const tok = words[j];
      if (tok === '--' || tok === '-') break;
      if (ENV_ASSIGN_RE.test(tok)) { j += 1; continue; }
      if (!tok.startsWith('-')) break;
      if (tok.startsWith('--')) {
        const flagName = tok.split('=', 1)[0];
        if (flagName === '--stdin' || (flagName.length >= 4 && '--stdin'.startsWith(flagName))) return true;
        j += !tok.includes('=') && WRAPPER_VALUE_OPTS.sudo.has(flagName) ? 2 : 1;
      } else {
        let needsNext = false;
        for (let k = 1; k < tok.length; k++) {
          if (tok[k] === 'S') return true;
          if (WRAPPER_VALUE_OPTS.sudo.has('-' + tok[k])) { needsNext = k === tok.length - 1; break; }
        }
        j += needsNext ? 2 : 1;
      }
    }
  }
  return false;
}

export function checkHardlineCommand(command: string): HardlineVerdict {
  if (!command || typeof command !== 'string') return { blocked: false };
  const { variants, limitExceeded, dangerousBidiOrVS } = collectVariants(command);
  if (limitExceeded) {
    return { blocked: true, category: 'parser_limit', reason: 'command exceeded safe inspection size or nesting limit' };
  }
  if (dangerousBidiOrVS) {
    return { blocked: true, category: 'obfuscation', reason: 'hidden bidirectional override or variation-selector obfuscation' };
  }

  for (const variant of variants) {
    const masked = maskQuotedProse(variant);
    if (REDIR_BLOCK_RE.test(masked)) {
      return { blocked: true, category: 'hardline', reason: 'redirection to raw block device' };
    }
    if (FORK_BOMB_RE.test(masked)) {
      return { blocked: true, category: 'hardline', reason: 'fork bomb' };
    }
    const { segments } = splitQuoteAware(variant);
    for (const seg of segments) {
      if (hasSudoStdin(seg)) {
        return { blocked: true, category: 'sudo_stdin', reason: 'sudo password piping via stdin (sudo -S/--stdin)' };
      }
      const peeled = peelCommandWrappers(seg);
      if (!peeled || !peeled.length) continue;
      const bin = baseLower(peeled[0]);

      if (bin === 'rm' || bin === 'rm.exe') {
        let rec = false;
        let afterDd = false;
        const targets: string[] = [];
        for (const arg of peeled.slice(1)) {
          if (!afterDd && arg === '--') { afterDd = true; continue; }
          if (!afterDd && arg.startsWith('-') && arg !== '-') {
            if (arg === '--recursive' || (!arg.startsWith('--') && /[rR]/.test(arg))) rec = true;
            continue;
          }
          targets.push(arg);
        }
        if (rec) {
          for (const target of targets) {
            const norm = normalizeTargetPath(target);
            if (norm === '/' || /^[a-z]:\/$/.test(norm)) {
              return { blocked: true, category: 'hardline', reason: 'recursive delete of root filesystem' };
            }
            if (norm === '__HOME_ROOT__') {
              return { blocked: true, category: 'hardline', reason: 'recursive delete of home directory' };
            }
            if (PROTECTED_SYSTEM_DIRS.has(norm)) {
              return { blocked: true, category: 'hardline', reason: `recursive delete of protected system directory (${norm})` };
            }
          }
        }
      }

      if (bin === 'mkfs' || /^mkfs\.[a-z0-9]+$/.test(bin)) {
        return { blocked: true, category: 'hardline', reason: `format filesystem (${bin})` };
      }
      if (bin === 'dd') {
        for (const arg of peeled.slice(1)) {
          if (arg.toLowerCase().startsWith('of=') && RAW_BLOCK_RE.test(arg.slice(3))) {
            return { blocked: true, category: 'hardline', reason: `raw block device write (${arg})` };
          }
        }
      }
      if (bin === 'kill') {
        const args = peeled.slice(1);
        for (let k = 0; k < args.length; k++) {
          if (args[k] === '-1') {
            const hasLaterPid = args.slice(k + 1).some((a) => /^\d+$/.test(a));
            const afterFlag = k > 0 && args[k - 1].startsWith('-');
            if (afterFlag || !hasLaterPid) {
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
    }
  }
  return { blocked: false };
}

// ── Compound-operator guard for allowlists ───────────────────────────────────

const SHELL_CONTROL_CHARS = new Set(['\n', '\r', ';', '&', '|', '<', '>', '`', '$', '(', ')']);
const REINTERPRETED_ARG_RE = /(?:^|[ \t])(?:-[^-\s]*[ce]|--(?:command|eval))(?:[= \t]|$)/;
const SUBSCRIPT_BUILTINS: Record<string, string | null> = {
  test: '-v', '[': '-v', '[[': null, printf: '-v',
  unset: null, read: null, declare: null, typeset: null, local: null, let: null,
};
const SUBSCRIPT_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*\[.*\]\+?=/;
const SUBSCRIPT_PREFIX = new Set(['builtin', 'command', 'time', '!']);

function evaluatesQuotedSubscript(command: string): boolean {
  const { words, unterminatedQuote } = tokenizeSimple(command.replace(/\\\n/g, ''));
  if (unterminatedQuote) return true;
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (SUBSCRIPT_ASSIGN_RE.test(w)) return true;
    if (SUBSCRIPT_PREFIX.has(w)) {
      const kw = w;
      i += 1;
      while ((kw === 'builtin' || kw === 'command' || kw === 'time') && i < words.length && words[i].startsWith('-')) i += 1;
      continue;
    }
    if (ENV_ASSIGN_RE.test(w)) { i += 1; continue; }
    break;
  }
  if (i >= words.length) return false;
  const head = words[i];
  if (!Object.prototype.hasOwnProperty.call(SUBSCRIPT_BUILTINS, head)) return false;
  const req = SUBSCRIPT_BUILTINS[head];
  return req === null || words.slice(i + 1).some((w) => w.startsWith(req) || /^-\?|-\[.*v.*\]$/.test(w));
}

export function hasAllowlistShellOperator(rawCommand: string): boolean {
  if (!rawCommand || hasHiddenUnicodeControls(rawCommand)) return true;
  const command = expandAnsiCQuotes(rawCommand);
  let quote: "'" | '"' | null = null;
  let hasReinterp = false;
  let paramExp = false;
  const subscriptMode = evaluatesQuotedSubscript(command);
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") {
      if (SHELL_CONTROL_CHARS.has(command[i + 1] ?? '')) hasReinterp = true;
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (quote === '"' && (ch === '`' || ch === '$')) return true;
      else if (SHELL_CONTROL_CHARS.has(ch)) hasReinterp = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '$') {
      const nxt = command[i + 1] ?? '';
      if (nxt === '(') return true;
      if (nxt === '{' || nxt === '[') paramExp = true;
    } else if (ch === '{') {
      paramExp = true;
    } else if (SHELL_CONTROL_CHARS.has(ch)) {
      return true;
    }
  }
  if (quote !== null) return true;
  if ((subscriptMode || paramExp) && hasReinterp) return true;
  return hasReinterp && REINTERPRETED_ARG_RE.test(command);
}

// ── Pattern compilation & policy checking ────────────────────────────────────

export function compilePattern(p: string): RegExp {
  if (p.startsWith('re:')) return new RegExp(p.slice(3));
  const escaped = p.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/** Validate patterns up front (a bad regex is a usage error, not a silent allow). */
export function validatePatterns(patterns: string[]): string | null {
  for (const p of patterns) {
    try { compilePattern(p); } catch (err: any) { return `invalid pattern "${p}": ${err?.message ?? err}`; }
  }
  return null;
}

export function splitSegments(command: string): string[] {
  return command.split(/&&|\|\||;|\||\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export type PolicyVerdict = { ok: true } | { ok: false; reason: string };

export function checkCommand(command: string, policy: CommandPolicy): PolicyVerdict {
  const whole = command.trim();
  if (!whole) return { ok: false, reason: 'empty command' };

  // 1. Unconditional hardline safety floor (cannot be bypassed by allowlist or --no-default-deny).
  const hardline = checkHardlineCommand(whole);
  if (hardline.blocked) {
    return { ok: false, reason: `blocked by hardline safety floor: ${hardline.reason}` };
  }

  // 2. Deny patterns evaluated across quote-masked prose-safe whole command,
  // quote-aware segments, verb-dequoted segments, intermediate wrapper-peeled steps
  // (`env FOO=1 sudo ls` -> `sudo ls`), and extracted carrier variants (`sh -c`, `eval`, `env -S`).
  const { variants } = collectVariants(whole);
  const candidatePool = new Set<string>([maskQuotedProse(whole)]);
  for (const v of variants) {
    candidatePool.add(maskQuotedProse(v));
    const { segments } = splitQuoteAware(v);
    for (const seg of segments) {
      const maskedSeg = maskQuotedProse(seg);
      candidatePool.add(maskedSeg);
      // Dequote command verb (token 0) so `r\m -rf src` or `$'\x72\x6d' -rf src` matches `rm *`,
      // while keeping quoted argument strings masked so prose in `git commit -m "..."` doesn't trip regexes.
      const { words } = tokenizeSimple(seg);
      if (words.length > 0) {
        const verb = words[0];
        candidatePool.add(maskedSeg.replace(/^\S+/, verb));
      }
      for (const step of peelWrapperSteps(maskedSeg)) {
        if (step.length > 0) candidatePool.add(step.join(' '));
      }
    }
  }

  for (const p of policy.deny) {
    const re = compilePattern(p);
    for (const cand of candidatePool) {
      if (re.test(cand)) return { ok: false, reason: `"${cand}" matches the deny pattern "${p}"` };
    }
  }

  // 3. Optional allowlist: reject command-substitution / subscript-re-expansion bypasses
  // and require every segment to match an allow pattern.
  if (policy.allow.length) {
    const res = policy.allow.map(compilePattern);
    const allowSegments = splitQuoteAware(whole).segments;
    if (allowSegments.length <= 1 && !hasAllowlistShellOperator(whole) && res.some((re) => re.test(whole))) {
      return { ok: true };
    }
    // Check for command substitutions or re-expansion inside single-segment commands
    if (allowSegments.length <= 1 && hasAllowlistShellOperator(whole)) {
      return { ok: false, reason: `"${whole}" contains compound shell operators or expansion not permitted by the allowlist` };
    }
    for (const seg of allowSegments) {
      if (hasAllowlistShellOperator(seg)) {
        return { ok: false, reason: `"${seg}" contains shell expansion not permitted by the allowlist` };
      }
      if (!res.some((re) => re.test(seg))) {
        return { ok: false, reason: `"${seg}" is not on the allowlist (${policy.allow.map((a) => `"${a}"`).join(', ')})` };
      }
    }
  }

  return { ok: true };
}
