/**
 * G19 Cowork Mode — Scoped Local-Folder Access security & handler tests (Windows agent).
 *
 * Verifies the Windows agent's `dist/local-files.js` AND top-level command
 * router (`dist/commands.js` `executeCommand`) for:
 *  - empty allowlist fail-closed rejection;
 *  - HMAC allowlist signature enforcement via `deps.localFilesSigningKey`;
 *  - `..` traversal, Windows system dirs (`C:\Windows`, `C:\Program Files`),
 *    UNC paths, alternate data streams, bare home dirs, and sensitive subpaths
 *    (`AppData/Local/Google/Chrome`, `.ssh`, `.aws`, `.git/config`, `.env*`,
 *    `*.pem`, `*.key`, `id_ed25519`);
 *  - real temp-dir symlink escape prevention on read, list, search, and write
 *    (including non-existent write targets through symlinked parent dirs and
 *    leaf symlinks);
 *  - hard byte/entry/match caps and zero shell/delete/chmod/exec calls.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const lf = await import(join(pkgRoot, 'dist', 'local-files.js'));
const cmds = await import(join(pkgRoot, 'dist', 'commands.js'));

const {
  MAX_READ_BYTES,
  MAX_WRITE_BYTES,
  MAX_LIST_ENTRIES,
  MAX_SEARCH_MATCHES,
  signLocalFoldersAllowlist,
  signingKeyFromAgentToken,
  validateAllowedFolderPath,
} = lf;
const { executeCommand } = cmds;

const dummyDeps = (extra = {}) => ({
  surface: {},
  input: {},
  ...extra,
});
const dummyGeom = () => ({ imageWidth: 0, imageHeight: 0, screenWidth: 0, screenHeight: 0 });

function makeTestSandbox() {
  const realTmp = realpathSync(tmpdir());
  const base = /^\/(?:private|var)(?:\/|$)/i.test(realTmp)
    ? join(homedir(), '.cache')
    : realTmp;
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'digby-cowork-win-test-'));
  const allowedRo = join(root, 'docs-ro');
  const allowedRw = join(root, 'docs-rw');
  const outside = join(root, 'outside');
  mkdirSync(allowedRo, { recursive: true });
  mkdirSync(allowedRw, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(allowedRo, 'report.md'), 'Quarterly metrics needle\n', 'utf8');
  writeFileSync(join(allowedRo, '.env'), 'DB_PASS=secret\n', 'utf8');
  writeFileSync(join(allowedRo, 'private.key'), 'KEY\n', 'utf8');
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_WIN_SECRET\n', 'utf8');
  symlinkSync(join(outside, 'secret.txt'), join(allowedRo, 'link-out.txt'));
  symlinkSync(outside, join(allowedRw, 'dir-out'));
  writeFileSync(join(allowedRw, 'keep.txt'), 'safe', 'utf8');
  symlinkSync(join(allowedRw, 'keep.txt'), join(allowedRw, 'leaf-link.txt'));
  return { root, allowedRo, allowedRw, outside };
}

test('Windows agent executeCommand rejects empty allowlist and bad signatures', async () => {
  const token = 'win-agent-secret-token';
  const key = signingKeyFromAgentToken(token);

  const empty = await executeCommand('local_list_files', { allowedFolders: [] }, dummyDeps({ localFilesSigningKey: key }), dummyGeom());
  assert.equal(empty.ok, false);
  assert.match(empty.error, /No allowed local folders/i);

  const sb = makeTestSandbox();
  try {
    const allowedFolders = [{ path: sb.allowedRo, mode: 'read_only' }];
    const unsigned = await executeCommand(
      'local_list_files',
      { allowedFolders, path: sb.allowedRo },
      dummyDeps({ localFilesSigningKey: key }),
      dummyGeom(),
    );
    assert.equal(unsigned.ok, false);
    assert.match(unsigned.error, /signature|timestamp/i);

    const signed = signLocalFoldersAllowlist(allowedFolders, key);
    const ok = await executeCommand(
      'local_list_files',
      { ...signed, path: sb.allowedRo },
      dummyDeps({ localFilesSigningKey: key }),
      dummyGeom(),
    );
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.result.entries.map((e) => e.name), ['report.md']);
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('Windows-specific forbidden paths, UNC, ADS, and sensitive directories are blocked', () => {
  const blocked = [
    'C:\\',
    'D:/',
    'C:\\Windows',
    'C:\\Windows\\System32\\drivers\\etc\\hosts',
    'C:\\Program Files\\Git',
    'C:\\Program Files (x86)\\Common Files',
    'C:\\ProgramData\\Secrets',
    'C:\\Users\\paul',
    '\\\\server\\share\\file.txt',
    'C:\\Users\\paul\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies',
    'C:\\Users\\paul\\Documents\\notes.txt:hiddenstream',
    'C:\\Users\\paul\\.ssh\\id_rsa',
    'C:\\Users\\paul\\.aws\\credentials',
    'C:\\Users\\paul\\Documents\\repo\\.git\\config',
    'C:\\Users\\paul\\Documents\\.env.local',
    'C:\\Users\\paul\\Documents\\cert.pem',
    'C:\\Users\\paul\\Documents\\..\\Desktop',
  ];
  for (const p of blocked) {
    assert.equal(validateAllowedFolderPath(p).ok, false, `expected blocked: ${p}`);
  }
  assert.equal(validateAllowedFolderPath('C:\\Users\\paul\\Documents\\Cowork').ok, true);
});

test('Windows agent real-disk handlers enforce symlink escapes, read_only, and caps', async () => {
  const sb = makeTestSandbox();
  try {
    const allowedFolders = [
      { path: sb.allowedRo, mode: 'read_only' },
      { path: sb.allowedRw, mode: 'read_write' },
    ];
    const key = signingKeyFromAgentToken('tok-win');
    const signed = signLocalFoldersAllowlist(allowedFolders, key);
    const deps = dummyDeps({ localFilesSigningKey: key });

    // Read inside allowlist works
    const rd = await executeCommand('local_read_file', { ...signed, path: join(sb.allowedRo, 'report.md') }, deps, dummyGeom());
    assert.equal(rd.ok, true);
    assert.match(rd.result.content, /Quarterly metrics needle/);

    // Symlink escape on read blocked
    const escRd = await executeCommand('local_read_file', { ...signed, path: join(sb.allowedRo, 'link-out.txt') }, deps, dummyGeom());
    assert.equal(escRd.ok, false);
    assert.match(escRd.error, /escape/i);

    // Search skips .env and escaping symlink
    const srch = await executeCommand('local_search_files', { ...signed, query: 'needle' }, deps, dummyGeom());
    assert.equal(srch.ok, true);
    assert.equal(srch.result.matchCount, 1);

    const srchOut = await executeCommand('local_search_files', { ...signed, query: 'OUTSIDE_WIN_SECRET' }, deps, dummyGeom());
    assert.equal(srchOut.ok, true);
    assert.equal(srchOut.result.matchCount, 0);

    // Write into read_only blocked
    const roWr = await executeCommand('local_write_file', { ...signed, path: join(sb.allowedRo, 'x.txt'), content: 'no' }, deps, dummyGeom());
    assert.equal(roWr.ok, false);
    assert.match(roWr.error, /read-only/i);

    // Write via escaping symlink dir blocked
    const dirEscWr = await executeCommand('local_write_file', { ...signed, path: join(sb.allowedRw, 'dir-out', 'evil.txt'), content: 'no' }, deps, dummyGeom());
    assert.equal(dirEscWr.ok, false);
    assert.match(dirEscWr.error, /escape/i);

    // Write via leaf symlink blocked
    const leafWr = await executeCommand('local_write_file', { ...signed, path: join(sb.allowedRw, 'leaf-link.txt'), content: 'bad' }, deps, dummyGeom());
    assert.equal(leafWr.ok, false);
    assert.equal(readFileSync(join(sb.allowedRw, 'keep.txt'), 'utf8'), 'safe');

    // Valid write succeeds
    const okWr = await executeCommand('local_write_file', { ...signed, path: join(sb.allowedRw, 'out.txt'), content: 'hello win cowork' }, deps, dummyGeom());
    assert.equal(okWr.ok, true);
    assert.equal(readFileSync(join(sb.allowedRw, 'out.txt'), 'utf8'), 'hello win cowork');

    // Caps
    const tooBig = await executeCommand('local_write_file', { ...signed, path: join(sb.allowedRw, 'big.txt'), content: 'z'.repeat(MAX_WRITE_BYTES + 1) }, deps, dummyGeom());
    assert.equal(tooBig.ok, false);
    assert.equal(MAX_READ_BYTES, 256 * 1024);
    assert.equal(MAX_LIST_ENTRIES, 200);
    assert.equal(MAX_SEARCH_MATCHES, 50);
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('structural pins: zero shell/delete in local-files.ts and commands/index wiring', () => {
  const lfSrc = readFileSync(join(pkgRoot, 'src', 'local-files.ts'), 'utf8');
  assert.ok(!lfSrc.includes('child_process'));
  assert.ok(!/\b(?:unlinkSync|rmSync|rmdirSync|chmodSync|execSync|execFile|spawn)\b/.test(lfSrc));
  const cmdSrc = readFileSync(join(pkgRoot, 'src', 'commands.ts'), 'utf8');
  assert.ok(cmdSrc.includes('LOCAL_FILE_METHODS'));
  const idxSrc = readFileSync(join(pkgRoot, 'src', 'index.ts'), 'utf8');
  assert.ok(idxSrc.includes('localFilesSigningKey'));
});

test('f6278c92 replay: configured-but-unusable folders are named per folder, distinct from an empty allowlist', async () => {
  const sb = makeTestSandbox();
  const ex = (method, params) => executeCommand(method, params, dummyDeps(), dummyGeom());
  try {
    const missing = join(sb.root, 'not-on-this-device');

    // No folder configured at all stays the fail-closed empty_allowlist error.
    const none = await ex('local_list_files', {});
    assert.equal(none.ok, false);
    assert.match(none.error, /No allowed local folders configured/i);

    // Folders configured, none usable: list reports each folder's status instead of a bare empty list.
    const listed = (await ex('local_list_files', {
      allowedFolders: [{ path: missing, mode: 'read_only' }, { path: 'relative/path', mode: 'read_write' }],
    })).result;
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.entries, []);
    assert.equal(listed.folders.length, 2);
    assert.equal(listed.folders[0].status, 'missing');
    assert.equal(listed.folders[0].reason, 'ENOENT');
    assert.equal(listed.folders[1].status, 'rejected');
    assert.ok(listed.warning.includes(missing), 'warning names the missing path');

    // Search and a path-targeted list say folders ARE configured and name the ones that are not usable.
    const searched = await ex('local_search_files', { allowedFolders: [{ path: missing, mode: 'read_only' }], query: '.log' });
    assert.equal(searched.ok, false);
    assert.ok(searched.error.startsWith('Allowed local folders are configured, but none can be used on this device.'));
    assert.ok(searched.error.includes(`"${missing}" (missing on this device: ENOENT)`));
    assert.ok(!searched.error.includes('None of the allowed local folders exist'));

    const byPath = await ex('local_list_files', { allowedFolders: [{ path: missing, mode: 'read_only' }], path: missing });
    assert.equal(byPath.ok, false);
    assert.ok(byPath.error.includes(`"${missing}"`));

    // A usable folder alongside an unusable one is listed and the unusable one is still reported.
    const mixed = (await ex('local_list_files', {
      allowedFolders: [{ path: sb.allowedRo, mode: 'read_only' }, { path: missing, mode: 'read_only' }],
    })).result;
    assert.equal(mixed.count, 1);
    assert.equal(mixed.folders[0].status, 'ok');
    assert.equal(mixed.folders[1].status, 'missing');
    assert.ok(mixed.warning.includes('1 of 2'));
    assert.equal(mixed.entries[0].mode, 'read_only');
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('main product line B1 replay: an unreadable allowed folder is never reported ok or searched as a confident zero', async (t) => {
  const sb = makeTestSandbox();
  const ex = (method, params) => executeCommand(method, params, dummyDeps(), dummyGeom());
  try {
    // A plain file configured as a folder is rejected, not "ok".
    const notDir = join(sb.root, 'plain-file.txt');
    writeFileSync(notDir, 'x');
    const fileFolderRes = await ex('local_list_files', { allowedFolders: [{ path: notDir, mode: 'read_only' }] });
    assert.equal(fileFolderRes.ok, true);
    assert.equal(fileFolderRes.result.folders[0].status, 'rejected');
    assert.equal(fileFolderRes.result.folders[0].reason, 'not_a_directory');
    assert.equal(fileFolderRes.result.entries.length, 0);

    // mode-000 root holding a needle: realpath resolves, so only a real read probe catches it.
    const locked = join(sb.root, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'needle.txt'), 'findme-token');
    chmodSync(locked, 0o000);
    let probe = 'readable';
    try { accessSync(locked, constants.R_OK | constants.X_OK); } catch (err) { probe = err.code; }
    if (process.platform === 'win32' || process.getuid?.() === 0 || probe !== 'EACCES') {
      chmodSync(locked, 0o755);
      t.skip(`running privileged or no POSIX modes (probe: ${String(probe)}): the hazard cannot be staged here`);
      return;
    }
    try {
      const listedRes = await ex('local_list_files', { allowedFolders: [{ path: locked, mode: 'read_only' }, { path: sb.allowedRo, mode: 'read_only' }] });
      assert.equal(listedRes.ok, true);
      assert.equal(listedRes.result.folders[0].status, 'not_accessible');
      assert.equal(listedRes.result.folders[0].reason, 'EACCES');
      assert.ok(listedRes.result.warning.includes('1 of 2'));

      const onlyRes = await ex('local_search_files', { allowedFolders: [{ path: locked, mode: 'read_only' }], query: 'findme-token' });
      assert.equal(onlyRes.ok, false);
      assert.ok(onlyRes.error.includes(`"${locked}" (not accessible on this device: EACCES)`), onlyRes.error);

      const mixedRes = await ex('local_search_files', { allowedFolders: [{ path: locked, mode: 'read_only' }, { path: sb.allowedRo, mode: 'read_only' }], query: 'findme-token' });
      assert.equal(mixedRes.ok, true);
      assert.equal(mixedRes.result.matchCount, 0);
      assert.ok(mixedRes.result.warning && mixedRes.result.warning.includes(`"${locked}" (not accessible on this device: EACCES)`), 'mixed search still names the unusable folder');
    } finally {
      chmodSync(locked, 0o755);
    }

    // A search that TARGETS an unreadable subdirectory of a usable folder is an error, not ok:true with 0 matches.
    const hidden = join(sb.allowedRo, 'hidden');
    mkdirSync(hidden);
    writeFileSync(join(hidden, 'needle.txt'), 'findme-token');
    chmodSync(hidden, 0o000);
    try {
      const targeted = await ex('local_search_files', { allowedFolders: [{ path: sb.allowedRo, mode: 'read_only' }], query: 'findme-token', path: hidden });
      assert.equal(targeted.ok, false);
      assert.ok(targeted.error.includes('EACCES'), `error names the read failure: ${targeted.error}`);
      assert.ok(!targeted.error.includes('\n'));

      const fromRoot = await ex('local_search_files', { allowedFolders: [{ path: sb.allowedRo, mode: 'read_only' }], query: 'findme-token' });
      assert.equal(fromRoot.ok, true);
      assert.ok(fromRoot.result.warning && fromRoot.result.warning.includes('EACCES'), `unreadable subfolder is named: ${fromRoot.result.warning}`);
    } finally {
      chmodSync(hidden, 0o755);
    }

    // Canonical policy is checked BEFORE the read probe: an unreadable alias onto a `.ssh` directory is
    // rejected/sensitive_path, never not_accessible/EACCES.
    const sshDir = join(sb.root, 'home-like', '.ssh');
    mkdirSync(dirname(sshDir), { recursive: true });
    mkdirSync(sshDir);
    writeFileSync(join(sshDir, 'config'), 'findme-token');
    const alias = join(sb.root, 'alias-to-ssh');
    symlinkSync(sshDir, alias, 'dir');
    chmodSync(sshDir, 0o000);
    try {
      const listedRes = await ex('local_list_files', { allowedFolders: [{ path: alias, mode: 'read_only' }] });
      assert.equal(listedRes.ok, true);
      assert.equal(listedRes.result.folders[0].status, 'rejected');
      assert.equal(listedRes.result.folders[0].reason, 'sensitive_path');
    } finally {
      chmodSync(sshDir, 0o755);
    }
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('main product line B2 replay: raw configured paths are escaped in warning and error text', async () => {
  const sb = makeTestSandbox();
  const ex = (method, params) => executeCommand(method, params, dummyDeps(), dummyGeom());
  let checked = 0;
  try {
    const hostile = 'C:\\tmp\\allowed\n**INJECTED** `x` [l](u) "q" \\ *em* <b>';
    const injectedRes = await ex('local_list_files', { allowedFolders: [{ path: hostile, mode: 'read_only' }, { path: sb.allowedRo, mode: 'read_only' }] });
    assert.equal(injectedRes.ok, true);
    assert.equal(injectedRes.result.folders[0].status, 'rejected');
    assert.equal(injectedRes.result.folders[0].path, hostile, 'structured field keeps the raw configured path');
    assert.equal(typeof injectedRes.result.warning, 'string');
    const text = injectedRes.result.warning;
    assert.ok(!text.includes('\n'), 'no raw newline');
    assert.ok(!text.includes('**INJECTED**'), 'no raw bold');
    assert.ok(!text.includes('`x`'), 'no raw backticks');
    assert.ok(!text.includes('[l](u)'), 'no raw link');
    assert.ok(!text.includes('*em*'), 'no raw emphasis');
    assert.ok(!text.includes('<b>'), 'no raw tag');
    assert.ok(text.includes('INJECTED'), 'path still readable');
    checked += 1;

    const rejectedRes = await ex('local_search_files', { allowedFolders: [{ path: hostile, mode: 'read_only' }], query: 'x' });
    assert.equal(rejectedRes.ok, false);
    assert.ok(!rejectedRes.error.includes('\n') && !rejectedRes.error.includes('**INJECTED**'));
    assert.ok(!rejectedRes.error.includes('`x`') && !rejectedRes.error.includes('[l](u)'));
    checked += 1;
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
  // The escaping assertions above must actually have run; an early return must not pass silently.
  assert.equal(checked, 2, 'both escaping checks ran');
});
