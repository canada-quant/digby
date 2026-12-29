/**
 * run-command read-only allowlist — DEFAULT-DENY for a worker whose role may
 * neither publish nor write the worktree (ticket bf7f526f; the option layer
 * was rebuilt as an allowlist by construction in round 9).
 *
 * WHY THIS EXISTS. Six rounds of the ticket each closed specific command-text
 * shapes — a merge endpoint written with an escaped character, a pipe into a
 * bare shell, an alias through `GIT_CONFIG_PARAMETERS` — and the next review
 * found a new spelling: the same pipe into a shell behind `setsid`, the same
 * include under `includeIf.<condition>.path`. A shell has unbounded ways to
 * spell a write, so a blocklist cannot be complete. A worker that only reads
 * has no legitimate use for most of a shell, so this module inverts the
 * question for it: a command RUNS only when every word of it is parsed and
 * recognised as read-only. Everything else is NOT RECOGNISED — a shell or an
 * interpreter behind any wrapper, an environment assignment, a redirect, a
 * program the list does not know, a word the shell would rewrite before the
 * program sees it — and is reported, whatever its spelling.
 *
 * WHAT IS RECOGNISED. A command is a list of simple commands joined by pipes
 * (`|`, `|&`) and the separators `;`, `&&`, `||` and a newline. Each simple
 * command is a program and its plain words. A word is plain when the shell
 * passes it on unchanged: bare characters, `'single quotes'` and the
 * `"double quotes"` bash does not touch. Anything the shell rewrites is not
 * recognised:
 *   - an expansion: `$NAME`, `${…}`, `$(…)`, a backtick, an ANSI-C `$'…'`;
 *   - a glob (`*`, `?`, `[`) or a brace or tilde expansion;
 *   - a `name=value` word in front of a program (`GIT_CONFIG_PARAMETERS=… git …`);
 *   - a here-document, a process substitution, a subshell `( … )`, a group
 *     `{ … }`, a background `&`.
 * A redirect is recognised in exactly two forms: standard output or error to
 * `/dev/null`, and a file-descriptor duplicate or close (`2>&1`, `3>&-`).
 * Any other redirect writes a file or reads one into a program, and is not
 * recognised.
 *
 * THREE LAYERS, EACH DEFAULT-DENY (round 9). Eight rounds of adding refused
 * spellings ended with a review that found the next spelling faster than the
 * lane closed it — an abbreviated `sort` option, an option `git stash show`
 * took without screening, a viewer flag on `git help`. The lever is no longer
 * a list of what is refused; it is a list of what is allowed:
 *
 *   1. SHELL SYNTAX — the parser above: only what it fully understands runs.
 *      Command and process substitution, a subshell and a group are refused
 *      (they are not classified recursively); an expansion is refused wherever
 *      it stands, option position included, so no option or program is ever a
 *      computed word. `eval`, `exec`, `source`, `.`, `alias` and `function`
 *      are programs that are not on the list. A wrapper program (`env`,
 *      `xargs`, `nohup`, `sudo`, `timeout`, `nice`, `command`, `builtin`…) is
 *      not on the list either: its operand is not unwrapped and classified,
 *      the wrapper itself is refused.
 *   2. PROGRAM — each simple command's program must be on the read-only list
 *      (PROGRAMS below, plus `git`, `gh`, `docker` and `find`, which have
 *      their own rules). An interpreter or a program-text tool (`sh`, `bash`,
 *      `python`, `node`, `perl`, `ruby`, `awk`, `sed`, `tee`, `xargs`) is not
 *      on the list. A pager (`less`, `more`) is on the list with NO allowed
 *      option: a `+cmd` initial command or `-o`/`-O` log file has no spelling
 *      that reaches it, and it takes file names only.
 *   3. OPTIONS — every option token must resolve to an allowlisted read-only
 *      option NAME of that program. A long option is matched by its exact
 *      name (`--output` is refused because it is on no list, and so is every
 *      abbreviation of it: `--outp`, `--ou`, `--o`). A short option is split
 *      out of its cluster (`-nO` is `-n` then `-O`). An option that takes a
 *      value consumes the next word ONLY when that program's option requires
 *      one (`-n 5`); an option whose value is optional takes it glued only
 *      (`--color=always`, `-U3`) — never the next word, which stays an option
 *      for the program and is screened here as one. An option that is
 *      unknown, not on the list, or given without a required value is
 *      refused. `--` ends option reading where the program uses getopt
 *      semantics: what follows it is an operand and is treated as data, never
 *      as an option. `find` has no such rule, so nothing ends its option
 *      reading. For `git` the option list is PER VERB, and every read verb
 *      goes through the same screening — there is no verb, and no form of a
 *      verb, that is allowed without it (`git stash list`, `git stash show`,
 *      `git reflog` and `git help` once returned before the option loop).
 *
 * Each list was built from what read-only workers run today: the control rows
 * of run-command-readonly-deny / round8 / worker-posture (bf7f526f) and the
 * publish-guard suite. A flag that is not on a list is refused, so a missing
 * harmless flag costs a worker one refused command with the reason named, and
 * a missing dangerous one cannot exist: nothing is allowed by omission.
 *
 * WHAT THIS IS NOT. It is not a sandbox and it does not read a file: the
 * configuration and the environment a program ALREADY runs under are outside
 * it (a `core.pager` or `diff.external` set before this command runs on a
 * read). It is the default for a worker whose role cannot write the worktree
 * — the worker that cannot have written such a file itself. A worker that
 * writes the worktree can run arbitrary code by definition; for it the
 * publish guard (run-command-remote-write.ts) stays the lever, and a
 * read-only GitHub token is the hard guarantee.
 *
 * ENFORCEMENT. The enforcement site is run_command in tools.ts, behind the
 * CI-side switch RUN_COMMAND_READ_ONLY_DENY_ENFORCE in the style of
 * RUN_COMMAND_PUSH_GUARD_ENFORCE: unset = observe-only (a `guard_strike`
 * with state 'observed' is recorded and the command runs); '1' = the command
 * is refused before anything runs. The switch is opt-in and is not armed
 * anywhere by this module.
 */
import { ghCallIsRead, gitConfigWrites } from './run-command-remote-write';

/** The CI-side switch: unset = observe-only, '1' = refuse before anything runs. */
export const READ_ONLY_DENY_ENFORCE_ENV = 'RUN_COMMAND_READ_ONLY_DENY_ENFORCE';

/** Why a command is not recognised as read-only. */
export type ReadOnlyRefusalReason =
  /** A subshell, a group or a background job. */
  | 'shell_operator'
  /** A word the shell rewrites before the program sees it (`$…`, a backtick, `$'…'`). */
  | 'shell_expansion'
  /** A glob, a brace or a tilde expansion. */
  | 'shell_glob'
  /** A redirect other than output to /dev/null or a descriptor duplicate. */
  | 'redirection'
  /** A `name=value` word in front of a program. */
  | 'env_assignment'
  /** A program the list does not know. */
  | 'program'
  /** An option of a known program that is not on its read-only list, writes a file, runs a program, or is missing a value it requires. */
  | 'flag'
  /** A `git` call that is not a read. */
  | 'git'
  /** A `gh` call that is not a read. */
  | 'gh';

export interface ReadOnlyRefusal {
  ok: false;
  reason: ReadOnlyRefusalReason;
  /** What was seen, in plain words with the offending word quoted. */
  detail: string;
  /** The program the refusal is about, when there is one. */
  program?: string;
}
export type ReadOnlyVerdict = { ok: true } | ReadOnlyRefusal;

/** The switch: true only when the CI-side variable is exactly '1'. */
export function readOnlyDenyEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[READ_ONLY_DENY_ENFORCE_ENV] === '1';
}

class NotReadOnly extends Error {
  constructor(readonly refusal: ReadOnlyRefusal) {
    super(refusal.detail);
  }
}

function refuse(reason: ReadOnlyRefusalReason, detail: string, program?: string): never {
  throw new NotReadOnly({ ok: false, reason, detail, ...(program ? { program } : {}) });
}

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** One simple command: its program and its words, exactly as the shell would pass them. */
interface SimpleCommand {
  words: string[];
}

const isSpace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\r';
const REDIRECT_OPS = ['<<-', '<<<', '<<', '<>', '<&', '|&', '>>', '>|', '>&', '&>>', '&>', '<', '>'] as const;

/**
 * The shell's own reading of `command`, reduced to simple commands and plain
 * words. Throws NotReadOnly on the first thing that is not a plain word, a
 * pipe, a separator, or a recognised redirect.
 */
function scan(command: string): SimpleCommand[] {
  const commands: SimpleCommand[] = [];
  let words: string[] = [];
  let word: string | null = null; // null = the next character starts a word
  const n = command.length;

  const endWord = (): void => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) commands.push({ words });
    words = [];
  };
  /** Reads the next word, which must be plain (quotes allowed, no expansion). */
  const readTarget = (): string => {
    while (i < n && isSpace(command[i] as string)) i++;
    let out = '';
    while (i < n) {
      const ch = command[i] as string;
      if (ch === "'") {
        const close = command.indexOf("'", i + 1);
        if (close === -1) refuse('shell_expansion', 'a single quote that is never closed');
        out += command.slice(i + 1, close);
        i = close + 1;
      } else if (ch === '"' || ch === '\\' || ch === '$' || ch === '`') {
        refuse('shell_expansion', `the redirect target "${ch}" is not a plain word`);
      } else if (isSpace(ch) || '<>;|&(){}'.includes(ch)) {
        break;
      } else {
        out += ch;
        i++;
      }
    }
    if (out === '') refuse('redirection', 'a redirect with no target');
    return out;
  };

  let i = 0;
  while (i < n) {
    const ch = command[i] as string;
    if (isSpace(ch)) {
      endWord();
      i++;
    } else if (ch === "'" || ch === '"') {
      const quote = ch;
      // The word is being quoted because the shell would otherwise rewrite it: a quote at the
      // start of a word (`'$X'`) or in the middle (`a'$X'b`) is plain only when nothing inside
      // is expanded. Double quotes pass `$` and a backtick through to an expansion.
      let out = '';
      i++;
      while (i < n && command[i] !== quote) {
        const inner = command[i] as string;
        if (quote === '"' && (inner === '$' || inner === '`')) refuse('shell_expansion', `an expansion inside double quotes ("${inner}")`);
        if (quote === '"' && inner === '\\') {
          // Inside double quotes a backslash escapes only `"`, `\`, `$`, a backtick and a newline.
          const next = command[i + 1];
          if (next === '$' || next === '`' || next === '"' || next === '\\') {
            out += next;
            i += 2;
            continue;
          }
          if (next === '\n') {
            i += 2;
            continue;
          }
          out += inner;
          i++;
          continue;
        }
        if (inner === '\0') refuse('shell_expansion', 'a NUL byte in a quoted word');
        out += inner;
        i++;
      }
      if (i >= n) refuse('shell_expansion', 'a quote that is never closed');
      i++;
      word = (word ?? '') + out;
    } else if (ch === '\\') {
      const next = command[i + 1];
      if (next === undefined) refuse('shell_expansion', 'a backslash at the end of the command');
      if (next === '\n') {
        i += 2; // a line continuation
        continue;
      }
      if (next === '\0') refuse('shell_expansion', 'a NUL byte in a word');
      word = (word ?? '') + next;
      i += 2;
    } else if (ch === '$' || ch === '`') {
      refuse('shell_expansion', `a shell expansion ("${command.slice(i, i + 2)}") — the shell rewrites the word before the program sees it`);
    } else if (ch === '~') {
      if (word === null) refuse('shell_glob', 'a tilde expansion at the start of a word');
      word = (word ?? '') + ch;
      i++;
    } else if (ch === '*' || ch === '?') {
      refuse('shell_glob', `a glob character ("${ch}") — the shell replaces the word with file names`);
    } else if (ch === '[' || ch === ']' || ch === '{' || ch === '}') {
      refuse('shell_glob', `a glob or brace character ("${ch}") outside quotes — quote it to pass it on as text`);
    } else if (ch === '(' || ch === ')') {
      refuse('shell_operator', 'a subshell, a process substitution or a function body');
    } else if (ch === '<' || ch === '>' || ch === '&') {
      if (ch === '&' && command[i + 1] === '&') {
        endCommand();
        i += 2; // `&&` runs the next command only when this one succeeded
        continue;
      }
      // A redirect: an IO number is a word that is all digits right before the operator.
      const digits = word !== null && /^\d+$/.test(word) ? word : null;
      if (digits !== null) word = null; // the IO number belongs to the redirect, not to the words
      if (ch === '&' && command[i + 1] !== '>') {
        refuse('shell_operator', 'a background job ("&")');
      }
      endWord();
      const op = REDIRECT_OPS.find((candidate) => candidate !== '|&' && command.startsWith(candidate, i));
      if (!op) refuse('redirection', `a redirect that is not understood ("${command.slice(i, i + 2)}")`);
      i += op.length;
      if (op === '<' || op === '<<' || op === '<<-' || op === '<<<' || op === '<&' || op === '<>') {
        refuse('redirection', `an input redirect ("${op}") — it feeds a program from a file or a here-document`);
      }
      const target = readTarget();
      const toNull = target === '/dev/null';
      // `2>&1`, `3>&-`: a descriptor duplicate or close moves an existing descriptor and writes no file.
      if (op === '>&' && digits !== null && /^-?\d+$/.test(target)) continue;
      if (!toNull) refuse('redirection', `a redirect that writes a file ("${digits ?? ''}${op} ${target}") — only /dev/null is recognised`);
    } else if (ch === '|') {
      endCommand();
      if (command[i + 1] === '|') {
        i += 2; // `||` runs the next command only when this one failed
        continue;
      }
      i += command[i + 1] === '&' ? 2 : 1; // `|` and `|&` both pipe into the next command
    } else if (ch === ';' || ch === '\n') {
      endCommand();
      i++;
    } else if (ch === '#' && word === null) {
      const eol = command.indexOf('\n', i);
      i = eol === -1 ? n : eol; // a comment runs to the end of the line
    } else if (ch === '\0' || (ch < ' ' && ch !== '\t')) {
      refuse('shell_expansion', 'a control character in a word');
    } else {
      word = (word ?? '') + ch;
      i++;
    }
  }
  endCommand();
  return commands;
}

// ── The option layer: an allowlist by construction (round 9) ──────────────────

/**
 * What a value-taking option accepts: `any` (a plain word — the program
 * consumes the next argument whatever it looks like), `num` (must look like a
 * number), `get` (must be the GET method).
 */
/** `nofile`: a value that does not name a file (a leading `@` is how gh reads a request field from a file). */
type ValueKind = 'any' | 'num' | 'get' | 'nofile';

/**
 * The options one program may be given. Everything not named here is refused.
 *  - `flags`: short options that take no value, one character each (`-la` is `-l` then `-a`).
 *  - `value`: short options whose value is REQUIRED — glued (`-n5`) or the next word (`-n 5`).
 *  - `glued`: short options whose value is OPTIONAL and must be glued (`-U3`, `-unormal`); bare is valid too.
 *  - `bareNumber`: a bare number (`-20`) is a value of the program's numeric option.
 *  - `long`: long options that take no value.
 *  - `longValue`: long options whose value is REQUIRED — glued (`--key=K`) or the next word.
 *  - `longGlued`: long options whose value is OPTIONAL and must be glued (`--color=always`); bare is valid too.
 *  - `longNext`: long options whose value is OPTIONAL and, when a word follows, is the NEXT word
 *    (`git tag --contains HEAD`); as the last word the option takes none.
 *  - `endOfOptions`: false where `--` does not end option reading for this program.
 *  - `stopAtNonOption`: the program reads no option after its first operand; every later word is
 *    an operand, whatever it looks like (git reads `git config` this way).
 *  - `unknownOptionsAsText`: ONLY for pure stdout printers (`echo`) with zero file-I/O or exec
 *    options — POSIX/bash `echo` prints any unrecognised `-...` word (such as `echo ---` or
 *    `echo ----` section dividers) verbatim as text and treats subsequent words as operands.
 *  - `dashesAsText`: ONLY with `stopAtNonOption`, for a printer whose first operand is a format
 *    string (`printf`): a word of three or more dashes (`printf "--- DONE ---"`, a section
 *    divider) is text, never an option. Every other unlisted option is still refused, so
 *    `printf -v VAR …` (which assigns a shell variable) stays refused.
 */
interface ProgramRule {
  flags?: string;
  value?: Readonly<Record<string, ValueKind>>;
  glued?: string;
  bareNumber?: boolean;
  long?: readonly string[];
  longValue?: Readonly<Record<string, ValueKind>>;
  longGlued?: readonly string[];
  longNext?: readonly string[];
  endOfOptions?: boolean;
  stopAtNonOption?: boolean;
  unknownOptionsAsText?: boolean;
  dashesAsText?: boolean;
}

const NUMERIC = /^[+-]?[0-9]+[KkMmGgTtPpEeZzYy]?[Bb]?$/;

function valueIs(kind: ValueKind, value: string): boolean {
  if (kind === 'num') return NUMERIC.test(value);
  if (kind === 'get') return value.toUpperCase() === 'GET';
  // A gh field is `key=value`: the part after the first `=` is what a leading `@` turns into a file name.
  if (kind === 'nofile') return !value.slice(value.indexOf('=') + 1).startsWith('@');
  return true;
}

/** What an option that is on no list is known to do, for the reason it reports. */
const NOT_READONLY_BECAUSE: Readonly<Record<string, string>> = {
  '--output': 'writes a file',
  '--upload-pack': 'names a program git runs as its transport helper',
  '--exec': 'names a program git runs',
  '--open-files-in-pager': 'names a pager, which runs a program',
  '--textconv': 'turns on a program named in the configuration',
  '--filters': 'turns on a program named in the configuration',
  '--ext-diff': 'turns on an external diff driver named in the configuration',
  '--show-signature': 'runs gpg to verify a signature',
  '--lost-found': 'writes files',
  '--write-tree': 'writes objects into the object database',
  '--edit': 'opens an editor',
  '--config-env': 'names a configuration value taken from the environment',
  '--exec-path': 'names a directory of programs',
  '--compress-program': 'names a program to compress with',
  '--random-source': 'reads its random source from a file',
  '--files0-from': 'reads the file names from a file',
  '--cache': 'writes a cache file',
  '--input': 'reads a request body from a file',
  '--web': 'opens a browser',
  '--man': 'opens a manual page, which runs a viewer program',
  '--info': 'opens an info page, which runs a viewer program',
};

const VALUE_NAME: Record<ValueKind, string> = { any: 'a value', num: 'a number', get: 'GET', nofile: 'a value that is not a file reference' };

/** `--name=value` → name and value; `--name` → the name alone. */
function splitLong(arg: string): { name: string; value?: string } {
  const eq = arg.indexOf('=');
  return eq === -1 ? { name: arg } : { name: arg.slice(0, eq), value: arg.slice(eq + 1) };
}

/** What `optionRefusal` read: the operands and where each option stood. */
interface OptionRead {
  /** The detail of the first token that is not an allowed option (null when all are). */
  detail: string | null;
  operands: string[];
  /** Every word read as an option, named as the program names it (`-l`, `--list`); a value is never an option. */
  options: string[];
  /** The options that stand BEFORE the first operand: the only ones a program that stops there reads (see `stopAtNonOption`). */
  optionsBeforeOperand: string[];
}

/**
 * Reads `args` as options and operands under `rule`. Returns the operands and where each option
 * stood, or the detail of the first token that is not an allowed option (null when all are).
 *
 * An option counts WHERE THE PROGRAM READS IT. A word that is an option's value is not an option
 * (`git config -f --list user.name evil` names the file `--list`), and under `stopAtNonOption`
 * neither is any word after the first operand (`git config user.name evil --list` sets `user.name`).
 */
function optionRefusal(program: string, rule: ProgramRule, args: readonly string[]): OptionRead {
  const operands: string[] = [];
  const options: string[] = [];
  let optionsBeforeOperand = 0;
  const endOfOptions = rule.endOfOptions !== false;
  const stop = (detail: string): OptionRead => ({ detail, operands, options, optionsBeforeOperand: options.slice(0, optionsBeforeOperand) });
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    // Under `stopAtNonOption` every word after the first operand is an operand, whatever it looks like.
    const afterAnOperand = rule.stopAtNonOption === true && operands.length > 0;
    if (!afterAnOperand && endOfOptions && arg === '--') {
      if (operands.length === 0) optionsBeforeOperand = options.length;
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!afterAnOperand && arg.startsWith('--')) {
      const { name, value } = splitLong(arg);
      const kind = rule.longValue?.[name];
      if (kind !== undefined) {
        options.push(name);
        if (value !== undefined) continue;
        const next = args[i + 1];
        if (next === undefined) return stop(`"${program} ${arg}" is given without ${VALUE_NAME[kind]}`);
        if (!valueIs(kind, next)) return stop(`"${program} ${arg}" is given "${next}", which is not ${VALUE_NAME[kind]}`);
        i++; // the program consumes this word as the option's value
        continue;
      }
      if (rule.longNext?.includes(name)) {
        options.push(name);
        if (value !== undefined) continue;
        // The next word is the value whatever it looks like; as the last word the option takes none.
        if (args[i + 1] !== undefined) i++;
        continue;
      }
      if (rule.longGlued?.includes(name)) {
        options.push(name);
        continue;
      }
      if (rule.long?.includes(name)) {
        if (value !== undefined) return stop(`"${program} ${arg}" takes no value`);
        options.push(name);
        continue;
      }
      if (rule.dashesAsText && arg.startsWith('---')) {
        if (operands.length === 0) optionsBeforeOperand = options.length;
        operands.push(arg);
        continue;
      }
      if (rule.unknownOptionsAsText) {
        if (operands.length === 0) optionsBeforeOperand = options.length;
        operands.push(arg);
        continue;
      }
      const why = NOT_READONLY_BECAUSE[name];
      return stop(
        why
          ? `"${program} ${arg}" is not read-only: "${name}" ${why}`
          : `"${program} ${arg}" is not read-only: "${name}" is not on the read-only option list of ${program}`,
      );
    }
    if (!afterAnOperand && arg.length > 1 && arg.startsWith('-')) {
      const cluster = arg.slice(1);
      if (rule.bareNumber && /^[0-9]+$/.test(cluster)) continue;
      if (rule.unknownOptionsAsText && [...cluster].some((c) => !rule.flags?.includes(c))) {
        if (operands.length === 0) optionsBeforeOperand = options.length;
        operands.push(arg);
        continue;
      }
      let k = 0;
      while (k < cluster.length) {
        const ch = cluster[k] as string;
        const kind = rule.value?.[ch];
        if (kind !== undefined) {
          options.push(`-${ch}`);
          const rest = cluster.slice(k + 1);
          if (rest !== '') {
            if (!valueIs(kind, rest)) return stop(`"${program} ${arg}" is given "${rest}", which is not ${VALUE_NAME[kind]}`);
            break; // the rest of the cluster is the value
          }
          const next = args[i + 1];
          if (next === undefined) return stop(`"${program} ${arg}" is given without ${VALUE_NAME[kind]}`);
          if (!valueIs(kind, next)) return stop(`"${program} ${arg}" is given "${next}", which is not ${VALUE_NAME[kind]}`);
          i++; // the program consumes this word as the option's value
          break;
        }
        if (rule.glued?.includes(ch)) {
          options.push(`-${ch}`);
          break; // the rest of the cluster is its optional value (possibly nothing)
        }
        if (rule.flags?.includes(ch)) {
          options.push(`-${ch}`);
          k++;
          continue;
        }
        const why = ch === 'o' ? 'writes a file' : ch === 'O' ? 'names a pager, which runs a program' : undefined;
        return stop(
          why
            ? `"${program} ${arg}" is not read-only: "-${ch}" ${why}`
            : `"${program} ${arg}" is not read-only: "-${ch}" is not on the read-only option list of ${program}`,
        );
      }
      continue;
    }
    if (operands.length === 0) optionsBeforeOperand = options.length;
    operands.push(arg);
  }
  return { detail: null, operands, options, optionsBeforeOperand: options.slice(0, optionsBeforeOperand) };
}

/** Screens `args` under `rule` and returns the operands; the first option not on the list is refused. */
function screen(reason: ReadOnlyRefusalReason, program: string, rule: ProgramRule, args: readonly string[]): string[] {
  const out = optionRefusal(program, rule, args);
  if (out.detail !== null) refuse(reason, out.detail, program);
  return out.operands;
}

// ── Programs that are read-only under the options written beside them ─────────

const HELP_VERSION = ['--help', '--version'];
const CHECKSUM_RULE: ProgramRule = {
  flags: 'cbzt',
  long: ['--check', '--binary', '--text', '--status', '--quiet', '--strict', '--warn', '--zero', '--tag', '--ignore-missing', ...HELP_VERSION],
};

/** The read-only programs and the options each may be given. Anything else is refused as a program. */
const PROGRAMS: Readonly<Record<string, ProgramRule>> = {
  basename: { flags: 'az', value: { s: 'any' }, long: ['--multiple', '--zero'] },
  cat: {
    flags: 'AbeEnStTuv',
    long: ['--number', '--number-nonblank', '--squeeze-blank', '--show-all', '--show-ends', '--show-tabs', '--show-nonprinting', ...HELP_VERSION],
  },
  cmp: { flags: 'lsz', value: { i: 'any', n: 'num' }, long: ['--print-bytes', '--verbose', '--quiet', '--silent', '--zero'], longValue: { '--bytes': 'num', '--ignore-initial': 'any' }, longGlued: ['--color'] },
  column: { flags: 'txlnrd', value: { s: 'any', o: 'any', e: 'any', c: 'num', R: 'num' }, long: ['--table', '--columns', '--table-empty-lines'] },
  cut: {
    flags: 'nsz',
    value: { b: 'any', c: 'any', f: 'any', d: 'any' },
    long: ['--only-delimited', '--zero-terminated', '--complement'],
    longValue: { '--bytes': 'any', '--characters': 'any', '--fields': 'any', '--delimiter': 'any' },
    longGlued: ['--output-delimiter'],
  },
  df: {
    flags: 'ahiHklmPT',
    value: { B: 'any', t: 'any', x: 'any' },
    long: ['--all', '--human-readable', '--si', '--portability', '--print-type', '--total'],
    longValue: { '--block-size': 'any', '--type': 'any', '--exclude-type': 'any' },
  },
  diff: {
    flags: 'abBcdeinpqrstuvwyzN',
    value: { D: 'any', S: 'any', x: 'any', X: 'any', W: 'num', U: 'num', F: 'any' },
    long: [
      '--text', '--ignore-all-space', '--ignore-blank-lines', '--ignore-case', '--ignore-file-name-case', '--ignore-space-change',
      '--ignore-trailing-space', '--report-identical-files', '--brief', '--side-by-side', '--suppress-common-lines', '--expand-tabs',
      '--initial-tab', '--recursive', '--no-dereference', '--new-file', '--unbuffered', '--strip-trailing-cr', ...HELP_VERSION,
    ],
    longValue: {
      '--width': 'num', '--unified': 'num', '--exclude': 'any', '--exclude-from': 'any', '--label': 'any', '--show-function-line': 'any',
      '--horizon-lines': 'num',
    },
    longGlued: ['--color', '--palette'],
  },
  dirname: { flags: 'z', long: ['--zero'] },
  du: {
    flags: 'ashHcSkxmLlD',
    value: { d: 'num' },
    long: [
      '--all', '--apparent-size', '--human-readable', '--summarize', '--separate-dirs', '--one-file-system', '--count-links', '--dereference',
      '--dereference-args', '--total',
    ],
    longValue: { '--max-depth': 'num' },
    longGlued: ['--time', '--exclude', '--block-size', '--threshold', '--files0-from'],
  },
  echo: { flags: 'neE', stopAtNonOption: true, unknownOptionsAsText: true },
  false: {},
  file: {
    flags: 'bhLNprs0z',
    value: { f: 'any', m: 'any', F: 'any', e: 'any' },
    long: [
      '--brief', '--dereference', '--no-dereference', '--no-buffer', '--preserve-date', '--raw', '--special-files', '--uncompress', '--print0',
      '--mime', '--mime-type', '--mime-encoding', '--exclude-quieting',
    ],
    longValue: { '--files-from': 'any', '--magic-file': 'any', '--separator': 'any', '--exclude': 'any' },
  },
  grep: {
    flags: 'acEFGPbhHilLnOqrsuvwxVURIZo',
    value: { m: 'num', A: 'num', B: 'num', C: 'num', e: 'any', f: 'any', D: 'any', d: 'any', T: 'any' },
    long: [
      '--text', '--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp', '--line-number', '--with-filename', '--no-filename',
      '--ignore-case', '--count', '--files-without-match', '--files-with-matches', '--quiet', '--silent', '--invert-match', '--word-regexp',
      '--line-regexp', '--null', '--byte-offset', '--only-matching', '--binary', '--binary-files', '--recursive', '--dereference-recursive',
      '--no-messages', ...HELP_VERSION,
    ],
    longValue: {
      '--max-count': 'num', '--after-context': 'num', '--before-context': 'num', '--context': 'num', '--regexp': 'any', '--file': 'any',
      '--devices': 'any', '--directories': 'any', '--include': 'any', '--exclude': 'any', '--exclude-dir': 'any', '--exclude-from': 'any',
      '--label': 'any', '--max-depth': 'num',
    },
    longGlued: ['--color'],
  },
  head: {
    flags: 'qvz',
    value: { n: 'num', c: 'num' },
    bareNumber: true,
    long: ['--quiet', '--silent', '--verbose', '--zero-terminated'],
    longValue: { '--lines': 'num', '--bytes': 'num' },
  },
  jq: {
    flags: 'rcejSaCMRnmVh',
    long: [
      '--raw-output', '--compact-output', '--exit-status', '--join-output', '--ascii-output', '--sort-keys', '--color-output',
      '--monochrome-output', '--raw-input', '--slurp', '--null-input', ...HELP_VERSION,
    ],
    longValue: { '--indent': 'num' },
  },
  less: {},
  ls: {
    flags: '1abcdfghiklmnopqrstuvxBCFGHMQRSUXZ',
    value: { w: 'num', I: 'any', T: 'num' },
    long: [
      '--all', '--almost-all', '--escape', '--directory', '--dired', '--classify', '--file-type', '--human-readable', '--si', '--inode',
      '--literal', '--hide-control-chars', '--show-control-chars', '--quote-name', '--reverse', '--size', '--full-time',
      '--group-directories-first', '--no-group', '--zero',
    ],
    longValue: {
      '--width': 'num', '--ignore': 'any', '--tabsize': 'num', '--block-size': 'any', '--indicator-style': 'any', '--quoting-style': 'any',
      '--sort': 'any', '--time': 'any', '--time-style': 'any', '--format': 'any',
    },
    longGlued: ['--color'],
  },
  more: {},
  nl: {
    flags: 'p',
    value: { b: 'any', d: 'any', f: 'any', h: 'any', i: 'num', n: 'any', s: 'any', v: 'num', w: 'num' },
    long: ['--no-renumber'],
    longValue: {
      '--body-numbering': 'any', '--section-delimiter': 'any', '--footer-numbering': 'any', '--header-numbering': 'any', '--line-increment': 'num',
      '--number-format': 'any', '--number-separator': 'any', '--starting-line-number': 'num', '--number-width': 'num',
    },
  },
  od: {
    flags: 'abcdoxs',
    value: { t: 'any', A: 'any', N: 'num', j: 'num', w: 'num' },
    long: ['--output-duplicates', '--strings', '--traditional', ...HELP_VERSION],
    longValue: { '--format': 'any', '--address-radix': 'any', '--skip-bytes': 'num', '--read-bytes': 'num', '--width': 'num', '--endian': 'any' },
  },
  // The format string is the first operand and ends option reading; a `---…` word is text. `-v` is not on any list.
  printf: { stopAtNonOption: true, dashesAsText: true, long: HELP_VERSION },
  pwd: { flags: 'LP', long: ['--logical', '--physical'] },
  readlink: {
    flags: 'fmnqvez',
    long: ['--canonicalize', '--canonicalize-existing', '--canonicalize-missing', '--no-newline', '--quiet', '--silent', '--zero', '--verbose'],
  },
  realpath: {
    flags: 'emqzLP',
    long: ['--canonicalize-existing', '--canonicalize-missing', '--quiet', '--strip', '--zero', '--logical', '--physical'],
    longValue: { '--relative-to': 'any', '--relative-base': 'any' },
  },
  rg: {
    flags: 'acHhIilnoqsSuvwxFUZ',
    value: { m: 'num', A: 'num', B: 'num', C: 'num', e: 'any', f: 'any', g: 'any', t: 'any', T: 'any', j: 'num', r: 'any' },
    long: [
      '--text', '--ignore-case', '--line-number', '--quiet', '--invert-match', '--word-regexp', '--line-regexp', '--fixed-strings', '--multiline',
      '--count', '--count-matches', '--files', '--files-with-matches', '--files-without-match', '--heading', '--no-heading', '--with-filename',
      '--no-filename', '--hidden', '--no-ignore', '--line-buffered', '--no-config', ...HELP_VERSION,
    ],
    longValue: {
      '--max-count': 'num', '--after-context': 'num', '--before-context': 'num', '--context': 'num', '--regexp': 'any', '--file': 'any',
      '--glob': 'any', '--iglob': 'any', '--type': 'any', '--type-not': 'any', '--threads': 'num', '--replace': 'any', '--sort': 'any',
      '--max-depth': 'num', '--encoding': 'any', '--ignore-file': 'any',
    },
    longGlued: ['--color'],
  },
  seq: { flags: 'w', value: { f: 'any', s: 'any' }, long: ['--equal-width'], longValue: { '--format': 'any', '--separator': 'any' } },
  sha1sum: CHECKSUM_RULE,
  sha256sum: CHECKSUM_RULE,
  md5sum: CHECKSUM_RULE,
  sort: {
    flags: 'bdfghiMmnrsuVzcm',
    value: { k: 'any', t: 'any' },
    long: [
      '--ignore-leading-blanks', '--dictionary-order', '--ignore-case', '--general-numeric-sort', '--ignore-nonprinting', '--month-sort',
      '--numeric-sort', '--reverse', '--stable', '--version-sort', '--zero-terminated', '--merge', '--human-numeric-sort', '--debug', ...HELP_VERSION,
    ],
    longValue: { '--key': 'any', '--field-separator': 'any' },
    longGlued: ['--check'],
  },
  stat: {
    flags: 'ftL',
    value: { c: 'any' },
    long: ['--file-system', '--terse', '--dereference'],
    longValue: { '--format': 'any', '--printf': 'any' },
  },
  strings: {
    flags: 'a',
    value: { n: 'num' },
    long: ['--all', '--print-file-name'],
    longValue: { '--bytes': 'num', '--encoding': 'any', '--target': 'any', '--output-separator': 'any' },
  },
  tail: {
    flags: 'qvz',
    value: { n: 'num', c: 'num', s: 'num' },
    bareNumber: true,
    long: ['--quiet', '--silent', '--verbose', '--zero-terminated'],
    longValue: { '--lines': 'num', '--bytes': 'num', '--sleep-interval': 'num' },
  },
  tr: { flags: 'cdstuC', long: ['--complement', '--delete', '--squeeze-repeats', '--truncate-set1'] },
  tree: {
    flags: 'dalfsughptCniASx',
    value: { L: 'num', P: 'any', I: 'any' },
    long: ['--dirsfirst', '--noreport', '--matchdirs', '--ignore-case', '--nolinks', '--du'],
    longValue: { '--filelimit': 'num', '--charset': 'any', '--fromfile': 'any' },
  },
  true: {},
  uname: {
    flags: 'asnrvmpioh',
    long: [
      '--all', '--kernel-name', '--nodename', '--kernel-release', '--kernel-version', '--machine', '--processor', '--hardware-platform',
      '--operating-system',
    ],
  },
  uniq: {
    flags: 'cdiuz',
    value: { f: 'num', s: 'num', w: 'num' },
    long: ['--count', '--repeated', '--unique', '--ignore-case', '--zero-terminated'],
    longValue: { '--skip-fields': 'num', '--skip-chars': 'num', '--check-chars': 'num' },
    longGlued: ['--all-repeated'],
  },
  wc: { flags: 'clwmL', long: ['--bytes', '--chars', '--lines', '--words', '--max-line-length'] },
  which: { flags: 'a', long: ['--all'] },
  xxd: {
    flags: 'puieaErsbhv',
    value: { l: 'any', c: 'any', g: 'any', s: 'any' },
    long: ['--plain', '--uppercase', '--include', '--bits', '--little-endian', '--EBCDIC', '--reverse', ...HELP_VERSION],
    longValue: { '--len': 'any', '--cols': 'any', '--groupsize': 'any', '--seek': 'any' },
  },
};

/** Programs whose SECOND operand is an output file (`xxd IN OUT`, `uniq IN OUT`): one operand reads, two write. */
const ONE_OPERAND_PROGRAMS = new Set(['xxd', 'uniq']);

/** `docker`: only the subcommands that read, each under its own options. */
const DOCKER: Readonly<Record<string, ProgramRule>> = {
  ps: { flags: 'anqs', value: { n: 'num' }, long: ['--all', '--latest', '--no-trunc', '--size', '--quiet'], longValue: { '--filter': 'any', '--format': 'any' } },
  images: { flags: 'aq', long: ['--all', '--quiet', '--digests', '--no-trunc'], longValue: { '--filter': 'any', '--format': 'any' } },
  inspect: { flags: 's', value: { f: 'any' }, long: ['--size'], longValue: { '--format': 'any', '--type': 'any' } },
  version: { longValue: { '--format': 'any' } },
  info: { longValue: { '--format': 'any' } },
};

/**
 * `find` is not a getopt program: its words are paths and then EXPRESSION
 * PRIMARIES, each written with one dash. Every `-word` must be one of these
 * read-only primaries; the ones that take an argument always take it as the
 * next word. `--` does not end option reading here (nothing is allowed past
 * it that is not a path), so `-delete` behind a `--` is still screened.
 */
const FIND_ARGUMENT_PRIMARIES = new Set([
  '-name', '-iname', '-path', '-ipath', '-type', '-maxdepth', '-mindepth', '-size', '-newer', '-newermt', '-newerat', '-newerct', '-anewer',
  '-cnewer', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-user', '-uid', '-group', '-gid', '-perm', '-regex', '-iregex', '-inum',
  '-links', '-printf', '-regextype', '-fstype',
]);
const FIND_FLAG_PRIMARIES = new Set([
  '-print', '-print0', '-empty', '-not', '-and', '-or', '-a', '-o', '-L', '-H', '-P', '-xdev', '-mount', '-daystart', '-ignore_readdir_race',
  '-noignore_readdir_race', '-false', '-true', '-noleaf', '-executable', '-readable', '-writable',
]);

function findRefusal(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith('-') || arg === '-') continue; // a path
    if (FIND_ARGUMENT_PRIMARIES.has(arg)) {
      if (i + 1 >= args.length) return `find: "${arg}" is given without a value`;
      i++; // its argument, whatever it looks like — find consumes the next word
      continue;
    }
    if (FIND_FLAG_PRIMARIES.has(arg)) continue;
    return `find: "${arg}" is not a read-only expression of find`;
  }
  return null;
}

// ── git: the option list is per verb, and every read verb is screened ─────────

/** Global options, before the verb. `-c`, `--config-env` and `--exec-path` are not on the list. */
const GIT_GLOBAL: ProgramRule = {
  flags: 'hP',
  value: { C: 'any' },
  long: [
    '--no-pager', '--no-replace-objects', '--literal-pathspecs', '--noglob-pathspecs', '--glob-pathspecs', '--icase-pathspecs',
    '--no-optional-locks', '--bare', '--version', '--help',
  ],
  longValue: { '--git-dir': 'any', '--work-tree': 'any', '--namespace': 'any' },
};

/** The diff options the diff-like verbs share. `-l` (paginate through `pr`), `--output`, `--ext-diff` and `--textconv` are not on the list. */
const GIT_DIFF: ProgramRule = {
  flags: 'psuabwRzqtcmD',
  value: { U: 'num', M: 'num', C: 'num', B: 'num', l: 'num', S: 'any', G: 'any' },
  long: [
    '--patch', '--no-patch', '--shortstat', '--numstat', '--summary', '--patch-with-stat', '--patch-with-raw', '--raw',
    '--name-only', '--name-status', '--no-abbrev', '--full-index', '--binary', '--text', '--no-prefix', '--default-prefix', '--no-color',
    '--no-renames', '--rename-empty', '--no-rename-empty', '--irreversible-delete', '--exit-code', '--quiet', '--check', '--full-diff',
    '--find-copies-harder', '--indent-heuristic', '--no-indent-heuristic', '--minimal', '--patience', '--histogram', '--ignore-all-space',
    '--ignore-space-change', '--ignore-space-at-eol', '--ignore-blank-lines', '--ignore-cr-at-eol', '--function-context', '--cc',
    '--combined-all-paths', '--base', '--ours', '--theirs', '--pickaxe-all', '--pickaxe-regex', '--no-relative', '--cumulative',
    '--dirstat-by-file', '--compact-summary', '--no-ext-diff', '--no-textconv', '--ita-invisible-in-index', '--ita-visible-in-index',
    '--ignore-file-name-case',
  ],
  longValue: {
    '--unified': 'num', '--inter-hunk-context': 'num', '--src-prefix': 'any', '--dst-prefix': 'any', '--line-prefix': 'any', '--anchored': 'any',
    '--diff-algorithm': 'any', '--diff-filter': 'any', '--skip-to': 'any', '--rotate-to': 'any', '--find-object': 'any', '--word-diff-regex': 'any',
  },
  longGlued: [
    '--abbrev', '--color', '--stat', '--word-diff', '--color-words', '--relative', '--dirstat', '--ignore-submodules', '--submodule', '--find-renames',
    '--find-copies', '--break-rewrites', '--ws-error-highlight', '--output-indicator-new', '--output-indicator-old', '--output-indicator-context',
  ],
};
/** `git log` / `git show` / `git stash list`: GIT_DIFF plus the revision options. `--show-signature` (it runs gpg) is not on the list. */
const GIT_LOG: ProgramRule = {
  flags: `${GIT_DIFF.flags ?? ''}qgivzEF`,
  value: { ...(GIT_DIFF.value ?? {}), L: 'any', n: 'num' },
  bareNumber: true,
  long: [
    ...(GIT_DIFF.long ?? []),
    '--oneline', '--abbrev-commit', '--no-abbrev-commit', '--decorate', '--no-decorate', '--graph', '--no-graph', '--all', '--branches', '--tags',
    '--remotes', '--reflog', '--merges', '--no-merges', '--first-parent', '--reverse', '--follow', '--no-follow', '--left-right', '--cherry-mark',
    '--cherry-pick', '--left-only', '--right-only', '--cherry', '--boundary', '--full-history', '--simplify-merges', '--dense', '--sparse',
    '--simplify-by-decoration', '--source', '--date-order', '--author-date-order', '--topo-order', '--relative-date', '--parents', '--children',
    '--show-pulls', '--all-match', '--invert-grep', '--extended-regexp', '--regexp-ignore-case', '--fixed-strings', '--perl-regexp',
    '--ignore-missing', '--single-worktree', '--disk-usage', '--merge', '--no-walk', '--do-walk', '--mailmap', '--no-mailmap', '--no-min-parents',
    '--no-max-parents', '--walk-reflogs', '--use-mailmap', '--no-use-mailmap', '--clear-decorations', '--remove-empty', '--notes', '--no-notes',
    '--show-notes',
  ],
  longValue: GIT_DIFF.longValue,
  longGlued: [
    ...(GIT_DIFF.longGlued ?? []),
    '--decorate', '--branches', '--tags', '--remotes', '--glob', '--exclude', '--exclude-hidden', '--min-parents', '--max-parents', '--format',
    '--pretty', '--date', '--encoding', '--ancestry-path', '--decorate-refs', '--decorate-refs-exclude', '--diff-merges', '--no-diff-merges',
    '--max-count', '--skip', '--since', '--after', '--until', '--before', '--author', '--committer', '--grep', '--grep-reflog', '--max-age',
    '--min-age', '--expand-tabs',
  ],
};
/**
 * `git branch` / `git tag`: an operand (a name or a pattern) only with the listing flag; every other
 * word would create, delete or rename.
 *
 * `--sort` and `--format` take a REQUIRED value, and a required value is the next word whatever it
 * looks like: `git tag --format -l foo` gives `-l` to `--format` and creates the tag `foo` (git
 * 2.39.5). `--contains`, `--merged` and `--points-at` take the next word when one follows
 * (`git tag --contains HEAD --list`); as the last word they take none. `git tag` has no `--abbrev`.
 */
const GIT_BRANCH: ProgramRule = {
  flags: 'arvlq',
  long: ['--all', '--remotes', '--list', '--verbose', '--show-current', '--no-column', '--no-color', '--omit-empty', '--ignore-case'],
  longValue: { '--sort': 'any', '--format': 'any' },
  longNext: ['--contains', '--no-contains', '--merged', '--no-merged', '--points-at'],
  longGlued: ['--column', '--abbrev', '--color'],
};
const GIT_TAG: ProgramRule = {
  flags: 'lin',
  glued: 'n',
  long: ['--list', '--omit-empty', '--ignore-case', '--no-column', '--no-color'],
  longValue: { '--sort': 'any', '--format': 'any' },
  longNext: ['--contains', '--no-contains', '--merged', '--no-merged', '--points-at'],
  longGlued: ['--column', '--color'],
};
const GIT_CONFIG: ProgramRule = {
  flags: 'lz',
  value: { f: 'any' },
  long: [
    '--list', '--name-only', '--show-origin', '--show-scope', '--null', '--global', '--system', '--local', '--worktree', '--include',
    '--no-includes', '--no-type', '--bool', '--int', '--bool-or-int', '--path', '--expiry-date', '--fixed-value',
    '--get', '--get-all', '--get-regexp', '--get-urlmatch',
  ],
  longValue: { '--file': 'any', '--blob': 'any', '--default': 'any', '--type': 'any' },
  // git reads the options of `git config` only up to its first operand (PARSE_OPT_STOP_AT_NON_OPTION):
  // `git config user.name evil --list` sets `user.name` to `evil`.
  stopAtNonOption: true,
};
/** The options of `git config` that make it a read. An output or type modifier is not one of them. */
const GIT_CONFIG_READ_ACTIONS: ReadonlySet<string> = new Set(['--list', '-l', '--get', '--get-all', '--get-regexp', '--get-urlmatch']);
const GIT_LS_REMOTE: ProgramRule = {
  flags: 'ht',
  long: ['--heads', '--tags', '--refs', '--exit-code', '--get-url', '--symref'],
  longGlued: ['--sort'],
};

/** The read verbs and the options each may be given. A verb that is not here is refused. */
const GIT_VERBS: Readonly<Record<string, ProgramRule>> = {
  annotate: {
    flags: 'lstfenwcb',
    glued: 'MC',
    value: { L: 'any' },
    long: [
      '--root', '--reverse', '--first-parent', '--incremental', '--progress', '--color-lines', '--color-by-age', '--minimal', '--score-debug',
      '--show-name', '--show-number', '--porcelain', '--line-porcelain',
    ],
    longGlued: ['--abbrev', '--date', '--encoding', '--ignore-rev'],
    longValue: { '--contents': 'any', '--ignore-revs-file': 'any' },
  },
  blame: {
    flags: 'lstfenwcb',
    glued: 'MC',
    value: { L: 'any' },
    long: [
      '--root', '--reverse', '--first-parent', '--incremental', '--progress', '--color-lines', '--color-by-age', '--minimal', '--score-debug',
      '--show-name', '--show-number', '--porcelain', '--line-porcelain',
    ],
    longGlued: ['--abbrev', '--date', '--encoding', '--ignore-rev'],
    longValue: { '--contents': 'any', '--ignore-revs-file': 'any' },
  },
  'cat-file': {
    flags: 'tsempz',
    long: ['--batch-all-objects', '--buffer', '--allow-unknown-type', '--follow-symlinks'],
    longGlued: ['--batch', '--batch-check'],
    longValue: { '--path': 'any' },
  },
  'check-attr': { flags: 'az', long: ['--all', '--cached'], longGlued: ['--source'] },
  'check-ignore': { flags: 'qvnz', long: ['--quiet', '--verbose', '--no-index'] },
  'check-mailmap': { flags: 'z' },
  cherry: { flags: 'v', long: ['--verbose'], longGlued: ['--abbrev'] },
  'count-objects': { flags: 'vH', long: ['--verbose', '--human-readable'] },
  describe: {
    long: ['--all', '--tags', '--contains', '--exact-match', '--debug', '--long', '--always', '--first-parent'],
    longGlued: ['--abbrev', '--candidates', '--match', '--exclude', '--dirty', '--broken'],
  },
  diff: {
    ...GIT_DIFF,
    long: [...(GIT_DIFF.long ?? []), '--no-index', '--cached'],
    longGlued: [...(GIT_DIFF.longGlued ?? []), '--merge-base'],
  },
  'diff-tree': {
    ...GIT_DIFF,
    flags: `${GIT_DIFF.flags}r`,
    long: [...(GIT_DIFF.long ?? []), '--root', '--always', '--no-commit-id', '--full-tree'],
    longGlued: [...(GIT_DIFF.longGlued ?? []), '--pretty', '--format', '--abbrev'],
  },
  'for-each-ref': {
    long: ['--python', '--shell', '--tcl', '--perl', '--ignore-case', '--omit-empty'],
    longGlued: ['--format', '--points-at', '--merged', '--no-merged', '--contains', '--no-contains', '--sort', '--count', '--color', '--exclude'],
  },
  fsck: {
    long: [
      '--unreachable', '--dangling', '--root', '--tags', '--cache', '--no-reflogs', '--full', '--strict', '--verbose', '--no-progress',
      '--connectivity-only', '--no-dangling', '--name-objects', '--progress',
    ],
    longGlued: ['--references'],
  },
  grep: {
    flags: 'niIhHqvwxzacoEFGPlsW',
    value: { m: 'num', A: 'num', B: 'num', C: 'num', e: 'any', f: 'any' },
    bareNumber: true,
    long: [
      '--line-number', '--ignore-case', '--with-filename', '--no-filename', '--quiet', '--invert-match', '--word-regexp', '--line-regexp', '--null',
      '--count', '--files-with-matches', '--files-without-match', '--name-only', '--only-matching', '--text', '--extended-regexp',
      '--fixed-strings', '--perl-regexp', '--basic-regexp', '--show-function', '--function-context', '--and', '--or', '--not', '--all-match',
      '--cached', '--no-index', '--untracked', '--exclude-standard', '--full-name', '--heading', '--break', '--column', '--no-color',
    ],
    longValue: {
      '--max-count': 'num', '--after-context': 'num', '--before-context': 'num', '--context': 'num', '--regexp': 'any', '--file': 'any',
      '--threads': 'num', '--max-depth': 'num',
    },
  },
  // Prints the object name a file WOULD have. `-w` (writes the object) and `--literally` are not on the list, and
  // gitRefusal admits only the `--no-filters` form (a clean filter is a program git runs).
  'hash-object': { flags: 't', value: { t: 'any' }, long: ['--stdin', '--stdin-paths', '--no-filters'], longValue: { '--path': 'any' } },
  help: { flags: 'agc', long: ['--all', '--guides', '--config'] },
  log: GIT_LOG,
  'ls-files': {
    flags: 'cdmosikutvfzxX',
    long: [
      '--cached', '--deleted', '--modified', '--others', '--ignored', '--stage', '--killed', '--unmerged', '--resolve-undo', '--directory',
      '--no-empty-directory', '--eol', '--debug', '--deduplicate', '--error-unmatch', '--full-name', '--exclude-standard',
    ],
    longGlued: ['--abbrev'],
    longValue: { '--exclude': 'any', '--exclude-from': 'any', '--exclude-per-directory': 'any' },
  },
  'ls-remote': GIT_LS_REMOTE,
  'ls-tree': {
    flags: 'rdtlz',
    long: [
      '--recursive', '--show-trees', '--only-trees', '--long', '--name-only', '--name-status', '--full-name', '--full-tree', '--object-only',
    ],
    longGlued: ['--abbrev', '--format'],
  },
  'merge-base': { flags: 'a', long: ['--all', '--octopus', '--independent', '--is-ancestor', '--fork-point'] },
  'merge-tree': { long: ['--trivial-merge'] },
  'name-rev': {
    long: ['--tags', '--all', '--name-only', '--no-undefined', '--always'],
    longGlued: ['--refs', '--exclude'],
  },
  'patch-id': { long: ['--stable', '--unstable', '--verbatim'] },
  'rev-list': {
    ...GIT_LOG,
    long: [
      ...(GIT_LOG.long ?? []),
      '--count', '--objects', '--objects-edge', '--objects-edge-aggressive', '--indexed-objects', '--no-filter', '--filter-print-omitted',
      '--in-commit-order', '--exclude-promisor-objects', '--header', '--no-object-names', '--object-names',
    ],
    longGlued: [...(GIT_LOG.longGlued ?? []), '--filter', '--missing', '--bisect'],
  },
  'rev-parse': {
    flags: 'qs',
    long: [
      '--verify', '--symbolic-full-name', '--all', '--branches', '--tags', '--remotes', '--git-dir', '--absolute-git-dir', '--git-common-dir',
      '--is-inside-git-dir', '--is-inside-work-tree', '--is-bare-repository', '--show-cdup', '--show-toplevel', '--show-prefix',
      '--show-object-format', '--show-superproject-working-tree', '--shared-index-path', '--local-env-vars', '--no-revs', '--revs', '--flags',
      '--no-flags', '--symbolic', '--sq', '--sq-quote', '--end-of-options', '--quiet',
    ],
    longGlued: ['--short', '--abbrev-ref', '--disambiguate', '--path-format'],
    longValue: { '--default': 'any', '--resolve-git-dir': 'any', '--git-path': 'any', '--since': 'any', '--until': 'any', '--max-parents': 'num', '--min-parents': 'num' },
  },
  'show-ref': { flags: 'qhdt', glued: 's', long: ['--head', '--tags', '--heads', '--dereference', '--verify', '--exclude-existing', '--exists'], longGlued: ['--hash', '--abbrev'] },
  shortlog: { flags: 'nsew', long: ['--numbered', '--summary', '--email'], longGlued: ['--format', '--group', '--date'] },
  show: { ...GIT_LOG, long: [...(GIT_LOG.long ?? []), '--no-patch'] },
  status: {
    flags: 'sbvz',
    glued: 'u',
    long: ['--long', '--short', '--verbose', '--branch', '--no-renames', '--renames', '--no-ahead-behind', '--ahead-behind', '--no-column', '--no-lock-index'],
    longGlued: ['--porcelain', '--color', '--ignored', '--find-renames', '--column', '--ignore-submodules', '--untracked-files'],
  },
  var: { flags: 'l', long: ['--list'] },
  version: { long: ['--build-options'] },
};

/** The words `git reflog` takes as a SUBCOMMAND; only `show` reads (`expire`, `delete` and `write` change the reflog). */
const GIT_REFLOG_WORDS = new Set(['show', 'expire', 'delete', 'write', 'exists']);

/** Screens the words of one git verb; the first option not on the verb's list is a git refusal. */
function gitScreen(rule: ProgramRule, words: readonly string[]): string[] {
  const out = optionRefusal('git', rule, words);
  if (out.detail !== null) {
    throw new NotReadOnly({ ok: false, reason: 'git', detail: out.detail, program: 'git' });
  }
  return out.operands;
}

/** A `git` call that is not a plain read. Returns null when it is one. */
function gitRefusal(args: readonly string[]): ReadOnlyRefusal | null {
  const bad = (detail: string): ReadOnlyRefusal => ({ ok: false, reason: 'git', detail, program: 'git' });
  // The global options end at the verb; a value-taking one carries its value past the loop.
  let verbAt = 0;
  while (verbAt < args.length && (args[verbAt] as string).startsWith('-')) {
    const word = args[verbAt] as string;
    const takesValue = word === '-C' || word === '--git-dir' || word === '--work-tree' || word === '--namespace';
    verbAt += takesValue ? 2 : 1;
  }
  const globalArgs = args.slice(0, verbAt);
  const global = optionRefusal('git', GIT_GLOBAL, globalArgs);
  if (global.detail !== null) return bad(global.detail);
  // `git --help <verb>` and `git <verb> --help` open that command's manual page, which runs a viewer program.
  if (verbAt < args.length && globalArgs.some((a) => a === '--help' || a === '-h')) {
    return bad('"--help" before a git subcommand opens that subcommand\'s manual page, which runs a viewer program');
  }
  const verb = args[verbAt];
  if (verb === undefined) return null; // `git` alone prints its usage
  const rest = args.slice(verbAt + 1);
  const first = rest[0];

  if (verb === 'help') {
    // The viewer flags (`--web`, `-w`, `--man`, `-m`, `--info`, `-i`) are not on the list, and a
    // topic opens its manual page through `man` by default: only the lists are reads.
    const operands = gitScreen(GIT_VERBS.help as ProgramRule, rest);
    if (operands.length > 0) return bad(`"git help ${operands[0] ?? ''}" opens a manual page, which runs a viewer program — only "git help", --all, --guides and --config print a list`);
    return null;
  }
  if (verb === 'stash') {
    if (first !== 'list' && first !== 'show') return bad(`"git stash ${first ?? ''}" changes a local reference — only "stash list" and "stash show" are reads`);
    const operands = gitScreen(first === 'show' ? GIT_DIFF : GIT_LOG, rest.slice(1));
    if (operands.length > (first === 'show' ? 1 : 0)) return bad(`"git stash ${first} ${operands[operands.length - 1] ?? ''}" is not a plain read`);
    return null;
  }
  if (verb === 'reflog') {
    let words = rest;
    if (first !== undefined && !first.startsWith('-')) {
      // A word in subcommand position: only `show` reads (`expire`, `delete` and `write` change the reflog).
      if (GIT_REFLOG_WORDS.has(first)) {
        if (first !== 'show') return bad(`"git reflog ${first}" changes a local reference`);
        words = rest.slice(1);
      }
    }
    const operands = gitScreen(GIT_LOG, words);
    if (operands.length > 1) return bad(`"git reflog ${operands[operands.length - 1] ?? ''}" is not a plain read`);
    return null;
  }
  if (verb === 'worktree') {
    if (first !== 'list') return bad(`"git worktree ${first ?? ''}" changes the worktrees — only "worktree list" is a read`);
    const operands = gitScreen({ flags: 'vz', long: ['--verbose', '--porcelain'] }, rest.slice(1));
    if (operands.length > 0) return bad(`"git worktree list ${operands[0] ?? ''}" is not a plain read`);
    return null;
  }
  if (verb === 'remote') {
    if (first === undefined || first.startsWith('-')) {
      gitScreen({ flags: 'v', long: ['--verbose'] }, rest);
      return null; // `git remote` and `git remote -v` list the remotes
    }
    if (first === 'show') {
      const operands = gitScreen({ flags: 'n', long: ['--no-fetch'] }, rest.slice(1));
      if (operands.length > 1) return bad(`"git remote show ${operands[1] ?? ''}" is not a plain read`);
      return null;
    }
    if (first === 'get-url') {
      const operands = gitScreen({ flags: 'p', long: ['--push', '--all'] }, rest.slice(1));
      if (operands.length !== 1) return bad(`"git remote ${first}" is not a plain read`);
      return null;
    }
    return bad(`"git remote ${first}" changes the remotes — only "remote", "remote show" and "remote get-url" are reads`);
  }
  if (verb === 'submodule') {
    if (first !== 'status') return bad(`"git submodule ${first ?? ''}" is not a read — only "submodule status" reads`);
    gitScreen({ flags: 'q', long: ['--cached', '--recursive', '--quiet'] }, rest.slice(1));
    return null;
  }
  if (verb === 'config') {
    const read = optionRefusal('git', GIT_CONFIG, rest);
    if (read.detail !== null) return bad(read.detail);
    const operands = read.operands;
    if (operands.some((a) => a === '-e' || a === '--edit')) return bad('"git config --edit" opens an editor');
    // With no action option, git's action is SET: `git config <name> <value>` writes. An output
    // or type modifier is not an action — on git 2.39.5 `git config --show-scope user.name evil`
    // (also --null, --includes) writes the entry — so a call is a read only with a read ACTION
    // (--list, --get, --get-all, --get-regexp, --get-urlmatch) or with at most one operand.
    // The action counts only where git reads it: git reads the options of `git config` no further
    // than its first operand and takes the next word of `--file`, `--blob`, `--type` and `--default`
    // as their value, whatever it looks like. `git config user.name evil --list` sets `user.name`,
    // and so does `git config -f --list user.name evil` (in a file named `--list`).
    const readAction = read.optionsBeforeOperand.some((o) => GIT_CONFIG_READ_ACTIONS.has(o));
    if (!readAction && operands.length > 1) return bad('"git config <name> <value>" with no read action changes a configuration file');
    // gitConfigWrites reads the same words with its own value handling: a write flag changes a file.
    if (gitConfigWrites(rest)) return bad('"git config" that changes a configuration file');
    return null;
  }
  if (verb === 'branch' || verb === 'tag') {
    const rule = verb === 'branch' ? GIT_BRANCH : GIT_TAG;
    const read = optionRefusal('git', rule, rest);
    if (read.detail !== null) return bad(read.detail);
    const operands = read.operands;
    // The listing flag counts only where git reads it as an option: before the first operand. After
    // a name it is refused on purpose (git 2.39.5 only lists there), and `--sort`, `--format`,
    // `--contains` and `--merged` take the next word for their value, never for a listing flag.
    const listed = read.optionsBeforeOperand.some((o) => o === '--list' || o === '-l');
    if (operands.length > 0 && !(listed && operands.length === 1)) {
      return bad(`"git ${verb} ${operands[0] ?? ''}" creates, deletes or renames a ${verb} — only the listing forms are reads`);
    }
    return null;
  }
  const rule = GIT_VERBS[verb];
  if (rule === undefined || rule === null) return bad(`"git ${verb}" is not a read-only subcommand`);
  const operands = gitScreen(rule, rest);
  if (verb === 'hash-object' && !optionRefusal('git', rule, rest).options.includes('--no-filters')) {
    // Without --no-filters git applies the clean filter configured for the file's path (git-lfs or a
    // custom one): a program git launches, and a stateful filter writes to .git/ (review of ticket da34be57).
    return bad('"git hash-object" without "--no-filters" runs the clean filter configured for the path — only the --no-filters form is a read');
  }
  if (verb === 'merge-tree' && operands.length !== 3) {
    return bad('"git merge-tree" in a form that writes objects into the object database (only the three-argument form only prints)');
  }
  if (verb === 'ls-remote' && operands.some((a) => a.includes('::'))) {
    return bad('"git ls-remote" with a transport-helper address ("::") names a helper program to run');
  }
  return null;
}

// ── gh: a read command under read-only options ────────────────────────────────

/**
 * The options of the gh read commands. `-w`/`--web` (a browser), `--cache` (a file), `--input` (a
 * request body from a file) and `--watch` are not on the list.
 */
const GH: ProgramRule = {
  flags: 'hisv',
  value: { R: 'any', X: 'get', q: 'any', t: 'any', f: 'nofile', F: 'nofile', H: 'any', L: 'num' },
  long: ['--include', '--silent', '--verbose', '--paginate', '--slurp', '--name-only', '--log-failed', '--log', '--help', '--version'],
  longValue: {
    '--repo': 'any', '--method': 'get', '--jq': 'any', '--template': 'any', '--raw-field': 'nofile', '--field': 'nofile', '--header': 'any',
    '--label': 'any', '--state': 'any', '--limit': 'num', '--branch': 'any', '--json': 'any',
  },
};

/** A `gh` call that is not a plain read. Returns null when it is one. */
function ghRefusal(args: readonly string[]): ReadOnlyRefusal | null {
  const bad = (detail: string): ReadOnlyRefusal => ({ ok: false, reason: 'gh', detail, program: 'gh' });
  const { read, command, sub } = ghCallIsRead(args);
  if (!read) return bad(`"gh ${[command, sub].filter(Boolean).join(' ')}" is not a read`);
  // A read on GitHub's side that still changes this machine, launches a program,
  // or prints a credential. `download` is a read VERB on GitHub's side, but every
  // `gh … download` (run / release / attestation) writes files here (round 8).
  if (sub === 'download') return bad(`"gh ${command ?? ''} download" writes files onto this machine`);
  if (command === 'auth' && sub !== 'status') return bad(`"gh auth ${sub ?? ''}" prints or changes a credential`);
  if (command === 'browse') return bad('"gh browse" opens a browser on this machine');
  if (command === 'copilot') return bad('"gh copilot" runs the Copilot CLI on this machine');
  const screened = optionRefusal('gh', GH, args);
  if (screened.detail !== null) return bad(screened.detail);
  return null;
}

/** The directories whose programs may be named by full path; anything else with a slash is a file. */
const ABSOLUTE_PROGRAM_DIRS = ['/bin/', '/usr/bin/', '/usr/local/bin/'];

/** Programs that may be named by a full system path as well as by name. */
const NAMED_PROGRAMS = new Set([...Object.keys(PROGRAMS), 'git', 'gh', 'docker', 'find']);

function classify(command: SimpleCommand): void {
  const [program, ...args] = command.words;
  if (program === undefined) return;
  if (ASSIGNMENT_RE.test(program)) refuse('env_assignment', `an environment assignment in front of the program ("${program}")`);
  // A program named by a path: only a system binary, so a file in the worktree cannot pose as one.
  const base = program.includes('/') ? program.slice(program.lastIndexOf('/') + 1) : program;
  if (program.includes('/') && !(ABSOLUTE_PROGRAM_DIRS.some((dir) => program.startsWith(dir)) && NAMED_PROGRAMS.has(base))) {
    refuse('program', `"${program}" is a file or a script, not a program on the read-only list`);
  }
  // Shell builtins with no effect beyond the shell itself. `eval`, `exec`, `source`, `.`, `alias`,
  // `function`, `command`, `builtin` and every wrapper (`env`, `xargs`, `nohup`, `sudo`, `timeout`,
  // `nice`) are not on any list and are refused as programs below.
  if (base === 'cd') {
    if (screen('flag', 'cd', {}, args).length > 1) refuse('flag', '"cd" is given more than one directory', 'cd');
    return;
  }
  if (base === 'test' || base === '[') return;
  if (base === 'git') {
    const refusal = gitRefusal(args);
    if (refusal) throw new NotReadOnly(refusal);
    return;
  }
  if (base === 'gh') {
    const refusal = ghRefusal(args);
    if (refusal) throw new NotReadOnly(refusal);
    return;
  }
  if (base === 'docker') {
    const rule = DOCKER[args[0] ?? ''];
    if (rule === undefined) refuse('flag', `"docker ${args[0] ?? ''}" is not a read — only ${Object.keys(DOCKER).join(', ')}`, 'docker');
    screen('flag', 'docker', rule, args.slice(1));
    return;
  }
  if (base === 'find') {
    const detail = findRefusal(args);
    if (detail !== null) refuse('flag', detail, 'find');
    return;
  }
  const rule = PROGRAMS[base];
  if (rule === undefined) refuse('program', `"${program}" is not on the read-only list`);
  const operands = screen('flag', base, rule, args);
  // `xxd IN OUT` and `uniq IN OUT` write their output to the SECOND operand
  // (round 8): one operand (or none) reads to stdout, two write a file.
  if (ONE_OPERAND_PROGRAMS.has(base) && operands.length > 1) {
    refuse('flag', `"${base}" with an output-file operand ("${operands[1]}") writes a file`, base);
  }
  // A pager takes file names only: a `+cmd` operand is an initial command, and
  // `!cmd` in it runs a shell command (round 8). No option reaches it, so the
  // operand is the one spelling left.
  if ((base === 'less' || base === 'more') && operands.some((operand) => operand.startsWith('+'))) {
    refuse('flag', `"${base}" is given an initial command ("${operands.find((operand) => operand.startsWith('+'))}") — a pager here takes file names only`, base);
  }
}

/**
 * Whether `command` is recognised as read-only, word for word. Pure: nothing
 * runs, nothing is read. The first thing that is not recognised is reported.
 */
export function classifyReadOnlyCommand(command: string): ReadOnlyVerdict {
  if (typeof command !== 'string') return { ok: false, reason: 'program', detail: 'the command is not a string' };
  try {
    for (const simple of scan(command)) classify(simple);
    return { ok: true };
  } catch (error) {
    if (error instanceof NotReadOnly) return error.refusal;
    throw error;
  }
}
