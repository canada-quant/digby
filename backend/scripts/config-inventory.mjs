#!/usr/bin/env node
/**
 * Config-surface inventory and ratchet — roadmap SEC-10 (2026-11-20).
 *
 *   node backend/scripts/config-inventory.mjs            print the summary
 *   node backend/scripts/config-inventory.mjs --write    regenerate docs/CONFIG_INVENTORY.md
 *   node backend/scripts/config-inventory.mjs --check    the CI gate (backend/scripts/config-inventory.test.ts):
 *                                                        fails on a NEW undocumented env read or a stale
 *                                                        allowlist line
 *   node backend/scripts/config-inventory.mjs --check-doc
 *                                                        also fail when docs/CONFIG_INVENTORY.md no longer
 *                                                        matches the code. NOT run in CI: the report lists
 *                                                        every reader file and scan counts, so almost any
 *                                                        backend change would make it stale, and a PR that was
 *                                                        green on its own branch would turn main red once
 *                                                        merged (#142). Regenerate it with --write when useful.
 *   node backend/scripts/config-inventory.mjs --write-allowlist
 *                                                        rewrite config-inventory.allowlist.txt to the
 *                                                        current undocumented set (only to shrink it)
 *   --json                                               dump the computed inventory as JSON
 *   --root <dir>                                         run against another tree (the test's fixtures)
 *
 * WHAT IT READS. Every non-test TypeScript file under backend/src, parsed with the TypeScript compiler (comments
 * never count). An env READ is any of:
 *   - process.env.NAME, process.env['NAME'], `const { NAME } = process.env`;
 *   - process.env[ID] where ID is a const holding the name ('X_ENV' consts, same file or exported);
 *   - env.NAME where `env` is a NodeJS.ProcessEnv parameter or a variable initialised from process.env;
 *   - a call to an ENV HELPER with the name as its first argument. A helper is any function that indexes
 *     process.env with one of its own parameters (envInt / envOn / on / flag …), or that passes that
 *     parameter on to another helper; found by the scan itself, never a hand-kept list;
 *   - a `{ envKey: 'NAME' }`-style table entry (keys envKey / envVar / envName / env), which code reads
 *     through process.env[row.envKey];
 *   - the keys of a zod schema parsed from process.env (config/env.ts).
 * A template-literal name (`DECISION_GATE_MODE_${p}`) is a FAMILY, listed with `<*>` for each hole.
 *
 * DOCUMENTED means the name appears in at least one of: an env example (selfhost.env.example,
 * backend/.env.example), the docs (docs/**.md: a table row, an `NAME=` line or a `code` mention; this
 * generated file never counts), a root docker-compose*.yml, or the Helm chart (charts/digby).
 *
 * A SWITCH is a name ending _DISABLED / _ENABLED / _ENFORCE, or a row of
 * backend/src/modules/crossmodel/platform/switch-registry.ts (read as text here; the registry belongs to the
 * Fleet lane and this script never writes it).
 *
 * DEAD-CONFIG detection:
 *   (a) registry rows with no env read outside the registry — split into rows nothing mentions at all (dead)
 *       and rows only mentioned (a name in a list or a message: read indirectly, or dead — check by hand);
 *   (b) switch-shaped names the code reads that have no registry row;
 *   (c) names set in a compose file, the chart or an env example that no first-party code anywhere in the repo
 *       mentions (backend, frontend, the MCP servers, the agents, scripts), excluding compose-level and
 *       library-read names (see NOT_APP_CONFIG).
 *
 * THE RATCHET. config-inventory.allowlist.txt lists the env reads that are undocumented today. --check fails
 * when the code reads a name that is neither documented nor allowlisted (document it: a line in
 * selfhost.env.example or a docs table), and when an allowlisted name is documented or no longer read
 * (drop the line). The list only ever shrinks.
 *
 * Pure Node + the backend's own `typescript` devDependency. No writes outside --write / --write-allowlist.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const rootArg = args.indexOf('--root');
const ROOT = rootArg >= 0 ? path.resolve(args[rootArg + 1]) : path.resolve(HERE, '..', '..');

const REL = {
  backendSrc: 'backend/src',
  registry: 'backend/src/modules/crossmodel/platform/switch-registry.ts',
  doc: 'docs/CONFIG_INVENTORY.md',
  allowlist: 'backend/scripts/config-inventory.allowlist.txt',
  envExamples: ['selfhost.env.example', 'backend/.env.example'],
  chartDir: 'charts/digby',
};
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;
const SWITCH_SUFFIX_RE = /_(DISABLED|ENABLED|ENFORCE)$/;
const TABLE_KEYS = new Set(['envKey', 'envVar', 'envName', 'env']);

/**
 * (c) never flags these: compose-level knobs (interpolated into ports / image tags / other values, never read
 * in a container), names a library or the runtime reads (Node, Prisma, OpenTelemetry, proxies), and names a
 * third-party image reads. A name lands here only with a reason.
 */
const NOT_APP_CONFIG = new Map([
  ['NODE_ENV', 'Node / every library'], ['NODE_OPTIONS', 'Node runtime'], ['NODE_EXTRA_CA_CERTS', 'Node runtime'],
  ['TZ', 'libc / Node'], ['HTTP_PROXY', 'proxy-aware clients'], ['HTTPS_PROXY', 'proxy-aware clients'], ['NO_PROXY', 'proxy-aware clients'],
  ['POSTGRES_USER', 'postgres image'], ['POSTGRES_PASSWORD', 'postgres image'], ['POSTGRES_DB', 'postgres image'],
  ['PGDATA', 'postgres image'], ['REDIS_PASSWORD', 'redis image / compose interpolation'],
  ['PGPASSWORD', 'libpq / psql (the chart backup and migrate jobs)'], ['CHECKPOINT_DISABLE', 'Prisma CLI (telemetry checkpoint)'],
  ['DIGBY_DB_PASSWORD', 'chart-level: Kubernetes $(VAR) expansion into DATABASE_URL'],
]);

// ── file walking ────────────────────────────────────────────────────────────────────────────────────────────
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.jest-tmp', '.turbo', 'out', 'vendor', 'Pods', 'DerivedData', '.venv', '__pycache__', '.build', '.swiftpm', 'target', '.gradle', '.expo', '.dart_tool']);
function walk(dir, keep, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p, keep, out); }
    else if (e.isFile() && keep(p)) out.push(p);
  }
  return out;
}
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const isTestFile = (p) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /\.testkit\.ts$/.test(p) || p.split(path.sep).includes('__tests__') || p.split(path.sep).includes('__fixtures__');
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

// ── the backend scan ────────────────────────────────────────────────────────────────────────────────────────
function backendFiles() {
  return walk(path.join(ROOT, REL.backendSrc), (p) => /\.ts$/.test(p) && !p.endsWith('.d.ts') && !isTestFile(p)).sort();
}
function parse(file, text) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}
const isProcessEnv = (n) => n && ts.isPropertyAccessExpression(n) && n.name.text === 'env' && ts.isIdentifier(n.expression) && n.expression.text === 'process';
const stripParens = (n) => { while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n))) n = n.expression; return n; };
/** `process.env`, or `x || process.env` / `x ?? process.env`. */
const yieldsProcessEnv = (n) => {
  n = stripParens(n);
  if (!n) return false;
  if (isProcessEnv(n)) return true;
  return ts.isBinaryExpression(n) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(n.operatorToken.kind) && (yieldsProcessEnv(n.left) || yieldsProcessEnv(n.right));
};
/** A declaration that makes `name` an alias of the process environment: named `env`, typed NodeJS.ProcessEnv, or initialised from process.env. */
const isEnvAliasDecl = (decl, sf) => (ts.isParameter(decl) || ts.isVariableDeclaration(decl)) && ts.isIdentifier(decl.name) &&
  (decl.name.text === 'env' || (decl.type && /ProcessEnv/.test(decl.type.getText(sf))) || (decl.initializer && yieldsProcessEnv(decl.initializer)));
/** Is `ident` an env alias in scope at its use (a parameter of an enclosing function, or a variable declared in an enclosing block)? */
function isEnvAliasAt(ident, sf) {
  if (!ts.isIdentifier(ident)) return false;
  for (let p = ident.parent; p; p = p.parent) {
    if (isFnLike(p) && p.parameters.some((pr) => ts.isIdentifier(pr.name) && pr.name.text === ident.text)) {
      return p.parameters.some((pr) => ts.isIdentifier(pr.name) && pr.name.text === ident.text && isEnvAliasDecl(pr, sf));
    }
    if (ts.isBlock(p) || ts.isSourceFile(p)) {
      for (const st of p.statements) {
        if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === ident.text) return isEnvAliasDecl(d, sf);
      }
    }
  }
  return false;
}
const envObject = (n, sf) => { n = stripParens(n); return isProcessEnv(n) || (ts.isIdentifier(n) && isEnvAliasAt(n, sf)); };

/** name of the function-like node (declaration, `const f = () =>`, method, property arrow). */
function fnName(fn) {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  const p = fn.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isPropertyDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  return null;
}
const isFnLike = (n) => ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);
function enclosingFn(n) { for (let p = n.parent; p; p = p.parent) if (isFnLike(p)) return p; return null; }
function paramIndex(fn, ident) {
  if (!fn || !ts.isIdentifier(ident)) return -1;
  return fn.parameters.findIndex((pr) => ts.isIdentifier(pr.name) && pr.name.text === ident.text);
}
/** A helper is a free function: only a bare `name(...)` call can be one (never `obj.on(...)`). */
const calleeName = (call) => {
  const e = stripParens(call.expression);
  return ts.isIdentifier(e) ? e.text : null;
};
/** local name → imported name, for the named imports of a file (a cross-file helper must be imported). */
function namedImports(sf) {
  const m = new Map();
  for (const st of sf.statements) {
    const nb = ts.isImportDeclaration(st) && st.importClause && st.importClause.namedBindings;
    if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) m.set(el.name.text, (el.propertyName ?? el.name).text);
  }
  return m;
}
/** The target of an assignment or a `delete` is a WRITE, never a read. */
const isWriteTarget = (n) => {
  const p = n.parent;
  if (p && ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
  return !!(p && ts.isDeleteExpression(p));
};
/** Runtime / OS variables: read by the code but never Digby configuration. */
const SYSTEM_VARS = new Set(['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'PWD', 'HOSTNAME', 'LANG', 'TERM', 'SIGINT', 'SIGTERM']);

function scanBackend() {
  const files = backendFiles().map((f) => ({ f, rel: rel(f), sf: parse(f, readText(f)) }));
  // pass 0: string consts (name → values) — `const X_ENV = 'X'` anywhere (exported or not)
  const consts = new Map(); // fileRel → Map(ident → value); global by ident for exported ones
  const globalConsts = new Map();
  const tables = new Map(); // fileRel → Map(ident → [ObjectLiteralExpression]) for table-indexed reads
  for (const { rel: r, sf } of files) {
    const m = new Map();
    const t = new Map();
    const visit = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isObjectLiteralExpression(stripParens(n.initializer))) t.set(n.name.text, stripParens(n.initializer));
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const init = stripParens(n.initializer);
        if ((ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) && ENV_NAME_RE.test(init.text)) {
          m.set(n.name.text, init.text);
          const g = globalConsts.get(n.name.text) ?? new Set(); g.add(init.text); globalConsts.set(n.name.text, g);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    consts.set(r, m);
    tables.set(r, t);
  }
  const resolveName = (fileRel, node) => {
    node = stripParens(node);
    if (!node) return null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return ENV_NAME_RE.test(node.text) ? { name: node.text } : null;
    if (ts.isTemplateExpression(node)) {
      const pattern = node.head.text + node.templateSpans.map((s) => `<*>${s.literal.text}`).join('');
      return /^[A-Z][A-Z0-9_]*(<\*>[A-Z0-9_]*)*$|^(<\*>[A-Z0-9_]*)+$/.test(pattern) && /[A-Z]/.test(pattern.replace(/<\*>/g, '')) ? { family: pattern } : null;
    }
    if (ts.isIdentifier(node)) {
      const local = consts.get(fileRel)?.get(node.text);
      if (local) return { name: local };
      const g = globalConsts.get(node.text);
      if (g && g.size === 1) return { name: [...g][0] };
    }
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(stripParens(node.expression))) {
      const table = tables.get(fileRel)?.get(stripParens(node.expression).text);
      if (table) {
        const names = table.properties.filter(ts.isPropertyAssignment).map((pa) => resolveName(fileRel, pa.initializer)).filter((x) => x && x.name).map((x) => x.name);
        if (names.length) return { names };
      }
    }
    return null;
  };

  // pass 1..n: env helpers — functions indexing process.env (or another helper) with their own parameter
  const helpers = new Map(); // `${fileRel}::${name}` and `*::${name}` (exported) → param index
  const imports = new Map(files.map(({ rel: r, sf }) => [r, namedImports(sf)]));
  const helperKey = (fileRel, name) => {
    const local = helpers.get(`${fileRel}::${name}`);
    if (local !== undefined) return local;
    const imported = imports.get(fileRel)?.get(name);
    return imported ? helpers.get(`*::${imported}`) : undefined;
  };
  for (let pass = 0; pass < 4; pass++) {
    let added = 0;
    for (const { rel: r, sf } of files) {
      const visit = (n) => {
        let viaParam = null;
        if (ts.isElementAccessExpression(n) && envObject(n.expression, sf)) viaParam = n.argumentExpression;
        else if (ts.isCallExpression(n) && n.arguments.length) {
          const c = calleeName(n);
          const idx = c ? helperKey(r, c) : undefined;
          if (idx !== undefined && n.arguments[idx]) viaParam = n.arguments[idx];
        }
        if (viaParam && ts.isIdentifier(stripParens(viaParam))) {
          const fn = enclosingFn(n);
          const idx = paramIndex(fn, stripParens(viaParam));
          const name = fn && fnName(fn);
          if (name && idx >= 0 && !helpers.has(`${r}::${name}`)) {
            helpers.set(`${r}::${name}`, idx);
            const stmt = (() => { let s = fn; while (s && s.parent && !ts.isSourceFile(s.parent)) s = s.parent; return s; })();
            const exported = stmt && ts.canHaveModifiers(stmt) && (ts.getModifiers(stmt) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
            if (exported && !helpers.has(`*::${name}`)) helpers.set(`*::${name}`, idx);
            added++;
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    if (!added) break;
  }

  // the reads
  const reads = new Map(); // name → Set(fileRel)
  const families = new Map(); // pattern → Set(fileRel)
  const mentions = new Map(); // name → Set(fileRel): any env-shaped string literal (for (a))
  const mentionFamilies = new Map(); // pattern → Set(fileRel): every env-shaped template literal (for (c))
  const add = (map, k, r) => { const s = map.get(k) ?? new Set(); s.add(r); map.set(k, s); };
  for (const { rel: r, sf } of files) {
    const zodEnv = sf.text.includes('.parse(process.env)');
    const take = (res) => {
      if (!res) return;
      if (res.name) add(reads, res.name, r);
      else if (res.names) for (const x of res.names) add(reads, x, r);
      else if (res.family) add(families, res.family, r);
    };
    const visit = (n) => {
      if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && r !== REL.registry) { if (ENV_NAME_RE.test(n.text) && n.text.includes('_')) add(mentions, n.text, r); }
      if (ts.isTemplateExpression(n)) {
        // any env-shaped template (`SOVEREIGN_${cap}_${suffix}`) — protects the names it can build from (c)
        const res = resolveName(r, n);
        if (res && res.family) add(mentionFamilies, res.family, r);
      }
      // env.NAME / process.env.NAME (env = an alias: named `env`, typed NodeJS.ProcessEnv, or set from process.env)
      if (ts.isPropertyAccessExpression(n) && ENV_NAME_RE.test(n.name.text) && !isWriteTarget(n) && envObject(n.expression, sf)) add(reads, n.name.text, r);
      if (ts.isElementAccessExpression(n) && !isWriteTarget(n) && envObject(n.expression, sf)) take(resolveName(r, n.argumentExpression));
      if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer) {
        if (envObject(n.initializer, sf)) {
          for (const el of n.name.elements) {
            const key = el.propertyName ?? el.name;
            if (ts.isIdentifier(key) && ENV_NAME_RE.test(key.text)) add(reads, key.text, r);
          }
        }
      }
      if (ts.isCallExpression(n) && n.arguments.length) {
        const c = calleeName(n);
        const idx = c != null ? helperKey(r, c) : undefined;
        if (idx !== undefined && n.arguments[idx]) take(resolveName(r, n.arguments[idx]));
      }
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && TABLE_KEYS.has(n.name.text)) take(resolveName(r, n.initializer));
      if (zodEnv && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'object' && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'z' && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
        for (const p of n.arguments[0].properties) if (p.name && ts.isIdentifier(p.name) && ENV_NAME_RE.test(p.name.text)) add(reads, p.name.text, r);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  for (const n of SYSTEM_VARS) reads.delete(n);
  return { reads, families, mentions, mentionFamilies, helperCount: [...helpers.keys()].filter((k) => !k.startsWith('*::')).length, fileCount: files.length };
}

// ── the registry (text only) ────────────────────────────────────────────────────────────────────────────────
function readRegistry() {
  const text = readText(path.join(ROOT, REL.registry));
  const start = text.indexOf('export const SWITCHES');
  const end = text.indexOf('// END SWITCHES', start);
  const block = start >= 0 ? text.slice(start, end > 0 ? end : undefined) : '';
  const rows = new Map();
  for (const m of block.matchAll(/\{ name: '([A-Z0-9_]+)', area: '([^']*)', kind: '([a-z-]+)'/g)) rows.set(m[1], { area: m[2], kind: m[3] });
  const famStart = text.indexOf('SWITCH_FAMILIES');
  const famBlock = famStart >= 0 ? text.slice(famStart) : '';
  const fams = new Set([...famBlock.matchAll(/pattern: '([A-Z0-9_<>*]+)'/g)].map((m) => m[1]));
  return { rows, families: fams };
}
const familyRe = (pattern) => new RegExp('^' + pattern.split('<*>').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[A-Z0-9_]+') + '$');

// ── documentation sources ───────────────────────────────────────────────────────────────────────────────────
function docSources() {
  const out = { envExample: new Map(), docs: new Map(), compose: new Map(), chart: new Map() };
  const addAll = (map, names, where) => { for (const n of names) { const s = map.get(n) ?? new Set(); s.add(where); map.set(n, s); } };
  const tokens = (t) => new Set(t.match(/\b[A-Z][A-Z0-9_]*[A-Z0-9]\b/g) ?? []);
  for (const f of REL.envExamples) {
    const t = readText(path.join(ROOT, f));
    // `NAME=` / `# NAME=` lines, and names in the comments around them
    addAll(out.envExample, tokens(t), f);
  }
  for (const f of walk(path.join(ROOT, 'docs'), (p) => p.endsWith('.md')).sort()) {
    const r = rel(f);
    if (r === REL.doc) continue;
    const names = new Set();
    for (const line of readText(f).split('\n')) {
      if (/^\s*\|/.test(line)) for (const n of tokens(line)) names.add(n);
      for (const m of line.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*[A-Z0-9])=/g)) names.add(m[1]);
      for (const m of line.matchAll(/`([^`\n]+)`/g)) for (const n of tokens(m[1])) names.add(n);
    }
    addAll(out.docs, names, r);
  }
  for (const f of fs.readdirSync(ROOT).filter((n) => /^docker-compose.*\.ya?ml$/.test(n)).sort()) addAll(out.compose, tokens(readText(path.join(ROOT, f))), f);
  for (const f of walk(path.join(ROOT, REL.chartDir), (p) => /\.(ya?ml|tpl)$/.test(p)).sort()) addAll(out.chart, tokens(readText(f)), rel(f));
  return out;
}

/** names SET as config keys (not merely mentioned) in compose / chart / env examples — the (c) candidates. */
function configKeys() {
  const keys = new Map(); // name → Set(where)
  const add = (n, w) => { if (!ENV_NAME_RE.test(n)) return; const s = keys.get(n) ?? new Set(); s.add(w); keys.set(n, s); };
  for (const f of REL.envExamples) for (const m of readText(path.join(ROOT, f)).matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*[A-Z0-9])=/gm)) add(m[1], f);
  for (const f of fs.readdirSync(ROOT).filter((n) => /^docker-compose.*\.ya?ml$/.test(n))) {
    const t = readText(path.join(ROOT, f));
    for (const m of t.matchAll(/^\s+-\s+([A-Z][A-Z0-9_]*[A-Z0-9])=/gm)) add(m[1], f);
    for (const m of t.matchAll(/^\s{6,}([A-Z][A-Z0-9_]*[A-Z0-9]):\s/gm)) add(m[1], f);
  }
  for (const f of walk(path.join(ROOT, REL.chartDir), (p) => /\.(ya?ml|tpl)$/.test(p))) {
    for (const m of readText(f).matchAll(/name:\s*"?([A-Z][A-Z0-9_]*[A-Z0-9])"?/g)) add(m[1], rel(f));
  }
  return keys;
}

/** every env-shaped token mentioned by first-party code anywhere in the repo (not docs / compose / chart / examples / tests). */
function firstPartyMentions(candidates) {
  const found = new Map();
  const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|sh|bash|py|go|rs|swift|kt|java|rb|ps1|psm1|cs|json|toml|conf|ini|caddyfile)$|(^|\/)(Dockerfile[^/]*|Caddyfile|Makefile|entrypoint[^/]*)$/i;
  const files = walk(ROOT, (p) => {
    const r = rel(p);
    if (!CODE_EXT.test(r) || isTestFile(p) || /\.test\.sh$/.test(r)) return false;
    if (r.startsWith('docs/') || r.startsWith('charts/') || /^docker-compose/.test(r) || /\.env\.example$/.test(r)) return false;
    if (r === REL.registry || /(^|\/)package-lock\.json$/.test(r) || /images\.lock\.json$/.test(r)) return false;
    return true;
  });
  const families = new Set();
  for (const f of files) {
    const t = readText(f);
    if (t.length > 4_000_000) continue;
    const hits = [...new Set((t.match(/\b[A-Z][A-Z0-9_]*[A-Z0-9]\b/g) ?? []).filter((x) => candidates.has(x)))];
    const isJs = /\.[cm]?[jt]sx?$/.test(f);
    if (isJs && (hits.length || /[A-Z][A-Z0-9_]*_\$\{|\}_[A-Z][A-Z0-9_]*[A-Z0-9]/.test(t))) {
      // code, not comments: tokens of identifiers / strings / template parts, plus the template families
      const sf = ts.createSourceFile(f, t, ts.ScriptTarget.Latest, true, /x$/.test(f) ? ts.ScriptKind.TSX : f.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS);
      const seen = new Set();
      const visit = (n) => {
        if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) seen.add(n.text);
        else if (ts.isStringLiteralLike(n) || ts.isJsxText(n)) for (const x of n.text.match(/\b[A-Z][A-Z0-9_]*[A-Z0-9]\b/g) ?? []) seen.add(x);
        else if (ts.isTemplateExpression(n)) {
          for (const part of [n.head, ...n.templateSpans.map((s) => s.literal)]) for (const x of part.text.match(/\b[A-Z][A-Z0-9_]*[A-Z0-9]\b/g) ?? []) seen.add(x);
          const pattern = n.head.text + n.templateSpans.map((s) => `<*>${s.literal.text}`).join('');
          if (/^[A-Z0-9_]*(<\*>[A-Z0-9_]*)+$/.test(pattern) && /[A-Z]{3}/.test(pattern.replace(/<\*>/g, ' '))) families.add(pattern);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      for (const x of hits) if (seen.has(x)) { const s = found.get(x) ?? new Set(); s.add(rel(f)); found.set(x, s); }
      continue;
    }
    for (const x of hits) { const s = found.get(x) ?? new Set(); s.add(rel(f)); found.set(x, s); }
  }
  // a name a first-party template can build is not dead
  const famRes = [...families].map(familyRe);
  for (const c of candidates) if (!found.has(c) && famRes.some((re) => re.test(c))) found.set(c, new Set(['(built by a template literal)']));
  return found;
}

/** NEXT_PUBLIC_* names the frontend reads (build-time inlined) — resolves the registry's frontend-side rows for (a). */
function frontendPublicReads() {
  const out = new Set();
  const fe = path.join(ROOT, 'frontend');
  const files = [];
  for (const d of ['app', 'lib', 'components', 'hooks', 'src', 'content']) walk(path.join(fe, d), (p) => /\.[jt]sx?$/.test(p) && !isTestFile(p), files);
  for (const f of ['next.config.ts', 'next.config.js', 'next.config.mjs', 'proxy.ts', 'middleware.ts']) if (fs.existsSync(path.join(fe, f))) files.push(path.join(fe, f));
  for (const f of files) for (const m of readText(f).matchAll(/\b(NEXT_PUBLIC_[A-Z0-9_]+)\b/g)) out.add(m[1]);
  return out;
}

/** compose values that interpolate a name into ANOTHER key's value (`DATABASE_URL=…${POSTGRES_PASSWORD}…`). */
function composeInterpolations() {
  const used = new Set();
  for (const f of fs.readdirSync(ROOT).filter((n) => /^docker-compose.*\.ya?ml$/.test(n))) {
    for (const line of readText(path.join(ROOT, f)).split('\n')) {
      const key = (line.match(/^\s+-\s+([A-Z][A-Z0-9_]*)=/) ?? line.match(/^\s+([A-Za-z][A-Za-z0-9_-]*):/) ?? [])[1];
      for (const m of line.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) if (m[1] !== key) used.add(m[1]);
    }
  }
  return used;
}

// ── the inventory ───────────────────────────────────────────────────────────────────────────────────────────
function inventory() {
  const scan = scanBackend();
  const reg = readRegistry();
  const docs = docSources();
  const famRes = [...reg.families].map((p) => familyRe(p));
  const inRegistry = (n) => reg.rows.has(n) || famRes.some((re) => re.test(n));
  const vars = [...scan.reads.keys()].sort().map((name) => {
    const where = [];
    if (docs.envExample.has(name)) where.push('env example');
    if (docs.docs.has(name)) where.push('docs');
    if (docs.compose.has(name)) where.push('compose');
    if (docs.chart.has(name)) where.push('chart');
    return {
      name,
      readers: [...scan.reads.get(name)].sort(),
      switch: SWITCH_SUFFIX_RE.test(name) || reg.rows.has(name),
      registered: inRegistry(name),
      documented: where,
      docFiles: [...(docs.docs.get(name) ?? [])].sort(),
    };
  });
  const byName = new Map(vars.map((v) => [v.name, v]));
  // (a) registry rows with no read outside the registry
  const aDead = [], aMentionedOnly = [];
  const fePublic = frontendPublicReads();
  // a row a backend template can build (`DECISION_GATE_${purpose}_ACT_CAP_DISABLED`) is read indirectly — only
  // templates with a real literal prefix count, so `${x}_ENABLED` cannot vouch for every *_ENABLED row
  const templateFamilies = [...new Set([...scan.families.keys(), ...scan.mentionFamilies.keys()])].filter((p) => /^[A-Z][A-Z0-9_]{3,}/.test(p)).sort();
  const indirect = templateFamilies.map(familyRe);
  for (const [name, row] of [...reg.rows].sort()) {
    if (byName.has(name) || (name.startsWith('NEXT_PUBLIC_') && fePublic.has(name))) continue;
    if (indirect.some((re) => re.test(name))) continue;
    const m = scan.mentions.get(name);
    if (m && m.size) aMentionedOnly.push({ name, ...row, mentionedIn: [...m].sort() });
    else aDead.push({ name, ...row });
  }
  // (b) switch-shaped reads with no registry row
  const bUnregistered = vars.filter((v) => SWITCH_SUFFIX_RE.test(v.name) && !v.registered).map((v) => ({ name: v.name, readers: v.readers }));
  // (c) config keys nothing first-party mentions
  const keys = configKeys();
  const candidates = new Set([...keys.keys()].filter((n) => !byName.has(n)));
  const mentioned = firstPartyMentions(candidates);
  const interp = composeInterpolations();
  const cDead = [...candidates].sort().filter((n) => !mentioned.has(n) && !interp.has(n) && !NOT_APP_CONFIG.has(n)).map((n) => ({ name: n, setIn: [...keys.get(n)].sort() }));
  const families = [...scan.families].sort(([a], [b]) => (a < b ? -1 : 1)).map(([pattern, files]) => ({ pattern, readers: [...files].sort(), registered: reg.families.has(pattern) }));
  return { vars, families, templateFamilies, aDead, aMentionedOnly, bUnregistered, cDead, registryRows: reg.rows.size, registryFamilies: reg.families.size, helperCount: scan.helperCount, fileCount: scan.fileCount };
}

// ── allowlist ───────────────────────────────────────────────────────────────────────────────────────────────
const ALLOW_HEADER = `# Env reads that are undocumented TODAY (SEC-10, 2026-11-20). backend/scripts/config-inventory.mjs --check
# fails on any env read that is neither documented nor listed here, and on a line here that is documented or no
# longer read. Do not add to this list: document the new setting instead (a line in selfhost.env.example or a row
# in the relevant docs/*.md table). Regenerate only to shrink it: node backend/scripts/config-inventory.mjs --write-allowlist
`;
function readAllowlist() {
  const t = readText(path.join(ROOT, REL.allowlist));
  return new Set(t.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
}
function ratchet(inv) {
  const allow = readAllowlist();
  const undocumented = inv.vars.filter((v) => !v.documented.length).map((v) => v.name);
  const readSet = new Set(inv.vars.map((v) => v.name));
  const docSet = new Set(inv.vars.filter((v) => v.documented.length).map((v) => v.name));
  return {
    undocumented,
    fresh: undocumented.filter((n) => !allow.has(n)),
    staleDocumented: [...allow].filter((n) => docSet.has(n)).sort(),
    staleUnread: [...allow].filter((n) => !readSet.has(n)).sort(),
  };
}

// ── the report ──────────────────────────────────────────────────────────────────────────────────────────────
const RETIRED = [
  // names SEC-10 removed because nothing reads them (each checked by hand: no first-party read anywhere in the repo)
  { name: 'TRANSCRIPT_DUAL_WRITE', from: 'backend/.env.example', why: 'P5-A transcript merge switch; MERGE-1 left crossmodel_messages the only transcript table and no code reads it' },
  { name: 'TRANSCRIPT_WRITE', from: 'backend/.env.example', why: 'P5-A transcript write direction; same' },
  { name: 'TRANSCRIPT_READ', from: 'backend/.env.example', why: 'P5-A transcript read rollback; same' },
  { name: 'DIGBY_GIT_AUTHOR_NAME', from: 'docs/SELF_HOST.md (+ its served twin)', why: 'documented as the agent commit identity, but no code, script or image reads it' },
  { name: 'DIGBY_GIT_AUTHOR_EMAIL', from: 'docs/SELF_HOST.md (+ its served twin)', why: 'same' },
];
function render(inv) {
  const r = ratchet(inv);
  const n = inv.vars.length;
  const sw = inv.vars.filter((v) => v.switch);
  const doc = inv.vars.filter((v) => v.documented.length);
  const count = (pred) => inv.vars.filter(pred).length;
  const files = (list, max = 3) => list.length <= max ? list.map((f) => `\`${f.replace(/^backend\/src\//, '')}\``).join(', ') : `${list.slice(0, max).map((f) => `\`${f.replace(/^backend\/src\//, '')}\``).join(', ')} +${list.length - max} more`;
  const L = [];
  L.push('# Configuration inventory');
  L.push('');
  L.push('<!-- GENERATED by backend/scripts/config-inventory.mjs — do not edit by hand. -->');
  L.push('');
  L.push('Every environment setting the backend reads, whether it is documented, and whether it is a switch. Generated from');
  L.push('the code (roadmap SEC-10). Regenerate with `node backend/scripts/config-inventory.mjs --write`; it can lag the code');
  L.push('between regenerations. CI runs `--check` (`backend/scripts/config-inventory.test.ts`), which fails when a new env read');
  L.push('is undocumented or an allowlist line goes stale. See the script header for what counts as a read, a document and a switch.');
  L.push('');
  L.push('## Summary');
  L.push('');
  L.push('| | Count |');
  L.push('|---|---:|');
  L.push(`| Env vars the backend reads (\`backend/src\`, ${inv.fileCount} non-test files, ${inv.helperCount} env helpers found) | ${n} |`);
  L.push(`| Dynamic name families (\`<*>\` = a computed part) | ${inv.families.length} |`);
  L.push(`| Switches among them (\`*_DISABLED\` / \`*_ENABLED\` / \`*_ENFORCE\`, or a registry row) | ${sw.length} |`);
  L.push(`| Plain settings (not switches) | ${n - sw.length} |`);
  L.push(`| Documented somewhere | ${doc.length} |`);
  L.push(`| — in an env example (\`selfhost.env.example\`, \`backend/.env.example\`) | ${count((v) => v.documented.includes('env example'))} |`);
  L.push(`| — in \`docs/*.md\` | ${count((v) => v.documented.includes('docs'))} |`);
  L.push(`| — in a root \`docker-compose*.yml\` | ${count((v) => v.documented.includes('compose'))} |`);
  L.push(`| — in the Helm chart | ${count((v) => v.documented.includes('chart'))} |`);
  L.push(`| Undocumented (the ratchet allowlist) | ${r.undocumented.length} |`);
  L.push(`| — of which switches | ${inv.vars.filter((v) => !v.documented.length && v.switch).length} |`);
  L.push(`| Switch registry rows (\`platform/switch-registry.ts\`) / families | ${inv.registryRows} / ${inv.registryFamilies} |`);
  L.push(`| (a) Registry rows with no env read outside the registry: nothing mentions them / mentioned only | ${inv.aDead.length} / ${inv.aMentionedOnly.length} |`);
  L.push(`| (b) Switch-shaped reads with no registry row | ${inv.bUnregistered.length} |`);
  L.push(`| (c) Config keys set in compose / chart / an env example that no first-party code reads | ${inv.cDead.length} |`);
  L.push('');
  L.push('## Dead and drifting config');
  L.push('');
  L.push('### (c) Set but never read');
  L.push('');
  if (!inv.cDead.length) L.push('None. Every key a compose file, the chart or an env example sets is read by first-party code (or is a compose-level / library-read name; see `NOT_APP_CONFIG` in the script).');
  else {
    L.push('| Name | Set in |');
    L.push('|---|---|');
    for (const c of inv.cDead) L.push(`| \`${c.name}\` | ${c.setIn.map((s) => `\`${s}\``).join(', ')} |`);
  }
  L.push('');
  L.push('### Retired by SEC-10');
  L.push('');
  L.push('| Name | Removed from | Why |');
  L.push('|---|---|---|');
  for (const x of RETIRED) L.push(`| \`${x.name}\` | ${x.from} | ${x.why} |`);
  L.push('');
  L.push('## Proposed for the Fleet lane');
  L.push('');
  L.push('`platform/switch-registry.ts` belongs to the Fleet Supervisor lane, so SEC-10 lists these instead of editing the');
  L.push('registry. Each needs a registry decision there (and, for (b), its SWITCH_COUNT_LEDGER line).');
  L.push('');
  L.push(`### (a) Registry rows nothing reads (${inv.aDead.length + inv.aMentionedOnly.length})`);
  L.push('');
  if (!inv.aDead.length && !inv.aMentionedOnly.length) L.push('None: every registry row has an env read outside the registry.');
  else {
    L.push('| Name | Area | Kind | Status |');
    L.push('|---|---|---|---|');
    for (const a of inv.aDead) L.push(`| \`${a.name}\` | ${a.area} | ${a.kind} | dead: no mention outside the registry and tests |`);
    for (const a of inv.aMentionedOnly) L.push(`| \`${a.name}\` | ${a.area} | ${a.kind} | no direct read; named in ${files(a.mentionedIn)} (read indirectly, or dead: check) |`);
  }
  L.push('');
  L.push(`### (b) Switch-shaped reads with no registry row (${inv.bUnregistered.length})`);
  L.push('');
  if (!inv.bUnregistered.length) L.push('None.');
  else {
    L.push('| Name | Read by |');
    L.push('|---|---|');
    for (const b of inv.bUnregistered) L.push(`| \`${b.name}\` | ${files(b.readers)} |`);
  }
  L.push('');
  L.push('## Dynamic families');
  L.push('');
  L.push('| Pattern | Registered family | Read by |');
  L.push('|---|---|---|');
  for (const f of inv.families) L.push(`| \`${f.pattern}\` | ${f.registered ? 'yes' : ''} | ${files(f.readers)} |`);
  L.push('');
  L.push('## Every env var the backend reads');
  L.push('');
  L.push('Switch: `S` = switch-shaped or registered (`S*` = switch-shaped with no registry row). Documented: where the name appears.');
  L.push('');
  L.push('| Name | Switch | Documented | Read by |');
  L.push('|---|---|---|---|');
  for (const v of inv.vars) {
    const s = v.switch ? (v.registered ? 'S' : 'S*') : '';
    L.push(`| \`${v.name}\` | ${s} | ${v.documented.length ? v.documented.join(', ') : '**no**'} | ${files(v.readers)} |`);
  }
  L.push('');
  return L.join('\n');
}

// ── main ────────────────────────────────────────────────────────────────────────────────────────────────────
function main() {
  const inv = inventory();
  if (flag('--json')) { process.stdout.write(JSON.stringify({ ...inv, ratchet: ratchet(inv) }, null, 2) + '\n'); return 0; }
  const docPath = path.join(ROOT, REL.doc);
  const text = render(inv);
  if (flag('--write-allowlist')) {
    const r = ratchet(inv);
    fs.writeFileSync(path.join(ROOT, REL.allowlist), ALLOW_HEADER + r.undocumented.join('\n') + '\n');
    console.log(`wrote ${REL.allowlist} (${r.undocumented.length} names)`);
  }
  if (flag('--write')) {
    fs.writeFileSync(docPath, text);
    console.log(`wrote ${REL.doc}`);
  }
  const r = ratchet(inv);
  const sw = inv.vars.filter((v) => v.switch).length;
  console.log(`config inventory: ${inv.vars.length} env vars read (${sw} switches), ${inv.vars.length - r.undocumented.length} documented, ${r.undocumented.length} undocumented; families ${inv.families.length}; dead (a) ${inv.aDead.length}+${inv.aMentionedOnly.length} mentioned-only, (b) ${inv.bUnregistered.length}, (c) ${inv.cDead.length}`);
  if (!flag('--check') && !flag('--check-doc')) return 0; // --check-doc = --check plus the report
  const problems = [];
  for (const n of r.fresh) {
    const v = inv.vars.find((x) => x.name === n);
    problems.push(`NEW undocumented env read ${n} (read by ${v.readers.slice(0, 3).join(', ')}). Document it — a line in selfhost.env.example or a row in the relevant docs/*.md table — then run \`node backend/scripts/config-inventory.mjs --write\`.`);
  }
  for (const n of r.staleDocumented) problems.push(`${n} is documented now — drop it from ${REL.allowlist}.`);
  for (const n of r.staleUnread) problems.push(`${n} is no longer read by backend/src — drop it from ${REL.allowlist}.`);
  // The report is NOT part of the CI gate (see the header): only --check-doc compares it.
  if (flag('--check-doc') && readText(docPath) !== text) problems.push(`${REL.doc} is stale — run \`node backend/scripts/config-inventory.mjs --write\` and commit the result.`);
  for (const p of problems) console.log(`✗ ${p}`);
  console.log(problems.length ? `\n${problems.length} config-inventory problem(s).` : 'config inventory OK.');
  return problems.length ? 1 : 0;
}
process.exitCode = main();
