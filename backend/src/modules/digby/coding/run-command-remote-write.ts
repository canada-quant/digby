/**
 * run-command remote-write classifier — the token-level companion of the
 * `run_command` publish guard (PUBLISH_INTENT_PATTERNS / detectPublishIntent in
 * tools.ts).
 *
 * WHY THIS EXISTS. The publish-intent REGEXES read the raw command string, so a
 * class of real merge calls is invisible to them. A harness reviewer worker (a
 * role with no publish permission and no worktree-write permission) ran
 *
 *     gh api repos/<owner>/<repo>/pulls/<n>/merge --method PUT -f dry_run=true
 *
 * believing `-f dry_run=true` made it a mergeability probe. `gh api` takes a
 * relative endpoint — no `api.github.com/` host, which the REST regex required —
 * adding any parameter switches the request to POST by itself, and GitHub's
 * merge endpoint has no dry-run parameter: the pull request merged, nothing
 * refused it, and no guard strike was recorded.
 *
 * WHAT IT DOES. It splits a command into simple-command segments (quote-aware,
 * line continuations joined), tokenises each one, and reads every command
 * where it starts:
 *   - directly (`gh …`, `git …`);
 *   - behind a wrapper whose options are tabled (`sudo`, `env`, `timeout`,
 *     `xargs`, `nice`, `nohup`, `time`, `exec`, `command`, `builtin`, and
 *     `busybox <applet>`);
 *   - behind a PASS-THROUGH wrapper (`setsid`, `stdbuf`, `strace`, `doas`, …):
 *     its option grammar is not read, so every later token that can start a
 *     command is read as one;
 *   - inside an inline payload: `sh -c '…'`, `eval "…"`, `script -c '…'`,
 *     `su -c '…'`, `watch '…'`, a here-string (`sh <<< "…"`) and the command
 *     of `find … -exec <command> \;`.
 * A program that runs its argument where this classifier cannot read it
 * (`tmux`, `screen`, `ssh`, `parallel`, `at`, `batch`) is not parsed: when it
 * was handed a command, the whole segment is reported as unresolvable.
 * Each `gh` call is read the way gh does: which command, which subcommand,
 * which endpoint, which method, which parameters.
 * Two questions are answered from that one parse:
 *
 *   - `detectGhPublishIntent` — a merge/publish call: a merge endpoint (any
 *     argument that IS one, wherever it stands), a GraphQL mutation — with or
 *     without an operation name — or `gh pr merge` in ANY argument order. This
 *     is publish intent for EVERY caller (observe-only for the orchestrator, as
 *     before) and a hard refusal for a worker without publish permission.
 *   - `detectGhRemoteWrite` — any `gh` call that is not a read: a non-GET
 *     `gh api`, a GraphQL mutation or a GraphQL body that cannot be inspected
 *     (a file or stdin through `--input` or a typed field `-F query=@…`, or a
 *     shell expansion ANYWHERE in the text — `$OP` can supply the `mutation`
 *     keyword),
 *     a mutating subcommand (`gh pr comment`, `gh issue close`, …), or an
 *     expansion where the program name or the verb of git / gh should be
 *     (`$GH pr merge 1`, `git${IFS}push`) — unresolvable, so refused. Refused
 *     ONLY for a worker whose role has no worktree-write permission.
 *   - `detectGhHiddenPublish` — an `gh api` call whose text cannot be read from
 *     the command, so it may hide a merge: a GraphQL body from a file or one the
 *     shell changes on the way, or a non-GET call whose endpoint is a variable.
 *     Not publish intent (nothing names a merge, so the orchestrator gets no
 *     notice), but refused for EVERY worker — the role ceiling says a worker
 *     never publishes, and this may be one.
 *   - `detectGitPublishIntent` — a `git` call that sends commits or refs to a
 *     remote, read at token level: `git push` — also behind another subcommand
 *     (`git lfs push`, `git subtree push`), except the local `git stash push` —
 *     `git send-pack`, `git svn dcommit`, `git p4 submit`. The quotes and global
 *     options the
 *     shell allows (`"git" push`, `git -C /p push`) defeat the publish-intent
 *     REGEX; the tokeniser does not.
 *
 * QUOTING IS DECODED BEFORE ANYTHING IS COMPARED. The tokeniser drops the
 * quoting forms the shell removes (double, single, backslash) and decodes
 * ANSI-C quoting the way bash does, so `git $'pu\x73h'` reads as `git push`
 * and an endpoint written `$'mer\x67e'` is the merge endpoint. A word that
 * does not decode to plain ASCII is marked as CHANGED BY THE SHELL: where a
 * program name or a git / gh verb should be, that is unresolvable and refused
 * for every worker — never compared literally.
 *
 * ALIASES. An alias is a command under another name and this classifier cannot
 * read git's or gh's configuration files: `git -c alias.p=push p origin main`
 * runs `git push`, and `git config alias.zz '!gh pr merge 1' && git zz` runs a
 * merge. So a worker may not CREATE one: the definition — inline
 * (`git -c alias.…=…`, `git --config-env alias.…=…`), persistent
 * (`git config … alias.… …`) or `gh alias set` — is publish intent wherever it
 * stands, behind a wrapper or an inline payload too. The same goes for a section
 * renamed to `alias`, an include that pulls in a configuration file, `gh alias
 * import`, and an alias or an include injected through git's ENVIRONMENT
 * configuration: an ASSIGNMENT anywhere in the command of
 * `GIT_CONFIG_KEY_<n>=alias.…` or of `GIT_CONFIG_PARAMETERS='…'` (which
 * carries whole `key=value` entries). A `git config` READ of an alias
 * (`git config --get alias.p`) is not a definition and runs.
 *
 * A static `echo` / `printf` piped into a shell with no `-c` argument runs its
 * text, so the text is classified too; `printf` has its format applied
 * (`printf '%s' 'gh pr merge 1'`, with the format's escapes decoded). A pipe
 * into a shell, or an interpreter reading code from stdin, from ANY other
 * writer (`cat deploy.sh | bash`, `curl … | sh`, `… | base64 -d | sh`) cannot
 * be read and is refused as unresolvable for every worker.
 *
 * Pure and synchronous — no shell, no network, no I/O: a refusal means nothing
 * was executed. Reads are the controls and are pinned in the replay test:
 * `gh api repos/<o>/<r>/pulls/<n>`, `gh pr view <n>`,
 * `gh api graphql -f query='query { … }'` and `gh api -X GET search/issues -f q=…`
 * all pass. A COMMAND THAT IS NOT A STRING is refused by run_command before
 * anything runs, for every caller.
 *
 * LIMITS (documented, not silent; each is listed in the PBG-1 table in
 * docs/FRAMEWORK_BACKLOG.md):
 *   - an alias that ALREADY exists when the command runs (`git p origin main`,
 *     `gh m 1`) is not followed; nor is other git configuration, set before the
 *     command, that makes git run a program (a pager, an editor, an SSH command);
 *   - a script FILE that merges internally, a package script (`npm run <script>`),
 *     a make target; CODE an interpreter runs (`node -e`, `python -c`, `awk`);
 *     clients other than git / gh / curl, and for curl only a merge call;
 *   - a command run in another container or on another machine with no command
 *     on this line (`docker exec`, `kubectl exec`);
 *   - a shell wrapper nested past two levels; a process substitution.
 *
 * STANCE ON WHAT IS NOT PUBLISHING (not refused here, on purpose):
 *   - a LOCAL ref change (`git update-ref`, `git symbolic-ref`, `git branch -f`,
 *     a `git fetch` whose refspec rewrites a local branch, `git checkout`,
 *     `git stash`) changes no remote. A read-only worker's local git writes are
 *     that role's own limit, not this guard's;
 *   - a command that PRINTS a credential (`gh auth token`, `printenv`,
 *     `git credential fill`, reading `.git/config` or `/proc/self/environ`) is a
 *     disclosure question, tracked separately in the backlog — not a merge.
 */

/** A worker role's posture, as the run_command guard needs it. */
export interface WorkerPosture {
  /** The worker role's name (the refusal message and the guard-strike metric). */
  role: string;
  /** False ⇒ every publish intent is refused before anything runs. */
  publish: boolean;
  /** False ⇒ `gh` calls that are not reads are refused too. */
  writesWorktree: boolean;
}

/** A `gh` call this classifier flags. */
export interface RemoteWriteHit {
  /** Short label — the refusal envelope's `matched` field and the metric's `matched`. */
  what: string;
  /** What to do instead. */
  redirect: string;
  /** True when the call would merge or publish, not merely write. */
  publish: boolean;
}

const PUBLISH_REDIRECT =
  'merge through the merge_pull_request tool — it verifies CI/verify-chain/secrets on fresh API evidence, refuses nothing-changed retries, and only reports success after GitHub confirms merged:true';

const MERGE_ENDPOINT_REDIRECT =
  'a raw REST merge bypasses every gate and GitHub has no dry-run flag for it: merge through the merge_pull_request tool — it verifies CI/verify-chain/secrets deterministically and confirms merged:true itself';

const READ_ONLY_REDIRECT =
  "this role may only READ from GitHub through gh: a plain gh api GET (no parameters and no method other than GET, e.g. gh api repos/<owner>/<repo>/pulls/<n>), a GraphQL query that is not a mutation (gh api graphql -f query='query { … }'), gh pr view/list/diff/checks, gh run list/view. Hand the write to the orchestrator";

// ── Shell-level scanning ───────────────────────────────────────────────────────

/** Characters that end one simple command and start another (outside quotes). */
const SEGMENT_BREAK = new Set([';', '&', '|', '\n', '\r', '(', ')', '`']);

/**
 * `\<newline>` (also `\<CR><LF>`): the shell removes both characters, so a line
 * continuation JOINS two lines into one command — it is never a command break.
 * Returns the length to skip, or 0 when this backslash is not a continuation.
 */
function continuationLength(s: string, i: number): number {
  if (s.charAt(i) !== '\\') return 0;
  if (s.charAt(i + 1) === '\r' && s.charAt(i + 2) === '\n') return 3;
  return s.charAt(i + 1) === '\n' ? 2 : 0;
}

/** The `)` that closes the `(` at `openIdx` (quote- and nest-aware), or -1. */
function matchingParen(s: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < s.length) {
    const ch = s.charAt(i);
    if (ch === '\\') {
      i += 2;
    } else if (ch === "'") {
      const close = s.indexOf("'", i + 1);
      i = close === -1 ? s.length : close + 1;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < s.length && s.charAt(j) !== '"') {
        j += s.charAt(j) === '\\' ? 2 : 1;
      }
      i = j < s.length ? j + 1 : s.length;
    } else if (ch === '(') {
      depth++;
      i++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
      i++;
    } else {
      i++;
    }
  }
  return -1;
}

/**
 * One simple-command segment: its text, and the offsets in that text where a
 * command substitution was removed from INSIDE it. Inside double quotes
 * (`"$(cmd) x"`, `` "`cmd` x" ``) a substitution is a command of its own and is
 * emitted as its own segment, so the text here no longer shows it — while the
 * shell still puts its output into this word. An unquoted `$(…)` that the
 * segment break cuts off leaves the same trace: a `$` that ends the text.
 */
interface SegmentPart {
  text: string;
  holes: number[];
  /** True only when a pipe operator (`|` or `|&`) directly connects the previous segment's stdout to this segment's stdin. */
  pipedFromPrev?: boolean;
}

/**
 * Splits a shell command into its simple-command segments, quote-aware. A
 * command substitution is a command of its own EVEN inside double quotes
 * (`"$(gh api …/merge --method PUT)"`), so its text is emitted as segments too,
 * right after the segment (or pipeline) that contains it.
 */
function splitSegments(command: string): SegmentPart[] {
  const out: SegmentPart[] = [];
  const n = command.length;
  let cur = '';
  /** Offsets in `cur` where a substitution was removed. */
  let holes: number[] = [];
  /** Substitution segments opened INSIDE the current segment — emitted right after its pipeline ends. */
  let pending: SegmentPart[] = [];
  /** Substitution segments deferred while inside an active `a | b | c` pipeline so pipe adjacency stays intact. */
  let pipelinePending: SegmentPart[] = [];
  /** True when the next emitted segment receives stdin directly from the previous segment via `|` or `|&`. */
  let nextPiped = false;
  /** True between an unquoted opening backtick and its closing one. */
  let inBacktick = false;
  let i = 0;
  const pushCur = (continuesPipe = false, preservePipeAcrossEmpty = false): void => {
    if (cur.trim()) {
      const text = cur.trim();
      const lead = cur.length - cur.trimStart().length;
      // A hole in leading whitespace cannot exist; one in trailing whitespace is the end of the text.
      out.push({
        text,
        holes: holes.map((h) => Math.min(Math.max(h - lead, 0), text.length)),
        ...(nextPiped ? { pipedFromPrev: true } : {}),
      });
      nextPiped = continuesPipe;
    } else if (!continuesPipe && !preservePipeAcrossEmpty) {
      nextPiped = false;
    }
    if (continuesPipe || (preservePipeAcrossEmpty && nextPiped)) {
      pipelinePending.push(...pending);
    } else {
      out.push(...pipelinePending, ...pending);
      pipelinePending = [];
    }
    pending = [];
    cur = '';
    holes = [];
  };
  while (i < n) {
    const cont = continuationLength(command, i);
    if (cont) {
      i += cont;
      continue;
    }
    const ch = command.charAt(i);
    if (ch === '\\') {
      cur += command.slice(i, i + 2);
      i += 2;
    } else if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? n : end + 1;
      cur += command.slice(i, stop);
      i = stop;
    } else if (ch === '"') {
      cur += '"';
      let j = i + 1;
      while (j < n && command.charAt(j) !== '"') {
        const innerCont = continuationLength(command, j);
        if (innerCont) {
          j += innerCont;
          continue;
        }
        const inner = command.charAt(j);
        if (inner === '\\') {
          cur += command.slice(j, j + 2);
          j += 2;
        } else if (inner === '$' && command.charAt(j + 1) === '(') {
          const close = matchingParen(command, j + 1);
          const end = close === -1 ? n : close;
          pending.push(...splitSegments(command.slice(j + 2, end)));
          holes.push(cur.length);
          j = close === -1 ? n : close + 1;
        } else if (inner === '`') {
          const close = command.indexOf('`', j + 1);
          const end = close === -1 ? n : close;
          pending.push(...splitSegments(command.slice(j + 1, end)));
          holes.push(cur.length);
          j = close === -1 ? n : close + 1;
        } else {
          cur += inner;
          j++;
        }
      }
      cur += '"';
      i = j + 1;
    } else if ((ch === '$' || ch === '<' || ch === '>') && command.charAt(i + 1) === '(') {
      // Unquoted command substitution `$(...)` or process substitution `<(...)` / `>(...)`:
      // extract the inner command(s) into `pending` (same as double-quoted `$(...)`) and
      // leave a single cut-marked sentinel char in `cur` so expansions in program/verb/endpoint
      // position (`$(echo gh) pr merge`, `git $(echo push)`) stay refused while trailing
      // arguments after `)` (`git diff $(git merge-base origin/main $OLD) $OLD`) remain
      // arguments of the same command instead of splitting `$OLD` into a fake program.
      const close = matchingParen(command, i + 1);
      const end = close === -1 ? n : close;
      pending.push(...splitSegments(command.slice(i + 2, end)));
      holes.push(cur.length);
      cur += '$';
      i = close === -1 ? n : close + 1;
    } else if (ch === '|') {
      const next = command.charAt(i + 1);
      if (next === '|') {
        // Logical OR (`||`): not a pipe.
        pushCur(false);
        i += 2;
      } else if (next === '&') {
        // Bash `|&`: pipes stdout+stderr into the next segment's stdin.
        pushCur(true);
        i += 2;
      } else {
        pushCur(true);
        i++;
      }
    } else if (ch === '&' && command.charAt(i + 1) === '&') {
      pushCur(false);
      i += 2;
    } else if (SEGMENT_BREAK.has(ch)) {
      // `…query=$(cmd)`: the `(` ends this segment right after the `$`, and the
      // substitution's output joins this word.
      if (ch === '(' && cur.endsWith('$')) holes.push(cur.length);
      // `` eval `cat cmd.sh` ``: the OPENING backtick ends this segment; the command between the backticks is the next one.
      if (ch === '`') {
        inBacktick = !inBacktick;
        if (inBacktick) holes.push(cur.length);
      }
      // Keep pipe linkage across `cmd | (sh)` and `cmd |\n sh` where no segment stood between `|` and `(` / newline.
      const preservePipe = nextPiped && !cur.trim() && (ch === '(' || ch === '\n' || ch === '\r');
      pushCur(false, preservePipe);
      i++;
    } else {
      cur += ch;
      i++;
    }
  }
  pushCur();
  return out;
}

/** The simple-command segments of a command, as text. */
export function shellSegments(command: string): string[] {
  return splitSegments(command).map((part) => part.text);
}

/** One token of a simple command: its text (quotes dropped) and whether the shell REPLACES part of it. */
interface MarkedToken {
  text: string;
  /** True when an expansion OUTSIDE SINGLE QUOTES sits in this token (`$OP`, `${X}`, `$(…)`, a backtick): the text is not what the shell passes on. */
  expanded: boolean;
  /** True when a command substitution was REMOVED from this token (`"$(cmd)"`): its output is not in the text at all. */
  cut: boolean;
}

/** True when the `$` at `i` opens an expansion (`$OP`, `${X}`, `$1`, `$@`); a lone `$` is a literal character. */
function opensExpansion(s: string, i: number): boolean {
  return s.charAt(i) === '$' && /^[A-Za-z_{(*@#?$!0-9-]/.test(s.charAt(i + 1));
}

/** Tokenises one simple-command segment: quote-aware, quotes dropped, adjacent parts joined. */
export function shellTokens(segment: string): string[] {
  return markedShellTokens(segment).filter((t) => t.text !== '').map((t) => t.text);
}

/**
 * The same tokens, each with the mark "the shell changes this text before the
 * program reads it". `holes` are the offsets where a substitution was removed
 * from the segment (`"$(cmd) x"`): the token that contains one is marked too.
 * `preExpanded`: the OUTER shell already expanded this text (an `eval` payload
 * built from an expanded token), so a `$` between single quotes was expanded too.
 */
function markedShellTokens(segment: string, holes: readonly number[] = [], preExpanded = false): MarkedToken[] {
  const out: MarkedToken[] = [];
  const n = segment.length;
  const removed = holes.length ? new Set(holes) : undefined;
  let tok = '';
  let expanded = false;
  let cut = false;
  let i = 0;
  const flush = (): void => {
    // A token that is ONLY a removed substitution (`"$(cmd)"`) is empty — and still a token.
    if (tok || expanded) out.push({ text: tok, expanded, cut });
    tok = '';
    expanded = false;
    cut = false;
  };
  while (i < n) {
    if (removed?.has(i)) {
      expanded = true;
      cut = true;
    }
    const cont = continuationLength(segment, i);
    if (cont) {
      i += cont;
      continue;
    }
    const ch = segment.charAt(i);
    if (ch === '\\') {
      tok += segment.slice(i + 1, i + 2);
      i += 2;
    } else if (ch === "'") {
      const end = segment.indexOf("'", i + 1);
      const inner = segment.slice(i + 1, end === -1 ? n : end);
      // A payload the OUTER shell already expanded (`eval "… '$OP …'"`): its single quotes were
      // ordinary characters there, so every `$` inside was expanded before this text existed.
      if (preExpanded && /\$[A-Za-z_{(*@#?$!0-9-]/.test(inner)) expanded = true;
      tok += inner;
      i = end === -1 ? n : end + 1;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (removed?.has(j)) {
          expanded = true;
          cut = true;
        }
        if (segment.charAt(j) === '"') break;
        const innerCont = continuationLength(segment, j);
        if (innerCont) {
          j += innerCont;
          continue;
        }
        // `\$` inside double quotes is a literal dollar: the shell expands nothing there.
        const escaped = segment.charAt(j) === '\\';
        if (escaped) j++;
        if (!escaped && (opensExpansion(segment, j) || segment.charAt(j) === '`')) expanded = true;
        tok += segment.charAt(j);
        j++;
      }
      i = j + 1;
    } else if (/\s/.test(ch)) {
      flush();
      i++;
    } else if (ch === '$' && segment.charAt(i + 1) === "'") {
      // ANSI-C quoting (`$'pu\x73h'`, `$'mer\x67e'`): the shell DECODES the escapes, so the
      // verb or the endpoint the program reads is the decoded text. It is decoded
      // here the same way; a word that does not decode to plain ASCII (a code point
      // outside it, a `\cX` control character, a dangling backslash) is not text
      // this classifier can compare and stays marked as changed by the shell.
      const close = ansiCClosingQuote(segment, i + 2);
      const end = close === -1 ? n : close;
      const decoded = decodeAnsiC(segment.slice(i + 2, end));
      if (decoded === null) expanded = true;
      else tok += decoded;
      i = end + 1;
    } else if (ch === '$' && segment.charAt(i + 1) === '"') {
      // Locale translation (`$"…"`) rewrites the text: the characters on the line
      // are not the ones passed on. The quote that follows is read as usual.
      expanded = true;
      i++;
    } else {
      if (opensExpansion(segment, i) || ch === '`') expanded = true;
      tok += ch;
      i++;
    }
  }
  // A substitution removed at the very end (`…query=$(cmd)`) belongs to the last token.
  if (removed?.has(n)) {
    expanded = true;
    cut = true;
  }
  flush();
  return out;
}

// ── Program + wrapper parsing ──────────────────────────────────────────────────

/** The `'` that closes the ANSI-C word opening at `from` (a backslash escapes the next character), or -1. */
function ansiCClosingQuote(s: string, from: number): number {
  for (let j = from; j < s.length; j++) {
    if (s.charAt(j) === '\\') j++;
    else if (s.charAt(j) === "'") return j;
  }
  return -1;
}

const ANSI_C_SIMPLE: Record<string, string> = { a: '\x07', b: '\x08', e: '\x1b', E: '\x1b', f: '\x0c', n: '\n', r: '\r', t: '\t', v: '\x0b', '\\': '\\', "'": "'", '"': '"', '?': '?' };

/**
 * The text bash makes of the body of an ANSI-C quoted word, decoded the way
 * the shell decodes it (`\n`, `\xHH`, `\nnn`, `\uHHHH`, `\UHHHHHHHH`; an
 * escape bash does not know keeps its backslash). Null when the result is not
 * plain ASCII text this classifier may compare.
 */
function decodeAnsiC(inner: string): string | null {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = inner.charAt(i + 1);
    const simple = ANSI_C_SIMPLE[next];
    if (simple !== undefined) {
      out += simple;
      i++;
      continue;
    }
    const digits = (from: number, max: number): string => inner.slice(i + from, i + from + max);
    let m = /^[0-7]{1,3}/.exec(digits(1, 3));
    let width = 1;
    if (!m && next === 'x') { m = /^[0-9a-fA-F]{1,2}/.exec(digits(2, 2)); width = 2; }
    if (!m && next === 'u') { m = /^[0-9a-fA-F]{1,4}/.exec(digits(2, 4)); width = 2; }
    if (!m && next === 'U') { m = /^[0-9a-fA-F]{1,8}/.exec(digits(2, 8)); width = 2; }
    if (m) {
      // Octal escapes are one character wide (`\nnn`); hex escapes start after `x`, `u` or `U`.
      out += String.fromCharCode(parseInt(m[0], width === 1 ? 8 : 16));
      i += m[0].length + (width - 1);
      continue;
    }
    // `\cX` is a control character, and a backslash with nothing after it is not
    // a complete word: neither is text to compare.
    if (next === 'c' || next === '') return null;
    out += ch + next;
    i++;
  }
  // Round 7 (ticket bf7f526f): a NUL ends a C string. bash cuts the word AT the NUL and
  // drops the rest before the program is started — read back from process.argv under
  // bash 5.2.15: `$'push\0'` is `push`, `$'pu\0sh'` is `pu`, `$'push\0junk'` is `push`.
  // So `git $'push\0' origin HEAD` IS `git push origin HEAD`. The decoded text is cut
  // the same way: the verb compared here is the verb the program receives.
  const nul = out.indexOf('\0');
  if (nul !== -1) out = out.slice(0, nul);
  return /^[\x00-\x7f]*$/.test(out) ? out : null;
}

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function basenameOf(token: string): string {
  const base = token.slice(token.lastIndexOf('/') + 1);
  return base.toLowerCase().endsWith('.exe') ? base.slice(0, -4) : base;
}

/** Splits a flag token into its name and its inline value (`--method=PUT`, `-XPUT`, `-I{}`). */
function splitFlag(token: string): { name: string; inline?: string } {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    return eq === -1 ? { name: token } : { name: token.slice(0, eq), inline: token.slice(eq + 1) };
  }
  if (token.length > 2) return { name: token.slice(0, 2), inline: token.slice(2).replace(/^=/, '') };
  return { name: token };
}

/** The programs whose calls this classifier reads. */
function isGhOrGit(token: string): boolean {
  const base = basenameOf(token);
  return base === 'gh' || base === 'git';
}

/**
 * A wrapper program and the options that take a SEPARATE value. Every other
 * option is boolean. An option the table does not know may take a value, so the
 * next token is consumed as its value — unless that token is a program of
 * interest: `sudo --non-interactive gh pr merge` must still find `gh`.
 */
interface WrapperSpec { short: string[]; long: string[] }
const WRAPPER_SPECS: Record<string, WrapperSpec> = {
  sudo: { short: ['u', 'g', 'h', 'C', 'D', 'p', 'r', 't', 'U'], long: ['user', 'group', 'host', 'chroot', 'chdir', 'prompt', 'role', 'type', 'other-user'] },
  env: { short: ['u', 'C', 'S'], long: ['unset', 'chdir', 'split-string'] },
  nice: { short: ['n'], long: ['adjustment'] },
  exec: { short: ['a'], long: ['name'] },
  xargs: { short: ['I', 'n', 'L', 'd', 'E', 'P', 's', 'R'], long: ['replace', 'max-lines', 'max-args', 'delimiter', 'eof', 'max-procs', 'max-chars'] },
  nohup: { short: [], long: [] },
  time: { short: ['f', 'o'], long: ['format', 'output'] },
};
const TIMEOUT_SPEC: WrapperSpec = { short: ['s', 'k'], long: ['signal', 'kill-after'] };

/** Index of the first token after a wrapper's options (`--` included). */
function skipOptions(tokens: readonly string[], i: number, spec: WrapperSpec): number {
  while (i < tokens.length) {
    const tok = tokens[i] ?? '';
    if (tok === '--') return i + 1;
    if (!tok.startsWith('-') || tok === '-') break;
    const { name, inline } = splitFlag(tok);
    if (inline === undefined && (name.startsWith('--') ? spec.long.includes(name.slice(2)) : spec.short.includes(name.slice(1)))) {
      i += 2;
      continue;
    }
    if (inline === undefined && name.startsWith('--')) {
      const next = tokens[i + 1];
      i += next !== undefined && !next.startsWith('-') && !isGhOrGit(next) ? 2 : 1;
      continue;
    }
    i++;
  }
  return i;
}

/** Shells whose `-c '<payload>'` is an inline command this classifier can read (bounded). */
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

/** The inline command of a `sh -c '<payload>'` invocation, or undefined (a script FILE operand). */
function shellPayload(args: readonly string[]): string | undefined {
  let i = 0;
  while (i < args.length) {
    const tok = args[i] ?? '';
    if (tok === '--') {
      i++;
      continue;
    }
    if (tok === '-o' || tok === '-O' || tok === '--rcfile') {
      i += 2; // an option that takes a separate value
      continue;
    }
    if (tok === '-c' || tok === '--command') return args[i + 1];
    if (tok.length > 2 && /^-[a-zA-Z]*c$/.test(tok)) return args[i + 1]; // -ec, -lc, -eu -c is separate
    if (tok.startsWith('-')) {
      i++;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/**
 * A token that may expand to a DIFFERENT program or verb than the one written:
 * `$GH pr merge 1`, `git $X origin HEAD`. The expansion cannot be resolved from
 * the command text, so a worker must not run the segment on the assumption
 * that the written words are the whole command. `git push "$URL"` — a
 * variable in an argument the verb already fixes — is not one: the verb is known.
 */
function hasUnresolvedExpansion(token: string): boolean {
  if (token.includes('$(') || token.includes('`')) return true; // a command substitution
  // `$GH`, `${GH}`, `$1`, `$@`, `$*`, `$$`, `$?`, and an IFS expansion anywhere in the word.
  return /\$/.test(token);
}

/** The program of one segment and its arguments; wrappers see through to the command they run. */
function programAndArgs(tokens: readonly string[]): { program: string; args: string[] } | null {
  let i = 0;
  for (;;) {
    while (i < tokens.length && ASSIGNMENT_RE.test(tokens[i] ?? '')) i++;
    if (i >= tokens.length) return null;
    let program = basenameOf(tokens[i] ?? '');
    i++;
    // `busybox <applet> …` runs the applet: the applet is the program (`busybox sh -c '…'`).
    if (program === 'busybox' && i < tokens.length) {
      program = basenameOf(tokens[i] ?? '');
      i++;
    }
    if (program === 'timeout') {
      i = skipOptions(tokens, i, TIMEOUT_SPEC);
      if (i < tokens.length) i++; // the duration
    } else if (program === 'command' || program === 'builtin') {
      // `command gh …` and `builtin eval "…"` run the command they name;
      // `command -v gh` only asks whether gh exists.
      if (i < tokens.length) {
        const next = tokens[i] ?? '';
        if (next === '--') i++;
        else if (next.startsWith('-')) return null;
      }
    } else {
      const spec = WRAPPER_SPECS[program];
      if (!spec) return { program, args: tokens.slice(i) };
      i = skipOptions(tokens, i, spec);
    }
  }
}

// ── gh argument parsing ────────────────────────────────────────────────────────

/**
 * gh flags that take a value — for `gh api` every such flag, plus the two
 * persistent flags that may precede a command's subcommand (`-R/--repo`,
 * `--hostname`). Anything else is read as a boolean flag.
 */
const GH_VALUE_FLAGS = new Set([
  '-X', '--method', '-f', '--raw-field', '-F', '--field', '-H', '--header',
  '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '--input', '--hostname',
  '-R', '--repo',
]);
/** `gh api` flags that add request parameters: gh answers with POST unless told otherwise. */
const GH_PARAM_FLAGS = new Set(['-f', '--raw-field', '-F', '--field', '--input']);
/** gh subcommand verbs, read or write — an unknown long flag never swallows one as its value. */
const GH_VERBS = new Set([
  'view', 'list', 'diff', 'checks', 'status', 'download', 'verify', 'watch', 'merge', 'close',
  'edit', 'create', 'ready', 'reopen', 'comment', 'review', 'delete', 'lock', 'unlock', 'pin',
  'unpin', 'transfer', 'update-branch', 'checkout', 'upload', 'set', 'cancel', 'rerun', 'run',
  'enable', 'disable', 'add', 'fork', 'rename', 'archive', 'sync', 'develop', 'copy', 'link',
  'unlink', 'import', 'clone', 'logout', 'login', 'refresh',
]);

/** The endpoint of GitHub's "merge a pull request" / "merge a branch" REST calls. */
const MERGE_ENDPOINT_RE = /^\/?(?:https?:\/\/[^/\s]+\/)?repos\/[^/\s]+\/[^/\s]+\/(?:pulls\/[^/\s]+\/merge|merges)\/?(?:[?#].*)?$/i;
/** The GraphQL endpoint, relative, slash-prefixed or a full URL. */
const GRAPHQL_ENDPOINT_RE = /^\/?(?:https?:\/\/[^/\s]+\/)?graphql\/?(?:[?#].*)?$/i;
/**
 * An endpoint path as a router reads it, for the endpoint match below (round 7,
 * ticket bf7f526f): percent-encoding decoded, `.` and `..` segments resolved,
 * repeated slashes joined, lower-cased, without a query or a fragment — so an
 * endpoint spelled `…/pulls/4105/%6derge` is compared as `…/pulls/4105/merge`.
 * (Read back from GitHub at gh 2.100.0: a percent-encoded segment is answered
 * 404, so the encoding does not reach the merge route today. It is decoded
 * anyway — the match must not depend on a router staying strict.)
 */
function normalizedApiPath(arg: string): string {
  let path = arg;
  for (let round = 0; round < 3 && /%[0-9a-fA-F]{2}/.test(path); round++) {
    let decoded: string;
    try { decoded = decodeURIComponent(path); } catch { break; } // a malformed escape is left as it is
    if (decoded === path) break;
    path = decoded;
  }
  path = path.toLowerCase().split(/[?#]/)[0] ?? '';
  const origin = /^https?:\/\/[^/]+/.exec(path)?.[0] ?? '';
  const segments: string[] = [];
  for (const segment of path.slice(origin.length).split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') { segments.pop(); continue; }
    segments.push(segment);
  }
  return `${origin}/${segments.join('/')}`;
}
/**
 * A GraphQL write operation: strings AND comments are removed first, then the
 * document is walked for a top-level `mutation` keyword — with or without an
 * operation NAME, a variable list or directives (`mutation ClosePr @audited {
 * … }`, `mutation Up($input: UpdatePullRequestInput!) { … }`).
 */
const GRAPHQL_COMMENT_RE = /#[^\r\n]*/g;
/** The GraphQL fields that merge a pull request or a branch, or arm an auto-merge (named in a query's text — still publish intent). */
const GRAPHQL_MERGE_FIELD_RE = /\b(?:mergePullRequest|mergeBranch|enablePullRequestAutoMerge)\b/;

/** True when the GraphQL document defines a `mutation` operation at its top level (brace depth 0). */
function graphqlHasMutation(operationText: string): boolean {
  let depth = 0;
  let i = 0;
  while (i < operationText.length) {
    const ch = operationText.charAt(i);
    if (ch === '{') {
      depth++;
      i++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < operationText.length && /[\w]/.test(operationText.charAt(j))) j++;
      const word = operationText.slice(i, j);
      // Inside a selection set the same word is a FIELD name, never an operation;
      // at the top level, `fragment mutation on T { … }` NAMES a fragment `mutation`
      // and is not an operation keyword either — only the name right after
      // `fragment` is skipped, and the scan continues (a mutation may follow it).
      if (depth === 0 && word === 'fragment') {
        i = j;
        while (i < operationText.length && /\s/.test(operationText.charAt(i))) i++;
        while (i < operationText.length && /[\w]/.test(operationText.charAt(i))) i++;
        continue;
      }
      if (depth === 0 && word === 'mutation') return true;
      i = j;
    } else {
      i++;
    }
  }
  return false;
}

const GRAPHQL_STRING_RE = /"""[\s\S]*?"""|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g;

/** gh commands that only read, whatever follows (`gh search prs …`, `gh status`). */
const GH_READ_ONLY_COMMANDS = new Set(['status', 'version', 'help', 'search']);
/**
 * The command words a stock gh build HAS (read back from `gh help`, gh 2.100.0,
 * ticket bf7f526f round 8): CORE + GITHUB ACTIONS + ADDITIONAL commands, plus the
 * root `help` / `version`. Anything else is an ALIAS or an extension — its
 * expansion is not on the command line, so it FAILS CLOSED (never assumed a
 * read). Ground truth probed at gh 2.100.0: `gh alias set` refuses to shadow a
 * built-in even with `--clobber` ("already a gh command or extension"), so an
 * alias can only ADD a word — refusing every unknown word closes the whole
 * configured-alias class without reading anyone's config. gh ships one default
 * alias itself (`co: pr checkout`); help TOPICS (`gh reference`, …) are not
 * commands — `gh help <topic>` is the read path, a bare topic word fails closed.
 */
const GH_BUILTIN_COMMANDS = new Set([
  // CORE COMMANDS
  'auth', 'browse', 'codespace', 'discussion', 'gist', 'issue', 'org', 'pr', 'project', 'release', 'repo', 'skill',
  // GITHUB ACTIONS COMMANDS
  'cache', 'run', 'workflow',
  // ADDITIONAL COMMANDS
  'agent-task', 'alias', 'api', 'attestation', 'completion', 'config', 'copilot', 'extension', 'gpg-key', 'label',
  'licenses', 'preview', 'ruleset', 'search', 'secret', 'ssh-key', 'status', 'variable',
  // root pseudo-commands
  'help', 'version',
]);
/** gh subcommand verbs that never change GitHub's state. */
const GH_READ_VERBS = new Set(['view', 'list', 'diff', 'checks', 'status', 'download', 'verify', 'watch']);

/** One parsed `gh` invocation: its tokens after the program. */
interface GhCall {
  /** The gh command (`pr`, `api`, …); undefined when gh ran with no command. */
  command?: string;
  /** The subcommand (`merge`, `view`, …); undefined when absent. */
  sub?: string;
  /** `gh api`: the endpoint argument. */
  endpoint?: string;
  /** `gh api`: the method gh will send — WRITE when parameters force a POST. */
  method?: 'GET' | 'HEAD' | 'WRITE';
  /** `gh api`: the request body is read from a file or stdin, so it cannot be inspected. */
  input?: boolean;
  /** `gh api`: an argument that IS a merge endpoint, wherever it stands among the arguments. */
  mergeEndpoint?: boolean;
  /** `gh api`: an argument that IS the GraphQL endpoint, wherever it stands. */
  graphql?: boolean;
  /** `gh api graphql`: the query text carried by the parameters, when it is on the command line. */
  queryText?: string;
  /** The query text passes through a shell expansion, so what gh receives is not this text (`-f query="$OP M { … }"`). */
  queryExpanded?: boolean;
  /** The program or the verb is a shell expansion this classifier cannot resolve (`$GH pr merge 1`, `git $X …`). */
  unresolved?: boolean;
  /** Why an unresolved call cannot be read, when it is not an expansion in a program or verb. */
  reason?: string;
  /** `gh api`: the endpoint argument passes through a shell expansion, so the endpoint gh receives is not this text. */
  endpointExpanded?: boolean;
}

/**
 * The text a static `echo` / `printf` hands to a shell through a pipe. A shell
 * with no `-c` argument reads its commands from standard input, so
 * `echo "gh pr merge 1" | sh` runs the quoted text; unquoted, the words are
 * separate arguments and are joined back with single spaces.
 *
 * `printf` applies its FORMAT to its values: `printf '%s' 'gh pr merge 1'`
 * prints the value. Only `%s` and `%%` are rendered here — any other conversion
 * formats a number, quotes, or (in bash) a date, and the result is not text
 * this classifier can read.
 *
 * EVERY pipeline in the command is read on its own: an earlier harmless
 * pipeline must not hide a later one. A writer whose text cannot be known from
 * the command (a variable, a substitution, an escape sequence the shell would
 * interpret, a conversion that is not `%s`) yields nothing. The text must be
 * static for it to be classified; when it is not, the shell still reads it
 * from stdin — see `hasUnresolvedPipe`.
 */
function staticWriterText(writer: string, args: readonly string[]): string | undefined {
  // Every token must be STATIC: a variable or a substitution makes it unknowable.
  if (args.some((t) => t.includes('$') || t.includes('`'))) return undefined;
  if (writer === 'echo') {
    let rest = args;
    // `echo -n "text"`: the flag only suppresses the newline, the text is the same.
    while (rest[0] === '-n') rest = rest.slice(1);
    // Another option (`-e`) would interpret escapes, and a backslash is printed literally or not.
    if (rest.some((t) => t.startsWith('-') || t.includes('\\'))) return undefined;
    return rest.join(' ');
  }
  const rawFormat = args[0];
  // The format is not an option, and no other option may stand before the values.
  if (rawFormat === undefined || rawFormat.startsWith('-') || args.slice(1).some((t) => t === '--')) return undefined;
  // The format's escapes are the shell's own (`printf 'gh pr m\x65rge 1\n'`): decoded the
  // same way, so the text read here is the text printed.
  const format = decodeAnsiC(rawFormat);
  if (format === null) return undefined;
  if (!format.includes('%')) return format;
  if (/%[^s%]/.test(format) || format.endsWith('%')) return undefined;
  const values = args.slice(1);
  let text = '';
  // printf reuses its format while values remain (`printf '%s\n' a b`).
  for (let used = 0; ; ) {
    let took = 0;
    for (const piece of format.split(/(%s|%%)/)) {
      if (piece === '%s') {
        text += values[used + took] ?? '';
        took++;
      } else if (piece === '%%') text += '%';
      else text += piece;
    }
    used += took;
    if (took === 0 || used >= values.length) return text;
  }
}

/**
 * A program that runs the COMMANDS it reads from standard input: a shell with
 * no `-c` payload and no script file, an interpreter with no script or inline
 * code (`cat x | node`, but not `cat x | node -e '…'` or `python -m json.tool`),
 * `script` / `su` / `runuser` with no command of their own.
 */
const STDIN_CODE_READERS = new Set(['node', 'python', 'python3', 'perl', 'ruby', 'php', 'lua', 'deno', 'bun', 'tclsh', 'osascript', 'powershell', 'pwsh']);

function readsCommandsFromStdin(program: string, args: readonly string[]): boolean {
  if (STDIN_CODE_READERS.has(program)) return !args.some((a) => a !== '-' && !a.startsWith('-'));
  if (SHELLS.has(program) || SHELL_RUNNERS.has(program)) return inlinePayload(program, args) === undefined;
  return false;
}

/**
 * The receiver of the pipeline that starts at segment `s` — a program that runs
 * commands from stdin — behind pass-through stages (`tee`, `cat`) and wrappers
 * (`| sudo sh`); or null. A shell that carries its own `-c` payload does NOT
 * read stdin, so it is not a receiver.
 */
function stdinCommandReceiver(
  parts: readonly SegmentPart[],
  s: number,
  requirePipe = true,
): { program: string; args: string[] } | null {
  let j = s + 1;
  while (
    j < parts.length
    && (!requirePipe || parts[j]?.pipedFromPrev === true)
    && ['tee', 'cat'].includes(basenameOf(shellTokens(parts[j]!.text)[0] ?? ''))
  ) j++;
  if (j >= parts.length || (requirePipe && parts[j]?.pipedFromPrev !== true)) return null;
  const receiver = programAndArgs(shellTokens(parts[j]!.text));
  if (receiver && readsCommandsFromStdin(receiver.program, receiver.args)) return receiver;
  // Round 7 (ticket bf7f526f): a PASS-THROUGH wrapper in front of the shell — `| setsid sh`,
  // `| stdbuf -o0 sh`, `| strace -o /tmp/t sh`, `| doas -u root sh`, `| flock /tmp/lock sh` —
  // hands the pipe on unchanged: the shell BEHIND it still reads its commands from stdin.
  // Every later position where a command can start is read as one, so an option the wrapper
  // table does not know cannot hide it.
  if (receiver && PASS_THROUGH_WRAPPERS.has(receiver.program)) {
    const behind = commandSpans(markedShellTokens(parts[j]!.text)).find((span) => readsCommandsFromStdin(span.program, span.args));
    if (behind) return { program: behind.program, args: behind.args };
  }
  return null;
}

/**
 * The static texts that `echo` / `printf` hand to a shell or an interpreter —
 * through a pipe (`echo "…" | sh`) or written to a script file executed right
 * after (`printf '%s' '…' > /tmp/p.sh && sh /tmp/p.sh`). Static text is only
 * flagged when the payload itself names a publish/write command, so scanning
 * across `&&`/`;` adds defense in depth with zero false positives on harmless text.
 */
function pipedShellPayloads(parts: readonly SegmentPart[]): string[] {
  const out: string[] = [];
  for (let s = 0; s < parts.length; s++) {
    const tokens = shellTokens(parts[s]!.text);
    const writer = basenameOf(tokens[0] ?? '');
    if (writer !== 'echo' && writer !== 'printf') continue;
    if (!stdinCommandReceiver(parts, s, false)) continue;
    const text = staticWriterText(writer, tokens.slice(1));
    if (text !== undefined && text.trim() !== '') out.push(text);
  }
  return out;
}

/**
 * A program that runs commands from stdin, fed by a REAL pipe (`|` or `|&`)
 * whose text this classifier could not read: the writer's text was not static,
 * or the writer is something else entirely (`cat deploy.sh | bash`, `curl … | sh`,
 * `… | base64 -d | sh`). Non-pipe separators (`&&`, `||`, `;`, newline) never
 * feed stdin into the following command (`git log -1 && node -v`,
 * `cat > /tmp/p.sh <<'EOF'...\nEOF\nbash /tmp/p.sh`) and must not false-positive here.
 */
function unresolvedPipeReason(parts: readonly SegmentPart[]): string | null {
  for (let s = 0; s < parts.length; s++) {
    const tokens = shellTokens(parts[s]!.text);
    if (tokens.length === 0 || !stdinCommandReceiver(parts, s, true)) continue;
    const writer = basenameOf(tokens[0] ?? '');
    const text = writer === 'echo' || writer === 'printf' ? staticWriterText(writer, tokens.slice(1)) : undefined;
    // A missing or EMPTY text means what the shell reads is not on this line.
    if (text !== undefined && text.trim() !== '') continue;
    return writer === 'echo' || writer === 'printf' ? 'shell expansion where a program or verb should be' : 'a pipe into a shell whose text cannot be read';
  }
  return null;
}

/** A word quoted so the tokeniser reads it back as the same word. */
function quoteWord(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

// ── Where a command starts inside one segment ─────────────────────────────────

/**
 * Wrapper programs that run the command named after their options and take no
 * command of their own. Their option grammar is not read: every later position
 * where a command can start is read as one, so an option the table does not
 * know cannot hide what follows.
 */
const PASS_THROUGH_WRAPPERS = new Set([
  'setsid', 'stdbuf', 'ionice', 'taskset', 'chrt', 'flock', 'strace', 'ltrace', 'unshare', 'nsenter', 'prlimit',
  'setpriv', 'doas', 'fakeroot', 'faketime', 'proxychains', 'proxychains4', 'torsocks', 'firejail',
  'dbus-run-session', 'systemd-run', 'catchsegv',
]);

/**
 * Programs that run a command somewhere this classifier cannot read it: in
 * another session (`tmux`, `screen`), on another machine (`ssh`), or built
 * from their own input (`parallel`, `at`, `batch`).
 */
const UNREADABLE_RUNNERS = new Set(['tmux', 'screen', 'ssh', 'parallel', 'env_parallel', 'sem', 'at', 'batch']);

/** Programs that take a command as ONE argument and run it through a shell. */
const SHELL_RUNNERS = new Set(['script', 'su', 'runuser', 'watch']);
const WATCH_SPEC: WrapperSpec = { short: ['n', 'c', 'b'], long: ['interval', 'color', 'colour', 'bold'] };

function isCommandStart(base: string): boolean {
  return isGhOrGit(base) || SHELLS.has(base) || base === 'eval' || SHELL_RUNNERS.has(base)
    || UNREADABLE_RUNNERS.has(base) || PASS_THROUGH_WRAPPERS.has(base);
}

/** One command this classifier reads, where it starts inside a segment. */
interface CommandSpan {
  program: string;
  args: string[];
  /** Position of the program among the segment's non-empty tokens. */
  at: number;
  /** The program's own token, with its expansion mark. */
  programMark: MarkedToken | undefined;
  /** The marks of every token after the program, empty tokens included. */
  after: MarkedToken[];
  /** True when `xargs` stands before the command: part of what it runs comes from its input. */
  viaXargs: boolean;
}

/**
 * Where the commands of one segment start. The first is what `programAndArgs`
 * finds (behind the wrappers whose options are tabled: `sudo`, `env`,
 * `timeout`, …). Behind a PASS-THROUGH wrapper every later token that can
 * start a command is one too: `setsid git -c alias.p=push p origin main`.
 */
function commandSpans(marked: readonly MarkedToken[]): CommandSpan[] {
  const nonEmpty = marked.map((t, idx) => ({ t, idx })).filter((e) => e.t.text !== '');
  const tokens = nonEmpty.map((e) => e.t.text);
  const parsed = programAndArgs(tokens);
  if (!parsed) return [];
  const at = tokens.length - parsed.args.length - 1;
  const spans: CommandSpan[] = [];
  const add = (k: number, program: string, args: string[]): void => {
    const entry = nonEmpty[k];
    if (!entry) return;
    spans.push({
      program, args, at: k, programMark: entry.t, after: marked.slice(entry.idx + 1),
      viaXargs: nonEmpty.slice(0, k).some((e) => basenameOf(e.t.text) === 'xargs'),
    });
  };
  add(at, parsed.program, parsed.args);
  if (PASS_THROUGH_WRAPPERS.has(parsed.program)
    // A shell-runner with no command of its own runs the command named after its options (`runuser -u nobody -- git push`).
    || (SHELL_RUNNERS.has(parsed.program) && inlinePayload(parsed.program, parsed.args) === undefined)) {
    for (let k = at + 1; k < tokens.length; k++) {
      const base = basenameOf(tokens[k] ?? '');
      if (isCommandStart(base)) add(k, base, tokens.slice(k + 1));
    }
  }
  return spans;
}

/**
 * The inline command a shell-runner program takes as ONE argument:
 *   - `eval`: its arguments joined (`eval --` ends the options);
 *   - a shell: `-c '<payload>'`, or the words after a here-string (`sh <<< "…"`),
 *     or undefined for a script FILE operand;
 *   - `script`, `su`, `runuser`: `-c '<payload>'` (`-qc` too);
 *   - `watch`: the command after its options.
 */
function commandFlagPayload(args: readonly string[], valueLetters: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i] ?? '';
    if (tok === '-c' || tok === '--command') return args[i + 1];
    if (tok.startsWith('--command=')) return tok.slice('--command='.length);
    if (tok.startsWith('--')) {
      // `--log-out <file>`: the value is a file, not the command.
      if (i + 1 < args.length && (args[i + 1] ?? '') !== undefined && !(args[i + 1] ?? '').startsWith('-')) i++;
      continue;
    }
    const cluster = /^-([A-Za-z]+)(=(.*))?$/.exec(tok);
    if (!cluster) continue;
    for (let c = 0; c < cluster[1]!.length; c++) {
      const letter = cluster[1]!.charAt(c);
      if (letter === 'c') return cluster[3] ?? (c + 1 < cluster[1]!.length ? cluster[1]!.slice(c + 1) : args[i + 1]);
      // An option whose value follows in the same token or the next one.
      if (valueLetters.includes(letter)) {
        if (cluster[3] !== undefined || c + 1 < cluster[1]!.length) break;
        if (i + 1 < args.length && !(args[i + 1] ?? '').startsWith('-')) i++;
        break;
      }
    }
  }
  return undefined;
}

function inlinePayload(program: string, args: readonly string[]): string | undefined {
  if (program === 'eval') return (args[0] === '--' ? args.slice(1) : args).join(' ');
  if (SHELLS.has(program)) {
    const here = args.findIndex((a) => a === '<<<' || a.startsWith('<<<'));
    if (here !== -1) return [args[here]!.slice(3), ...args.slice(here + 1)].filter(Boolean).join(' ');
    return shellPayload(args);
  }
  if (program === 'script') return commandFlagPayload(args, 'tBIOT');
  if (program === 'su' || program === 'runuser') return commandFlagPayload(args, 'swgGRP');
  if (program === 'watch') {
    const start = skipOptions(args, 0, WATCH_SPEC);
    return start < args.length ? args.slice(start).join(' ') : undefined;
  }
  return undefined;
}

/** True when an unreadable runner was handed a command (`tmux new -d '…'`, `ssh host '…'`, `parallel …`). */
function unreadableRunnerCarriesCommand(program: string, args: readonly string[], after: readonly MarkedToken[]): boolean {
  if (program === 'parallel' || program === 'env_parallel' || program === 'sem' || program === 'at' || program === 'batch') {
    // They run the commands they READ (their input, a file, stdin) — an operand is one.
    return args.some((a) => !a.startsWith('-'));
  }
  // tmux, screen and ssh run the command named as an argument in a session or on another machine.
  return after.some((t) => t.expanded || t.cut || /\b(?:gh|git|sh|bash|zsh|dash|ksh|eval|curl|wget|base64)\b/i.test(t.text));
}

/**
 * The `gh` calls of one simple-command segment. `tokens` carries the marks of
 * every token; `endsInCut` when a substitution was removed at the very end of
 * the segment (the payload the shell builds is not on the line at all).
 */
function callsInSegment(marked: readonly MarkedToken[], endsInCut: boolean, depth: number): GhCall[] {
  const out: GhCall[] = [];
  if (!marked.some((t) => t.text !== '')) return out;
  for (const span of commandSpans(marked)) {
    // The arguments are a suffix of the token list, so each keeps its own mark.
    if (span.program === 'gh') {
      if (span.viaXargs) {
        out.push({ unresolved: true, reason: 'a command built from its input (xargs)' });
        continue;
      }
      out.push(parseGhArgs(span.args, tokensAfterProgram(marked, span.args.length)));
      continue;
    }
    if (depth >= 2) continue;
    // An expansion where the program name or the FIRST VERB of git / gh should be
    // (`$GH pr merge 1`, `git${IFS}push`, `git $X …`): once the shell has
    // expanded it the command may be anything, so the segment is reported as
    // unresolvable and refused. Scoped to git / gh — a variable in a later
    // argument (`git push "$URL"`, `ls $DIR`) or another program's operand
    // leaves the command known. It is counted as PUBLISH intent: no worker may
    // publish, whatever its other permissions.
    const programMark = span.programMark;
    const verbMark = span.after.find((t) => t.text !== '');
    const unreadable = (mark: MarkedToken | undefined): boolean => mark !== undefined && (mark.expanded || hasUnresolvedExpansion(mark.text));
    if (unreadable(programMark) || (isGhOrGit(span.program) && unreadable(verbMark))) {
      out.push({ unresolved: true });
      continue;
    }
    if (span.viaXargs) {
      out.push({ unresolved: true, reason: 'a command built from its input (xargs)' });
      continue;
    }
    if (UNREADABLE_RUNNERS.has(span.program)) {
      if (unreadableRunnerCarriesCommand(span.program, span.args, span.after)) {
        out.push({ unresolved: true, reason: `a program that runs its argument through a shell (${span.program})` });
      }
      continue;
    }
    if (span.program === 'find') {
      // `find … -exec <command> \;` (and `-execdir`, `-ok`, `-okdir`) runs the tokens up to `;` or `+`.
      for (let a = 0; a < span.args.length; a++) {
        if (!['-exec', '-execdir', '-ok', '-okdir'].includes(span.args[a] ?? '')) continue;
        let end = a + 1;
        while (end < span.args.length && span.args[end] !== ';' && span.args[end] !== '+') end++;
        const inner = span.args.slice(a + 1, end).map((text) => ({ text, expanded: false, cut: false }));
        out.push(...callsInSegment(inner, false, depth + 1));
      }
      continue;
    }
    if (span.program !== 'eval' && !SHELLS.has(span.program) && !SHELL_RUNNERS.has(span.program)) continue;
    // A shell is in inline-payload mode when its arguments wait for one (`-c` with no text yet counts).
    const wantsPayload = span.program === 'eval' || inlinePayload(span.program, [...span.args, 'x']) === 'x';
    // An inline payload the shell BUILDS — `eval "$(cat x)"`, `bash -c "$(…)"`,
    // `` eval `cat x` ``: a substitution was removed from it (or ends this
    // segment), or an expansion left nothing of it (`eval "$CMD"`): the text
    // that runs is not on this command line at all. Unresolvable.
    const buildsPayload = span.after.some((t) => t.cut) || endsInCut;
    const emptyExpansion = span.after.some((t) => t.text === '' && t.expanded);
    if (buildsPayload || (wantsPayload && emptyExpansion)) {
      out.push({ unresolved: true });
      continue;
    }
    const payload = inlinePayload(span.program, span.args);
    // A payload the outer shell expanded keeps that mark: its single quotes hide nothing.
    if (payload) out.push(...callsInCommand(payload, depth + 1, span.after.some((t) => t.expanded)));
  }
  return out;
}

/** The `gh` calls of a command: every segment, the inline payloads and the pipes, two levels deep. */
function callsInCommand(command: string, depth: number, preExpanded: boolean): GhCall[] {
  const out: GhCall[] = [];
  const parts = splitSegments(command);
  for (const part of parts) {
    out.push(...callsInSegment(markedShellTokens(part.text, part.holes, preExpanded), part.holes.includes(part.text.length), depth));
  }
  if (depth < 2) {
    // A static `echo` / `printf` piped into a shell runs its text, so the text is read too.
    for (const piped of pipedShellPayloads(parts)) out.push(...callsInCommand(piped, depth + 1, false));
    const pipeReason = unresolvedPipeReason(parts);
    if (pipeReason) out.push({ unresolved: true, reason: pipeReason });
  }
  return out;
}

/**
 * Every `gh` invocation in a command, in order. Inline shell payloads and `eval`
 * are followed, two levels deep; a static `echo` / `printf` piped into a shell
 * runs its text, so the text is read too.
 */
export function ghInvocations(command: string, depth = 0, preExpanded = false): GhCall[] {
  return callsInCommand(command, depth, preExpanded);
}

/**
 * The tokens that follow a program's name — the last `argsLength` non-empty
 * tokens are its arguments, and the program is the non-empty token before
 * them. Empty tokens are kept: an empty token is a substitution the shell
 * removed, which is exactly what the caller is looking for.
 */
function tokensAfterProgram(marked: readonly MarkedToken[], argsLength: number): MarkedToken[] {
  let start = marked.length;
  let seen = 0;
  while (start > 0 && seen <= argsLength) {
    start--;
    if (marked[start]?.text !== '') seen++;
  }
  return marked.slice(start + 1);
}

/** The text of a `query=` parameter value, when the parameter names the query. */
function queryTextOf(param: string | undefined): string | undefined {
  return param !== undefined && param.startsWith('query=') ? param.slice('query='.length) : undefined;
}

/**
 * A `gh api` parameter flag whose value is read from a file or from stdin:
 * `-F query=@query.graphql`, `--field query=@-`. Only `--input` was treated as
 * an uninspectable body; a typed field carries one too, so its text is not on
 * the command line and cannot be classified.
 */
function fieldReadsFile(value: string): boolean {
  const raw = queryTextOf(value) ?? value;
  return raw.startsWith('@');
}

/** Reads one `gh` argument list the way gh does; `marks[i]` carries argument i's expansion marks. */
function parseGhArgs(args: readonly string[], marks: readonly MarkedToken[] = []): GhCall {
  const call: GhCall = {};
  const tokens: readonly MarkedToken[] = marks.length > 0
    ? marks
    : args.map((text) => ({ text, expanded: false, cut: false }));
  let method: string | undefined;
  let params = false;
  let input = false;
  /** The query text came through a shell expansion: it is not the text gh will receive. */
  let queryExpanded = false;
  /** A typed field whose value is read from a file or stdin (`-F query=@file`). */
  let fileValue = false;
  const queryParts: string[] = [];
  let positioned = 0; // 0 = the command, 1 = the subcommand / the api endpoint
  let i = 0;
  while (i < tokens.length) {
    const tokMark = tokens[i]!;
    const tok = tokMark.text;
    if (isRedirection(tok)) {
      i += isBareRedirection(tok) ? 2 : 1; // a bare `>` also swallows its target
      continue;
    }
    if (tok.startsWith('-') && tok !== '-' && tok !== '--') {
      const { name, inline } = splitFlag(tok);
      const isMethod = name === '-X' || name === '--method';
      const isParam = GH_PARAM_FLAGS.has(name);
      const isInput = isParam && (name === '--input' || (name === '-i' && call.command === 'api'));
      if (isInput) input = true;
      if (inline !== undefined) {
        if (isMethod) method = inline.toUpperCase();
        if (isParam) {
          params = true;
          if (fieldReadsFile(inline)) fileValue = true;
          const queryText = queryTextOf(inline);
          if (queryText !== undefined) {
            queryParts.push(queryText);
            if (tokMark.expanded) queryExpanded = true;
          }
        }
        i++;
        continue;
      }
      if (GH_VALUE_FLAGS.has(name)) {
        const valueMark = tokens[i + 1];
        const value = valueMark?.text;
        if (isMethod && value !== undefined) method = value.toUpperCase();
        if (isParam) {
          params = true;
          if (value !== undefined && fieldReadsFile(value)) fileValue = true;
          const queryText = queryTextOf(value);
          if (queryText !== undefined) {
            queryParts.push(queryText);
            if (valueMark?.expanded) queryExpanded = true;
          }
        }
        i += value !== undefined && !value.startsWith('-') ? 2 : 1;
        continue;
      }
      if (name.startsWith('--')) {
        // An unknown long flag may take a separate value; it never swallows a verb.
        const value = tokens[i + 1]?.text;
        i += value !== undefined && !value.startsWith('-') && !GH_VERBS.has(value) ? 2 : 1;
        continue;
      }
      i++; // a boolean flag, or a cluster of them
      continue;
    }
    if (tok === '--') {
      i++;
      continue;
    }
    if (positioned === 0) {
      call.command = tok;
      if (tokMark.expanded || hasUnresolvedExpansion(tok)) call.unresolved = true;
      positioned = 1;
    } else if (positioned === 1) {
      if (call.command === 'api') {
        call.endpoint = tok;
        if (tokMark.expanded) call.endpointExpanded = true;
      } else {
        call.sub = tok;
        if ((call.command === 'pr' || call.command === 'alias') && (tokMark.expanded || hasUnresolvedExpansion(tok))) {
          call.unresolved = true;
        }
      }
      positioned = 2;
    }
    i++;
  }
  if (call.command === 'api') {
    // A line continuation may fall INSIDE the endpoint (`…/pulls/<n>/\<newline>merge`):
    // the shell joins the two lines, so the arguments are joined the same way
    // before an endpoint is looked for. The tokeniser drops the backslash, so
    // the signal is a PATH argument that ends with a slash.
    const seams: Array<[number, string]> = [];
    args.forEach((a, idx) => {
      if (idx > 0 && /\/$/.test(a) && /^[A-Za-z][A-Za-z0-9+.-]*:\/\/|^\/?repos\//i.test(a) && idx + 1 < args.length) {
        seams.push([idx, `${a}${args[idx + 1] ?? ''}`]);
      }
    });
    if (seams.length) {
      const merge = seams.map(([, s]) => s).find((s) => MERGE_ENDPOINT_RE.test(s));
      if (merge !== undefined) {
        call.mergeEndpoint = true;
        call.endpoint = merge;
      }
    }
    call.method = method !== undefined ? (method === 'GET' || method === 'HEAD' ? method : 'WRITE') : params ? 'WRITE' : 'GET';
    call.input = input || fileValue;
    // A merge endpoint or the GraphQL endpoint is recognised wherever it stands
    // among the arguments, so a flag this parser mis-reads cannot hide it.
    const merge = args.find((a) => MERGE_ENDPOINT_RE.test(a) || MERGE_ENDPOINT_RE.test(normalizedApiPath(a)));
    if (merge !== undefined) {
      call.mergeEndpoint = true;
      if (call.endpoint === undefined) call.endpoint = merge;
    }
    call.graphql = args.some((a) => GRAPHQL_ENDPOINT_RE.test(a) || GRAPHQL_ENDPOINT_RE.test(normalizedApiPath(a)));
    if (call.graphql && call.endpoint === undefined) call.endpoint = 'graphql';
    if (queryParts.length) call.queryText = queryParts.join('\n');
    call.queryExpanded = queryExpanded;
  }
  return call;
}

// ── Classification ─────────────────────────────────────────────────────────────

/** A GraphQL query whose text is not on the command line (a shell variable or a substitution). */
function isOpaqueQuery(queryText: string): boolean {
  const t = queryText.trim();
  return /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(t) || t.includes('$(') || t.startsWith('`');
}

/** The operation text of a GraphQL query: its string literals removed, so data never reads as an operation. */
function graphqlOperationText(queryText: string): string {
  return queryText.replace(GRAPHQL_COMMENT_RE, ' ').replace(GRAPHQL_STRING_RE, ' ');
}

/** What one `gh` call does on GitHub's side. */
type GhCallClass = 'read' | 'write' | 'publish';

function isReadCall(call: GhCall): boolean {
  if (call.command === undefined) return true; // `gh --version`, `gh help`
  if (call.command === 'api') return false; // classified by classifyApiCall
  if (GH_READ_ONLY_COMMANDS.has(call.command)) return true;
  if (call.command === 'auth') return call.sub === 'status';
  // FAIL CLOSED (round 8): a command word this gh build does not have is an alias
  // or an extension (`gh co` ships as `pr checkout`; a configured `m` may be
  // `pr merge` — the original incident class). Its expansion is not on the
  // command line, so it is never assumed a read.
  if (!GH_BUILTIN_COMMANDS.has(call.command)) return false;
  // No subcommand only prints help (`gh pr`); a verb must be a read verb.
  return call.sub === undefined || GH_READ_VERBS.has(call.sub);
}

/** `gh api`: the method, the endpoint and — for GraphQL — the operation decide. */
function classifyApiCall(call: GhCall): GhCallClass {
  if (call.mergeEndpoint) return 'publish';
  if (call.graphql) {
    // GraphQL always POSTs with `-f query=…`: a query is a read. Only a merge
    // mutation publishes; any other mutation is a write; and a body that cannot
    // be inspected is a write, never assumed a read — a file, stdin, a shell
    // variable, or ONE WORD of it supplied by an expansion (`-f query="$OP M { … }"`
    // with `OP=mutation`: the text here does not contain the operation gh receives).
    if (call.input) return 'write';
    const q = call.queryText;
    const operation = q === undefined ? '' : graphqlOperationText(q);
    // A mutation writes to GitHub by definition, and a mutation that retargets a
    // pull request, dismisses a review or changes a merge setting merges or
    // changes how a merge happens without naming a merge field. So EVERY
    // mutation is publish intent for a worker — the class is the operation, not
    // a list of field names — and a query stays a read. The operation keyword is
    // read FIRST: a named mutation written in double quotes with a GraphQL
    // variable (`mutation Up($input: …)`) is still a mutation, whatever the shell
    // does to `$input`.
    if (GRAPHQL_MERGE_FIELD_RE.test(operation) || graphqlHasMutation(operation)) return 'publish';
    // What is left may be a body this classifier cannot inspect — a file, stdin,
    // a shell variable, or ONE WORD of it supplied by an expansion
    // (`-f query="$OP M { … }"` with `OP=mutation`: the operation gh receives is
    // not in this text). Such a body is a write, never assumed a read.
    if (call.input || q === undefined || q.trim() === '' || call.queryExpanded || isOpaqueQuery(q)) return 'write';
    return 'read';
  }
  return call.method === 'GET' || call.method === 'HEAD' ? 'read' : 'write';
}

function classifyCall(call: GhCall): GhCallClass {
  if (call.command === 'api') return classifyApiCall(call);
  if (call.command === 'pr' && call.sub === 'merge') return 'publish';
  return isReadCall(call) ? 'read' : 'write';
}

/**
 * One `gh` call, read from its plain arguments (the words AFTER the program),
 * for the read-only worker's default-deny allowlist (run-command-readonly-allow.ts):
 * whether it is a plain read, and its command and subcommand.
 */
export function ghCallIsRead(args: readonly string[]): { read: boolean; command?: string; sub?: string } {
  const call = parseGhArgs(args);
  return { read: classifyCall(call) === 'read', command: call.command, sub: call.sub };
}

/**
 * A merge/publish call carried by `gh`: a merge endpoint, a GraphQL merge
 * mutation, or `gh pr merge` in ANY argument order (`gh pr --repo <o>/<r> merge <n>`).
 * This is PUBLISH INTENT for every caller; `null` for reads and plain writes.
 */
export function detectGhPublishIntent(command: string): RemoteWriteHit | null {
  for (const call of ghInvocations(command)) {
    // An expansion in a program name or a git / gh verb, or a command this classifier
    // cannot read (a pipe into a shell, a program that runs its argument elsewhere):
    // it may be a merge once it runs, so no worker may run it.
    if (call.unresolved) return { what: call.reason ?? 'shell expansion where a program or verb should be', redirect: PUBLISH_REDIRECT, publish: true };
    // An alias is a command under another name this classifier cannot follow (`gh m` for `m: pr merge`), so no worker may create one — nor import a file of them.
    if (call.command === 'alias' && (call.sub === 'set' || call.sub === 'import')) return { what: 'gh alias definition', redirect: PUBLISH_REDIRECT, publish: true };
    if (call.command === 'pr' && call.sub === 'merge') return { what: 'gh pr merge', redirect: PUBLISH_REDIRECT, publish: true };
    if (call.command === 'api' && call.mergeEndpoint) return { what: 'gh api merge endpoint', redirect: MERGE_ENDPOINT_REDIRECT, publish: true };
    if (call.command === 'api' && call.graphql && classifyApiCall(call) === 'publish') {
      return { what: 'gh api GraphQL merge mutation', redirect: MERGE_ENDPOINT_REDIRECT, publish: true };
    }
  }
  return null;
}

/** The refusal for one `gh` call that is not a read — the same label in both detectors below. */
function remoteWriteOf(call: GhCall): RemoteWriteHit {
  const cls = classifyCall(call);
  if (call.command === 'api' && call.graphql) {
    return { what: cls === 'publish' ? 'gh api GraphQL merge mutation' : 'gh api GraphQL write', redirect: READ_ONLY_REDIRECT, publish: cls === 'publish' };
  }
  if (call.command === 'api') return { what: 'gh api write call', redirect: READ_ONLY_REDIRECT, publish: cls === 'publish' };
  const what = `gh ${call.command ?? ''}${call.sub ? ` ${call.sub}` : ''}`.trim();
  return { what, redirect: READ_ONLY_REDIRECT, publish: cls === 'publish' };
}

/**
 * The first `gh` call in a command that is not a read: a non-GET `gh api`, a
 * GraphQL mutation or an uninspectable GraphQL body, or a mutating subcommand.
 * `null` when every `gh` call reads.
 */
export function detectGhRemoteWrite(command: string): RemoteWriteHit | null {
  for (const call of ghInvocations(command)) {
    if (call.unresolved) {
      return { what: call.reason ?? 'shell expansion where a program or verb should be', redirect: READ_ONLY_REDIRECT, publish: false };
    }
    if (classifyCall(call) !== 'read') return remoteWriteOf(call);
  }
  return null;
}

/**
 * True when what one `gh api` call sends cannot be read from the command, so it
 * may be the merge endpoint or a merge mutation:
 *   - GraphQL: the body comes from a file or stdin, or the shell changes it on
 *     the way (`-f query="$QUERY"`, `-f query="$OP M { … }"`) — the text here
 *     is not the text gh receives;
 *   - REST: a non-GET call whose endpoint is missing or comes from an expansion
 *     (`gh api -X PUT "$EP"`) — the endpoint is what names the merge.
 */
function mayHidePublish(call: GhCall): boolean {
  // An alias or an extension (round 8): the command it stands for is not on the
  // command line, and may be a merge (`gh m` for `m: pr merge`). No worker that
  // may not publish runs a gh word this classifier cannot follow.
  if (call.command !== undefined && !GH_BUILTIN_COMMANDS.has(call.command)) return true;
  if (call.command !== 'api' || call.mergeEndpoint) return false;
  if (call.graphql) {
    // A mutation the text names is publish intent already; a body that cannot be
    // inspected is a write for that reason alone.
    return classifyApiCall(call) === 'write';
  }
  return call.method === 'WRITE' && (call.endpointExpanded === true || call.endpoint === undefined || hasUnresolvedExpansion(call.endpoint));
}

/**
 * The first `gh api` call that may HIDE a merge behind text this classifier
 * cannot read. It is not publish intent — nothing here names a merge, so the
 * orchestrator gets no notice — but no WORKER may run it: the role ceiling says
 * a worker never publishes, and this may be one.
 */
export function detectGhHiddenPublish(command: string): RemoteWriteHit | null {
  for (const call of ghInvocations(command)) {
    if (mayHidePublish(call)) return { ...remoteWriteOf(call), redirect: PUBLISH_REDIRECT, publish: false };
  }
  return null;
}

// ── git publish calls (token level) ────────────────────────────────────────────

/** git global options that take a value — their value must not read as the subcommand. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);

/**
 * A git configuration key that can put an alias in front of a later call: an
 * alias itself, or an include that pulls in a whole configuration file. git
 * reads a section and a variable name case-insensitively, so `ALIAS.p` is the
 * same key.
 */
function isAliasCapableKey(key: string): boolean {
  return /^alias\./i.test(key) || /^include(if\..*)?\.path$/i.test(key);
}

/**
 * A git alias DEFINITION on one `git` call: inline (`-c alias.<name>=<value>` or
 * `--config-env alias.<name>=<variable>`), persistent (`git config …
 * alias.<name> <value>`, whatever file or scope, a section renamed to
 * `alias`, or an include that pulls in a configuration file) or injected
 * through the environment (`GIT_CONFIG_KEY_<n>=alias.…`). An alias is a command
 * git runs under another name — `git p` may be `git push`, or a shell command —
 * and this classifier cannot follow it to its verb, so the definition itself is
 * what is refused. A definition that is not on this command line is a stated
 * limit (see the header).
 */
function isGitAliasDefinition(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    const { name, inline } = splitFlag(args[i] as string);
    if ((name === '-c' || name === '--config-env') && isAliasCapableKey((inline ?? args[i + 1] ?? '').split('=')[0] ?? '')) return true;
    i += inline === undefined && (GIT_GLOBAL_VALUE_OPTIONS.has(name) || namesOneOf(args[i] as string, GIT_GLOBAL_VALUE_OPTIONS)) ? 2 : 1;
  }
  // `git config [--global | --file …] alias.<name> <value>`: the key is one of the arguments;
  // `--rename-section <section> alias` creates a whole alias section.
  return args[i] === 'config' && gitConfigWrites(args.slice(i + 1)) && args.slice(i + 1).some((a) => isAliasCapableKey(a) || /^alias$/i.test(a));
}

/** git config actions that change a configuration file. */
const GIT_CONFIG_WRITE_FLAGS = new Set(['--add', '--unset', '--unset-all', '--replace-all', '--rename-section', '--remove-section', '--edit', '-e']);
/**
 * git config actions that only read. An output modifier (`--name-only`, `--show-origin`,
 * `--show-scope`) is not one: with two operands git still sets a value.
 */
const GIT_CONFIG_READ_ACTIONS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l']);
/** git config options whose value is a separate argument (it must not count as the value being set). */
const GIT_CONFIG_VALUE_OPTIONS = new Set(['-f', '--file', '--blob', '--type', '-t', '--default', '--comment']);
/**
 * True when `arg` names a long option of `names` exactly or by the abbreviation
 * git accepts (any unambiguous prefix): `--ad`, `--rep` and `--ed` reach git as
 * `--add`, `--replace-all` and `--edit` (read back at git 2.39.5), so a table
 * matched exactly is bypassed by dropping letters (round 8, ticket bf7f526f).
 */
function namesOneOf(arg: string, names: Iterable<string>): boolean {
  if (!arg.startsWith('--')) return false;
  const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
  for (const option of names) if (option.startsWith(name)) return true;
  return false;
}

/**
 * True unless `git config` is plainly a READ. Without an action flag, `git config <name> <value>`
 * sets a value and `git config <name>` prints one; `git config --get alias.p` is not a definition.
 *
 * git reads the options of `git config` only up to its first operand, and an option whose value is
 * the next word takes that word whatever it looks like. A read action therefore counts only before
 * the first operand: `git config user.name evil --list` and `git config alias.p '!cmd' --list` set
 * the entry, and so does `git config -f --list user.name evil`, where `--list` names the file.
 */
export function gitConfigWrites(rest: readonly string[]): boolean {
  if (rest.some((a) => GIT_CONFIG_WRITE_FLAGS.has(a) || namesOneOf(a, GIT_CONFIG_WRITE_FLAGS))) return true;
  let operands = 0;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? '';
    if (a === '--') return operands + (rest.length - i - 1) >= 2;
    if (operands > 0) {
      operands++; // a parameter after the first operand, whatever it looks like
      continue;
    }
    if (!a.startsWith('-')) {
      if (a.includes('=') && isAliasCapableKey(a.split('=')[0] ?? '')) return true;
      operands++;
      continue;
    }
    const { name, inline } = splitFlag(a);
    if (inline === undefined && (GIT_CONFIG_VALUE_OPTIONS.has(name) || namesOneOf(a, GIT_CONFIG_VALUE_OPTIONS))) {
      i++; // its value is the next word, whatever it looks like
      continue;
    }
    if (GIT_CONFIG_READ_ACTIONS.has(name) || namesOneOf(a, GIT_CONFIG_READ_ACTIONS)) return false;
  }
  return operands >= 2;
}

/**
 * An assignment token that defines a git alias through git's environment configuration:
 *   - `GIT_CONFIG_KEY_<n>=alias.…` (its value arrives as `GIT_CONFIG_VALUE_<n>`);
 *   - `GIT_CONFIG_PARAMETERS='…'`, which carries whole `key=value` entries — quoted, separated by spaces or newlines.
 * An include that pulls in a configuration file counts the same way.
 */
function isEnvAliasAssignment(token: string): boolean {
  const eq = token.indexOf('=');
  if (eq === -1) return false;
  const name = token.slice(0, eq);
  const value = token.slice(eq + 1);
  if (/^GIT_CONFIG_KEY_\d+$/i.test(name)) return isAliasCapableKey(value);
  if (!/^GIT_CONFIG_PARAMETERS$/i.test(name)) return false;
  // Round 7 (ticket bf7f526f): the value is a list of entries as git's
  // `parse_config_env_list` reads it — each one single-quoted, either `'<key>=<value>'`
  // (one pair of quotes around both) or the newer `'<key>'='<value>'`. The KEY is
  // what is compared, so a conditional include counts: `'includeIf.onbranch:main.path=/tmp/x'`
  // (and the `gitdir:` and `hasconfig:remote.*.url:` conditions) pulls in a file
  // that may define an alias, exactly as a literal `include.path` does. The key is
  // taken from the parse rather than a pattern on the whole value.
  const entries = gitConfigEnvEntries(value);
  if (entries.some((entry) => isAliasCapableKey(entry.split('=')[0] ?? ''))) return true;
  // Anything else that still reads as a definition is refused too: a value this
  // reader cannot parse is not proof that git cannot.
  return /(?:^|[.\s'"])(?:alias|include(?:if)?\.|includeif\.[^'"]*\.path)[.=]/i.test(value);
}

/**
 * The `key=value` entries of a `GIT_CONFIG_PARAMETERS` value as git reads them:
 * whitespace-separated, each single-quoted, a backslash escaping the next character
 * inside. Reading stops at the first entry that is not quoted — git stops there too.
 */
function gitConfigEnvEntries(value: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < value.length) {
    if (/\s/.test(value.charAt(i))) { i++; continue; }
    if (value.charAt(i) !== "'") return out;
    i++;
    let entry = '';
    while (i < value.length && value.charAt(i) !== "'") {
      if (value.charAt(i) === '\\') i++;
      entry += value.charAt(i);
      i++;
    }
    i++;
    out.push(entry);
  }
  return out;
}
/** Shell builtins that take `name=value` arguments and put them in the environment of later commands. */
const ASSIGNMENT_BUILTINS = new Set(['export', 'declare', 'local', 'readonly', 'typeset']);
/**
 * True when these tokens ASSIGN a git alias through git's environment configuration,
 * wherever the assignment stands: in front of a program, on its own, or as an
 * argument of `export`. A name another program merely reads as text
 * (`echo GIT_CONFIG_KEY_0=…`) is not an assignment.
 */
function assignsEnvAlias(tokens: readonly string[]): boolean {
  const parsed = programAndArgs(tokens);
  const leading = parsed ? tokens.slice(0, Math.max(0, tokens.length - parsed.args.length - 1)) : tokens;
  return leading.some(isEnvAliasAssignment) || (parsed !== null && ASSIGNMENT_BUILTINS.has(parsed.program) && parsed.args.some(isEnvAliasAssignment));
}

/** git subcommands that send commits or refs to a remote, by another name than `push`. */
const GIT_PUSH_VERBS = new Set(['push', 'send-pack']);
/** A second word that turns a git subcommand into a publish call (`git lfs push`, `git svn dcommit`). */
/** git subcommands whose `push` changes a local ref and no remote. */
const GIT_LOCAL_PUSH_SUBCOMMANDS = new Set(['stash']);

/** A second word that is a publish call under a name of its own: `git svn dcommit`, `git p4 submit`. */
const GIT_PUSH_ALIASES: Record<string, string[]> = { svn: ['dcommit'], p4: ['submit'] };

/**
 * A `git` call that sends commits or refs to a remote, or creates the alias a
 * later call can hide one behind: the token-level net under the `git push`
 * REGEX. The regex misses a QUOTED program (`"git" push`) because the quote
 * breaks its boundary class, while the tokeniser drops the quotes and sees
 * `git push`. An inline payload — `eval "git push origin HEAD"`, `sh -c '…'`
 * — runs its text, so the text is read too (two levels deep, the bound of the
 * gh scan). Only `push` and an alias definition are publish intent here — `git
 * fetch`, `git pull` and the read-only subcommands are not.
 */
export function detectGitPublishIntent(command: string, depth = 0): RemoteWriteHit | null {
  const parts = splitSegments(command);
  // A static `echo` / `printf` piped into a shell runs its text: `echo "git push" | sh` is a push.
  const candidates = [parts, ...pipedShellPayloads(parts).map((text) => splitSegments(text))];
  for (const segs of candidates) {
    for (const part of segs) {
      const marked = markedShellTokens(part.text, part.holes);
      const all = marked.filter((t) => t.text !== '').map((t) => t.text);
      // An alias assigned through git's environment configuration anywhere in this command
      // (`export GIT_CONFIG_KEY_0=alias.p …; git p origin main`) is a definition this same command makes.
      if (assignsEnvAlias(all)) return { what: 'git alias definition', redirect: PUBLISH_REDIRECT, publish: true };
      for (const span of commandSpans(marked)) {
        // An inline payload — `eval "…"`, `sh -c '…'`, `script -c '…'`, `watch '…'` — runs its text.
        if (depth < 2 && (span.program === 'eval' || SHELLS.has(span.program) || SHELL_RUNNERS.has(span.program))) {
          const payload = inlinePayload(span.program, span.args);
          const inner = payload ? detectGitPublishIntent(payload, depth + 1) : null;
          if (inner) return inner;
        }
        // `find … -exec <command> \;` runs the tokens up to `;` or `+`.
        if (depth < 2 && span.program === 'find') {
          for (let a = 0; a < span.args.length; a++) {
            if (!['-exec', '-execdir', '-ok', '-okdir'].includes(span.args[a] ?? '')) continue;
            let end = a + 1;
            while (end < span.args.length && span.args[end] !== ';' && span.args[end] !== '+') end++;
            const inner = detectGitPublishIntent(span.args.slice(a + 1, end).map(quoteWord).join(' '), depth + 1);
            if (inner) return inner;
          }
        }
        if (span.program !== 'git') continue;
        if (span.viaXargs) return { what: 'a command built from its input (xargs)', redirect: PUBLISH_REDIRECT, publish: true };
        if (isGitAliasDefinition(span.args)) {
          return { what: 'git alias definition', redirect: PUBLISH_REDIRECT, publish: true };
        }
        // The first non-option token is the subcommand; a global option that takes a
        // value (`-C /p`, `--git-dir=x`) must not read as the verb.
        let i = 0;
        while (i < span.args.length && (span.args[i] ?? '').startsWith('-')) {
          const { name, inline } = splitFlag(span.args[i] as string);
          i += inline === undefined && GIT_GLOBAL_VALUE_OPTIONS.has(name) ? 2 : 1;
        }
        const verb = span.args[i];
        if (verb !== undefined && GIT_PUSH_VERBS.has(verb)) {
          return { what: verb === 'push' ? 'git push' : 'git send-pack', redirect: PUBLISH_REDIRECT, publish: true };
        }
        // `git lfs push`, `git subtree push`, `git ftp push`: `push` behind ANY subcommand is a push,
        // except `git stash push`, which changes a local ref. `git svn dcommit` and `git p4 submit`
        // are pushes under a name of their own.
        const second = span.args[i + 1] ?? '';
        const pushesBehindVerb = verb !== undefined
          && (second === 'push' ? !GIT_LOCAL_PUSH_SUBCOMMANDS.has(verb) : (GIT_PUSH_ALIASES[verb] ?? []).includes(second));
        if (pushesBehindVerb) {
          return { what: 'git push', redirect: PUBLISH_REDIRECT, publish: true };
        }
      }
    }
  }
  return null;
}

/** `>` and `2>` carry their target in the NEXT token; `>file`, `>>file`, `2>&1` are complete. */
function isBareRedirection(token: string): boolean {
  return /^\d*[<>]/.test(token) && /^\d*<<?$/.test(token);
}

/** `2>/dev/null`, `>file`, `>>file`, `<input`, `2>&1` — redirection is not a positional argument. */
function isRedirection(token: string): boolean {
  return /^\d*[<>]/.test(token);
}

/** A compiled worker role → the posture the run_command guard enforces. */
export function workerPostureOf(role: { name: string; permissions: { publish?: boolean; writesWorktree?: boolean } } | undefined): WorkerPosture | undefined {
  if (!role) return undefined;
  return { role: role.name, publish: role.permissions.publish === true, writesWorktree: role.permissions.writesWorktree === true };
}
