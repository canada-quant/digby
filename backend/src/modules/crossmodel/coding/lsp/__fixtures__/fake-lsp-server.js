#!/usr/bin/env node
/**
 * A FAKE language server for the ENG-13 client tests: speaks LSP (JSON-RPC 2.0,
 * Content-Length framing) over stdio, and answers from a plain-text scan of
 * the workspace — no type system.
 *
 *   definition   first `function|const|let|class|def <word>` in the workspace
 *                (the word `ExternalThing` resolves OUTSIDE the root: FAKE_LSP_EXTERNAL)
 *   references   every whole-word occurrence in the workspace (+ one external for ExternalThing)
 *   prepareRename / rename   the word at the position / every occurrence
 *   diagnostics  pushed after didOpen / didChange: `ERROR_HERE[:name]` → an error,
 *                `WARN_HERE` → a warning (message "fake error: <name>")
 *
 * Knobs (env):
 *   FAKE_LSP_BEHAVIOR  comma list: hang-initialize, crash-on-definition, hang-references,
 *                      banner, no-diagnostics, versionless, links, no-prepare, exit-127
 *   FAKE_LSP_RENAME_MODE  changes (default) | documentChanges | overlap | outside | create | stale-version
 *   FAKE_LSP_EXTERNAL  absolute path used for out-of-root locations
 *   FAKE_LSP_LOG       append one line per received message (and init options) to this file
 */
'use strict';
const fs = require('fs');
const path = require('path');

const behavior = new Set(String(process.env.FAKE_LSP_BEHAVIOR || '').split(',').map((s) => s.trim()).filter(Boolean));
const renameMode = process.env.FAKE_LSP_RENAME_MODE || 'changes';
const external = process.env.FAKE_LSP_EXTERNAL || '/opt/fake-lib/lib.fake.d.ts';
const logFile = process.env.FAKE_LSP_LOG || '';

if (behavior.has('exit-127')) {
  process.stderr.write('__DIGBY_LSP_MISSING__\n');
  process.exit(127);
}
if (behavior.has('banner')) process.stdout.write('Welcome! a login banner on stdout\n');

let root = null;
const docs = new Map(); // abs path -> { text, version }

function log(line) { if (logFile) fs.appendFileSync(logFile, `${line}\n`); }

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const frame = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
  // Split every frame in two writes so the client sees partial chunks.
  const cut = Math.max(1, Math.floor(frame.length / 2));
  process.stdout.write(frame.subarray(0, cut));
  process.stdout.write(frame.subarray(cut));
}

const uriToPath = (uri) => decodeURIComponent(new URL(uri).pathname);
const pathToUri = (p) => 'file://' + p.split('/').map(encodeURIComponent).join('/');
const splitLines = (text) => text.split(/\r\n|\r|\n/);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function textOfPath(p) {
  const d = docs.get(p);
  if (d) return d.text;
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

function wordAt(text, pos) {
  const line = splitLines(text)[pos.line] || '';
  let s = pos.character;
  let e = pos.character;
  while (s > 0 && /[\w$]/.test(line[s - 1])) s--;
  while (e < line.length && /[\w$]/.test(line[e])) e++;
  return { word: line.slice(s, e), start: s, end: e };
}

function workspaceFiles() {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(?:[cm]?[jt]sx?|pyi?)$/.test(e.name)) out.push(p);
    }
  };
  if (root) walk(root);
  return out.sort();
}

function occurrences(word) {
  const out = [];
  const re = new RegExp(`(?<![\\w$])${escapeRe(word)}(?![\\w$])`, 'g');
  for (const file of workspaceFiles()) {
    const text = textOfPath(file);
    if (text === null) continue;
    splitLines(text).forEach((l, i) => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(l))) out.push({ uri: pathToUri(file), range: { start: { line: i, character: m.index }, end: { line: i, character: m.index + word.length } } });
    });
  }
  return out;
}

function definitionOf(word) {
  if (word === 'ExternalThing') return { uri: pathToUri(external), range: { start: { line: 4, character: 2 }, end: { line: 4, character: 15 } } };
  const re = new RegExp(`\\b(?:function|const|let|class|def)\\s+(${escapeRe(word)})(?![\\w$])`);
  for (const file of workspaceFiles()) {
    const text = textOfPath(file);
    if (text === null) continue;
    const lines = splitLines(text);
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i]);
      if (m) {
        const ch = m.index + m[0].length - word.length;
        return { uri: pathToUri(file), range: { start: { line: i, character: ch }, end: { line: i, character: ch + word.length } } };
      }
    }
  }
  return null;
}

function publish(p) {
  if (behavior.has('no-diagnostics')) return;
  const d = docs.get(p);
  if (!d) return;
  const diagnostics = [];
  splitLines(d.text).forEach((l, i) => {
    const err = /ERROR_HERE(?::(\w+))?/g;
    let m;
    while ((m = err.exec(l))) diagnostics.push({ range: { start: { line: i, character: m.index }, end: { line: i, character: m.index + m[0].length } }, severity: 1, source: 'fake', code: 'E1', message: `fake error: ${m[1] || 'marker'}` });
    const warn = /WARN_HERE/g;
    while ((m = warn.exec(l))) diagnostics.push({ range: { start: { line: i, character: m.index }, end: { line: i, character: m.index + 9 } }, severity: 2, source: 'fake', code: 'W1', message: 'fake warning' });
  });
  const params = { uri: pathToUri(p), diagnostics };
  if (!behavior.has('versionless')) params.version = d.version;
  setTimeout(() => send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params }), 15);
}

function renameEdit(word, newName) {
  const byUri = new Map();
  for (const o of occurrences(word)) {
    const arr = byUri.get(o.uri) || [];
    arr.push({ range: o.range, newText: newName });
    byUri.set(o.uri, arr);
  }
  const entries = [...byUri.entries()];
  if (renameMode === 'overlap' && entries.length) {
    const [, edits] = entries[0];
    const r = edits[0].range;
    edits.push({ range: { start: r.start, end: { line: r.end.line, character: r.end.character + 1 } }, newText: 'CLASH' });
  }
  if (renameMode === 'outside') entries.push([pathToUri(external), [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: newName }]]);
  if (renameMode === 'changes' || renameMode === 'overlap' || renameMode === 'outside') return { changes: Object.fromEntries(entries) };
  const documentChanges = entries.map(([uri, edits]) => {
    const open = docs.get(uriToPath(uri));
    const version = renameMode === 'stale-version' && open ? open.version + 41 : open ? open.version : null;
    return { textDocument: { uri, version }, edits };
  });
  if (renameMode === 'create') documentChanges.push({ kind: 'create', uri: pathToUri(path.join(root || '/', 'created.ts')) });
  return { documentChanges };
}

function handle(msg) {
  if (msg.method === undefined) { log(`response ${msg.id} ${JSON.stringify(msg.result !== undefined ? msg.result : msg.error)}`); return; }
  log(`${msg.method}${msg.params && msg.params.textDocument && msg.params.textDocument.uri ? ` ${msg.params.textDocument.uri}` : ''}${msg.params && msg.params.textDocument && msg.params.textDocument.version !== undefined ? ` v${msg.params.textDocument.version}` : ''}`);
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      log(`init-options ${JSON.stringify(p.initializationOptions || null)}`);
      log(`init-processId ${p.processId}`);
      if (behavior.has('hang-initialize')) return;
      root = p.rootUri ? uriToPath(p.rootUri) : null;
      reply({
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          renameProvider: behavior.has('no-prepare') ? true : { prepareProvider: true },
        },
        serverInfo: { name: 'fake-lsp', version: '0.0.1' },
      });
      return;
    case 'initialized':
      send({ jsonrpc: '2.0', id: 'cfg-1', method: 'workspace/configuration', params: { items: [{ section: 'python' }, { section: 'other' }] } });
      send({ jsonrpc: '2.0', method: 'window/logMessage', params: { type: 3, message: 'fake server ready' } });
      return;
    case 'textDocument/didOpen':
      docs.set(uriToPath(p.textDocument.uri), { text: p.textDocument.text, version: p.textDocument.version });
      publish(uriToPath(p.textDocument.uri));
      return;
    case 'textDocument/didChange': {
      const fp = uriToPath(p.textDocument.uri);
      const d = docs.get(fp) || { text: '', version: 0 };
      d.text = p.contentChanges[p.contentChanges.length - 1].text;
      d.version = p.textDocument.version;
      docs.set(fp, d);
      publish(fp);
      return;
    }
    case 'textDocument/didClose':
      docs.delete(uriToPath(p.textDocument.uri));
      return;
    case 'textDocument/definition': {
      if (behavior.has('crash-on-definition')) { process.stderr.write('fake server: boom on definition\n'); process.exit(3); }
      const text = textOfPath(uriToPath(p.textDocument.uri)) || '';
      const loc = definitionOf(wordAt(text, p.position).word);
      if (loc && behavior.has('links')) reply([{ targetUri: loc.uri, targetRange: loc.range, targetSelectionRange: loc.range }]);
      else reply(loc);
      return;
    }
    case 'textDocument/references': {
      if (behavior.has('hang-references')) return;
      const text = textOfPath(uriToPath(p.textDocument.uri)) || '';
      const { word } = wordAt(text, p.position);
      const refs = word ? occurrences(word) : [];
      if (word === 'ExternalThing') refs.push({ uri: pathToUri(external), range: { start: { line: 4, character: 2 }, end: { line: 4, character: 15 } } });
      reply(refs);
      return;
    }
    case 'textDocument/prepareRename': {
      const text = textOfPath(uriToPath(p.textDocument.uri)) || '';
      const w = wordAt(text, p.position);
      reply(w.word ? { range: { start: { line: p.position.line, character: w.start }, end: { line: p.position.line, character: w.end } }, placeholder: w.word } : null);
      return;
    }
    case 'textDocument/rename': {
      const text = textOfPath(uriToPath(p.textDocument.uri)) || '';
      const { word } = wordAt(text, p.position);
      reply(word ? renameEdit(word, p.newName) : null);
      return;
    }
    case 'shutdown':
      reply(null);
      return;
    case 'exit':
      process.exit(0);
      return;
    default:
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `fake: no ${msg.method}` } });
  }
}

let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('ascii'));
    if (!m) { buf = buf.subarray(end + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < end + 4 + len) return;
    const body = buf.subarray(end + 4, end + 4 + len).toString('utf8');
    buf = buf.subarray(end + 4 + len);
    try { handle(JSON.parse(body)); } catch (err) { process.stderr.write(`fake server: ${err && err.message}\n`); }
  }
});
process.stdin.on('end', () => process.exit(0));
