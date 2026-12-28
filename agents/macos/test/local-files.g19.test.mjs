/**
 * G19 Cowork Mode — Scoped Local-Folder Access security & handler tests (macOS agent).
 *
 * Exercises real disk operations (`fs.realpathSync`, real symlinks, real nested
 * files) against the compiled `dist/local-files.js` module and verifies:
 *  - empty allowlist refusal (default fail-closed);
 *  - HMAC allowlist signature enforcement (missing / tampered / expired);
 *  - `..` traversal rejection;
 *  - real symlink escapes (file symlink outside root, directory symlink outside
 *    root for new write targets, leaf symlink write refusal, symlink to `.env`);
 *  - sensitive files & directories hidden from list/search and blocked on read/write
 *    (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.git/config`, `Library/Keychains`,
 *     `AppData/Local/Google/Chrome`, `Cookies`, `.env`, `.env.local`, `*.pem`,
 *     `*.key`, `id_rsa`, `id_ed25519`);
 *  - forbidden system/root paths (`/`, `/etc`, `/System`, `/usr`, `/var`, `/private`,
 *    `C:\Windows`, `C:\Program Files`, bare home dirs);
 *  - read_only vs read_write enforcement + byte/entry/match caps;
 *  - structural pin that `src/index.ts` wires all 4 `local_*` commands and
 *    `src/local-files.ts` never imports `child_process` or deletes files.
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
const mod = await import(join(pkgRoot, 'dist', 'local-files.js'));

const {
  MAX_READ_BYTES,
  MAX_WRITE_BYTES,
  MAX_LIST_ENTRIES,
  MAX_SEARCH_MATCHES,
  executeLocalFileCommand,
  signLocalFoldersAllowlist,
  signingKeyFromAgentToken,
  validateAllowedFolderPath,
} = mod;

function makeTestSandbox() {
  const realTmp = realpathSync(tmpdir());
  // On macOS tmpdir resolves under /private/var (rightly blocked by the guard).
  // Place test fixtures under ~/.cache on macOS and under /tmp on Linux CI.
  const base = /^\/(?:private|var)(?:\/|$)/i.test(realTmp)
    ? join(homedir(), '.cache')
    : realTmp;
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'digby-cowork-mac-test-'));
  const allowedRo = join(root, 'allowed-ro');
  const allowedRw = join(root, 'allowed-rw');
  const outside = join(root, 'outside-secret');
  mkdirSync(allowedRo, { recursive: true });
  mkdirSync(allowedRw, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(allowedRo, 'hello.txt'), 'Hello from read-only folder\nLine two needle\n', 'utf8');
  writeFileSync(join(allowedRo, '.env'), 'SECRET_KEY=should-never-leak\n', 'utf8');
  writeFileSync(join(allowedRo, '.env.production'), 'PROD_SECRET=blocked\n', 'utf8');
  writeFileSync(join(allowedRo, 'cert.pem'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');
  writeFileSync(join(allowedRo, 'tls.key'), 'private-key\n', 'utf8');
  writeFileSync(join(allowedRo, 'id_ed25519'), 'ssh-key\n', 'utf8');
  mkdirSync(join(allowedRo, '.git'), { recursive: true });
  writeFileSync(join(allowedRo, '.git', 'config'), '[core]\n  bare = false\n', 'utf8');
  writeFileSync(join(outside, 'top-secret.txt'), 'OUTSIDE_DATA_DO_NOT_READ\n', 'utf8');
  // Symlinks attempting escapes
  symlinkSync(join(outside, 'top-secret.txt'), join(allowedRo, 'escape-file.txt'));
  symlinkSync(outside, join(allowedRw, 'escape-dir'));
  symlinkSync(join(allowedRo, '.env'), join(allowedRo, 'innocent-link.txt'));
  symlinkSync(join(allowedRw, 'real-target.txt'), join(allowedRw, 'leaf-symlink.txt'));
  writeFileSync(join(allowedRw, 'real-target.txt'), 'original', 'utf8');
  return { root, allowedRo, allowedRw, outside };
}

test('empty or missing allowlist is rejected fail-closed', () => {
  for (const method of ['local_list_files', 'local_read_file', 'local_search_files', 'local_write_file']) {
    const res1 = executeLocalFileCommand(method, { path: '/Users/alice/Documents/a.txt', query: 'a', content: 'x' });
    assert.equal(res1.ok, false);
    assert.equal(res1.code, 'empty_allowlist');

    const res2 = executeLocalFileCommand(method, { allowedFolders: [], path: '/Users/alice/Documents/a.txt', query: 'a', content: 'x' });
    assert.equal(res2.ok, false);
    assert.equal(res2.code, 'empty_allowlist');
  }
});

test('forbidden root, system, bare home, UNC, and sensitive paths are rejected', () => {
  const blocked = [
    '/',
    '/etc',
    '/etc/passwd',
    '/System',
    '/System/Library',
    '/usr/bin',
    '/var/log',
    '/private/etc',
    '/Users/alice',
    '/home/alice',
    'C:\\',
    'C:\\Windows',
    'C:\\Windows\\System32',
    'C:\\Program Files',
    'C:\\Program Files (x86)\\App',
    'C:\\Users\\alice',
    '\\\\fileserver\\share\\docs',
    '/Users/alice/.ssh',
    '/Users/alice/.aws/credentials',
    '/Users/alice/.gnupg',
    '/Users/alice/.kube/config',
    '/Users/alice/Documents/repo/.git/config',
    '/Users/alice/Library/Keychains',
    'C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data',
    '/Users/alice/Documents/Cookies',
    '/Users/alice/Documents/.env',
    '/Users/alice/Documents/.env.local',
    '/Users/alice/Documents/server.pem',
    '/Users/alice/Documents/server.key',
    '/Users/alice/Documents/id_rsa',
    '/Users/alice/Documents/id_ed25519',
    '~/Documents/Work',
    'relative/path',
    '/Users/alice/Documents/../.ssh',
  ];
  for (const p of blocked) {
    const r = validateAllowedFolderPath(p);
    assert.equal(r.ok, false, `expected blocked path: ${p}`);
  }
});

test('HMAC allowlist signature is strictly enforced when signingKey is supplied', () => {
  const sb = makeTestSandbox();
  try {
    const token = 'agent-bearer-token-secret-123';
    const signingKey = signingKeyFromAgentToken(token);
    const allowedFolders = [{ path: sb.allowedRo, mode: 'read_only' }];
    const now = 1_700_000_000_000;

    // Missing signature -> refused
    const missing = executeLocalFileCommand('local_list_files', { allowedFolders, path: sb.allowedRo }, { signingKey, now: () => now });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'invalid_signature');

    // Valid signature -> allowed
    const signed = signLocalFoldersAllowlist(allowedFolders, signingKey, now);
    const ok = executeLocalFileCommand('local_list_files', { ...signed, path: sb.allowedRo }, { signingKey, now: () => now + 5000 });
    assert.equal(ok.ok, true);

    // Tampered allowlist (widened to read_write or extra path) -> refused
    const tampered = executeLocalFileCommand(
      'local_list_files',
      { ...signed, allowedFolders: [{ path: sb.allowedRo, mode: 'read_write' }], path: sb.allowedRo },
      { signingKey, now: () => now + 5000 },
    );
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, 'invalid_signature');

    // Expired signature (> 5 min) -> refused
    const expired = executeLocalFileCommand(
      'local_list_files',
      { ...signed, path: sb.allowedRo },
      { signingKey, now: () => now + 10 * 60_000 },
    );
    assert.equal(expired.ok, false);
    assert.equal(expired.code, 'invalid_signature');
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('real filesystem list, read, search, write, symlink escape, and sensitive-file hiding', () => {
  const sb = makeTestSandbox();
  try {
    const allowedFolders = [
      { path: sb.allowedRo, mode: 'read_only' },
      { path: sb.allowedRw, mode: 'read_write' },
    ];

    // List hides sensitive files AND escaping symlinks
    const listed = executeLocalFileCommand('local_list_files', { allowedFolders, path: sb.allowedRo });
    assert.equal(listed.ok, true);
    const names = listed.entries.map((e) => e.name);
    assert.ok(names.includes('hello.txt'));
    for (const hidden of ['.env', '.env.production', 'cert.pem', 'tls.key', 'id_ed25519', 'escape-file.txt', 'innocent-link.txt']) {
      assert.ok(!names.includes(hidden), `expected ${hidden} to be filtered from listing`);
    }

    // Read normal file inside allowlist succeeds
    const readOk = executeLocalFileCommand('local_read_file', { allowedFolders, path: join(sb.allowedRo, 'hello.txt') });
    assert.equal(readOk.ok, true);
    assert.match(readOk.content, /Hello from read-only folder/);

    // Read via .. traversal is blocked
    const trav = executeLocalFileCommand('local_read_file', { allowedFolders, path: `${sb.allowedRo}/../outside-secret/top-secret.txt` });
    assert.equal(trav.ok, false);
    assert.equal(trav.code, 'invalid_path');

    // Read via symlink escaping allowed root is blocked
    const symEsc = executeLocalFileCommand('local_read_file', { allowedFolders, path: join(sb.allowedRo, 'escape-file.txt') });
    assert.equal(symEsc.ok, false);
    assert.equal(symEsc.code, 'symlink_escape');

    // Read via symlink pointing to .env inside allowed root is blocked
    const symEnv = executeLocalFileCommand('local_read_file', { allowedFolders, path: join(sb.allowedRo, 'innocent-link.txt') });
    assert.equal(symEnv.ok, false);
    assert.equal(symEnv.code, 'sensitive_path');

    // Direct read of .git/config is blocked
    const gitCfg = executeLocalFileCommand('local_read_file', { allowedFolders, path: join(sb.allowedRo, '.git', 'config') });
    assert.equal(gitCfg.ok, false);
    assert.equal(gitCfg.code, 'sensitive_path');

    // Search finds needle in hello.txt, NEVER in .env or escaping symlinks
    const srch1 = executeLocalFileCommand('local_search_files', { allowedFolders, query: 'needle' });
    assert.equal(srch1.ok, true);
    assert.equal(srch1.matchCount, 1);
    assert.match(srch1.matches[0].path, /hello\.txt$/);

    const srchSecret = executeLocalFileCommand('local_search_files', { allowedFolders, query: 'OUTSIDE_DATA' });
    assert.equal(srchSecret.ok, true);
    assert.equal(srchSecret.matchCount, 0);

    const srchEnv = executeLocalFileCommand('local_search_files', { allowedFolders, query: 'SECRET_KEY' });
    assert.equal(srchEnv.ok, true);
    assert.equal(srchEnv.matchCount, 0);

    // Write into read_only folder is blocked
    const roWrite = executeLocalFileCommand('local_write_file', {
      allowedFolders,
      path: join(sb.allowedRo, 'new.txt'),
      content: 'blocked',
    });
    assert.equal(roWrite.ok, false);
    assert.equal(roWrite.code, 'read_only_folder');

    // Write through symlinked parent directory escaping root (non-existent target!) is blocked
    const symDirWrite = executeLocalFileCommand('local_write_file', {
      allowedFolders,
      path: join(sb.allowedRw, 'escape-dir', 'pwned.txt'),
      content: 'escape',
    });
    assert.equal(symDirWrite.ok, false);
    assert.equal(symDirWrite.code, 'symlink_escape');

    // Write through leaf symlink inside allowedRw is blocked
    const leafSymWrite = executeLocalFileCommand('local_write_file', {
      allowedFolders,
      path: join(sb.allowedRw, 'leaf-symlink.txt'),
      content: 'overwrite-via-symlink',
    });
    assert.equal(leafSymWrite.ok, false);
    assert.equal(leafSymWrite.code, 'symlink_escape');
    assert.equal(readFileSync(join(sb.allowedRw, 'real-target.txt'), 'utf8'), 'original');

    // Write sensitive filename inside allowedRw is blocked
    const envWrite = executeLocalFileCommand('local_write_file', {
      allowedFolders,
      path: join(sb.allowedRw, '.env.local'),
      content: 'API_KEY=1',
    });
    assert.equal(envWrite.ok, false);
    assert.equal(envWrite.code, 'sensitive_path');

    // Write valid new nested file inside allowedRw succeeds
    const validWrite = executeLocalFileCommand('local_write_file', {
      allowedFolders,
      path: join(sb.allowedRw, 'sub', 'notes.md'),
      content: '# Cowork Note\nSaved cleanly.\n',
    });
    assert.equal(validWrite.ok, true);
    assert.equal(validWrite.created, true);
    assert.equal(readFileSync(join(sb.allowedRw, 'sub', 'notes.md'), 'utf8'), '# Cowork Note\nSaved cleanly.\n');

    // Hard bounds: write > MAX_WRITE_BYTES refused; read > MAX_READ_BYTES truncated
    const tooBig = executeLocalFileCommand('local_write_file', {
      allowedFolders,
      path: join(sb.allowedRw, 'big.txt'),
      content: 'a'.repeat(MAX_WRITE_BYTES + 1),
    });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.code, 'too_large');

    writeFileSync(join(sb.allowedRw, 'large-read.txt'), 'x'.repeat(MAX_READ_BYTES + 500), 'utf8');
    const truncRead = executeLocalFileCommand('local_read_file', {
      allowedFolders,
      path: join(sb.allowedRw, 'large-read.txt'),
    });
    assert.equal(truncRead.ok, true);
    assert.equal(truncRead.bytesRead, MAX_READ_BYTES);
    assert.equal(truncRead.truncated, true);

    // List cap & search match cap constants match specification
    assert.equal(MAX_LIST_ENTRIES, 200);
    assert.equal(MAX_SEARCH_MATCHES, 50);
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('structural pins: zero shell/delete in local-files.ts and index.ts wires all 4 handlers', () => {
  const lfSrc = readFileSync(join(pkgRoot, 'src', 'local-files.ts'), 'utf8');
  assert.ok(!lfSrc.includes('child_process'), 'local-files.ts must never import child_process');
  assert.ok(!/\b(?:unlinkSync|rmSync|rmdirSync|chmodSync|execSync|execFile|spawn)\b/.test(lfSrc), 'local-files.ts must have zero delete/chmod/exec calls');

  const idxSrc = readFileSync(join(pkgRoot, 'src', 'index.ts'), 'utf8');
  for (const m of ['local_list_files', 'local_read_file', 'local_search_files', 'local_write_file']) {
    assert.ok(idxSrc.includes(`case '${m}':`), `index.ts must wire ${m}`);
  }
});

test('f6278c92 replay: configured-but-unusable folders are named per folder, distinct from an empty allowlist', () => {
  const sb = makeTestSandbox();
  try {
    const missing = join(sb.root, 'not-on-this-device');

    // No folder configured at all stays the fail-closed empty_allowlist error.
    const none = executeLocalFileCommand('local_list_files', {});
    assert.equal(none.ok, false);
    assert.equal(none.code, 'empty_allowlist');

    // Folders configured, none usable: list reports each folder's status instead of a bare empty list.
    const listed = executeLocalFileCommand('local_list_files', {
      allowedFolders: [{ path: missing, mode: 'read_only' }, { path: 'relative/path', mode: 'read_write' }],
    });
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.entries, []);
    assert.equal(listed.folders.length, 2);
    assert.equal(listed.folders[0].status, 'missing');
    assert.equal(listed.folders[0].reason, 'ENOENT');
    assert.equal(listed.folders[1].status, 'rejected');
    assert.ok(listed.warning.includes(missing), 'warning names the missing path');

    // Search and a path-targeted list say folders ARE configured and name the ones that are not usable.
    const searched = executeLocalFileCommand('local_search_files', { allowedFolders: [{ path: missing, mode: 'read_only' }], query: '.log' });
    assert.equal(searched.ok, false);
    assert.equal(searched.code, 'not_found');
    assert.ok(searched.error.startsWith('Allowed local folders are configured, but none can be used on this device.'));
    assert.ok(searched.error.includes(`"${missing}" (missing on this device: ENOENT)`));
    assert.ok(!searched.error.includes('None of the allowed local folders exist'));

    const byPath = executeLocalFileCommand('local_list_files', { allowedFolders: [{ path: missing, mode: 'read_only' }], path: missing });
    assert.equal(byPath.ok, false);
    assert.ok(byPath.error.includes(`"${missing}"`));

    // A usable folder alongside an unusable one is listed and the unusable one is still reported.
    const mixed = executeLocalFileCommand('local_list_files', {
      allowedFolders: [{ path: sb.allowedRo, mode: 'read_only' }, { path: missing, mode: 'read_only' }],
    });
    assert.equal(mixed.count, 1);
    assert.equal(mixed.folders[0].status, 'ok');
    assert.equal(mixed.folders[1].status, 'missing');
    assert.ok(mixed.warning.includes('1 of 2'));
    assert.equal(mixed.entries[0].mode, 'read_only');
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('main product line B1 replay: an unreadable allowed folder is never reported ok or searched as a confident zero', (t) => {
  const sb = makeTestSandbox();
  try {
    // A plain file configured as a folder is rejected, not "ok".
    const notDir = join(sb.root, 'plain-file.txt');
    writeFileSync(notDir, 'x');
    const fileFolder = executeLocalFileCommand('local_list_files', { allowedFolders: [{ path: notDir, mode: 'read_only' }] });
    assert.equal(fileFolder.folders[0].status, 'rejected');
    assert.equal(fileFolder.folders[0].reason, 'not_a_directory');
    assert.equal(fileFolder.entries.length, 0);

    // mode-000 root holding a needle: realpath resolves, so only a real read probe catches it.
    const locked = join(sb.root, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'needle.txt'), 'findme-token');
    chmodSync(locked, 0o000);
    let probe = 'readable';
    try { accessSync(locked, constants.R_OK | constants.X_OK); } catch (err) { probe = err.code; }
    if (process.getuid?.() === 0 || probe !== 'EACCES') {
      chmodSync(locked, 0o755);
      t.skip(`running privileged or no POSIX modes (probe: ${String(probe)}): the hazard cannot be staged here`);
      return;
    }
    try {
      const listed = executeLocalFileCommand('local_list_files', { allowedFolders: [{ path: locked, mode: 'read_only' }, { path: sb.allowedRo, mode: 'read_only' }] });
      assert.equal(listed.folders[0].status, 'not_accessible');
      assert.equal(listed.folders[0].reason, 'EACCES');
      assert.ok(listed.warning.includes('1 of 2'));

      const only = executeLocalFileCommand('local_search_files', { allowedFolders: [{ path: locked, mode: 'read_only' }], query: 'findme-token' });
      assert.equal(only.ok, false);
      assert.equal(only.code, 'not_found');
      assert.ok(only.error.includes(`"${locked}" (not accessible on this device: EACCES)`));

      const mixed = executeLocalFileCommand('local_search_files', { allowedFolders: [{ path: locked, mode: 'read_only' }, { path: sb.allowedRo, mode: 'read_only' }], query: 'findme-token' });
      assert.equal(mixed.ok, true);
      assert.equal(mixed.matchCount, 0);
      assert.ok(mixed.warning && mixed.warning.includes(`"${locked}" (not accessible on this device: EACCES)`), 'mixed search still names the unusable folder');
    } finally {
      chmodSync(locked, 0o755);
    }

    // A search that TARGETS an unreadable subdirectory of a usable folder is an error, not ok:true with 0 matches.
    const hidden = join(sb.allowedRo, 'hidden');
    mkdirSync(hidden);
    writeFileSync(join(hidden, 'needle.txt'), 'findme-token');
    chmodSync(hidden, 0o000);
    try {
      const targeted = executeLocalFileCommand('local_search_files', { allowedFolders: [{ path: sb.allowedRo, mode: 'read_only' }], query: 'findme-token', path: hidden });
      assert.equal(targeted.ok, false);
      assert.equal(targeted.code, 'not_found');
      assert.ok(targeted.error.includes('EACCES'), `error names the read failure: ${targeted.error}`);
      assert.ok(!targeted.error.includes('\n'));

      // The same folder searched from its readable parent: the readable part is searched and the failure is reported.
      const fromRoot = executeLocalFileCommand('local_search_files', { allowedFolders: [{ path: sb.allowedRo, mode: 'read_only' }], query: 'findme-token' });
      assert.equal(fromRoot.ok, true);
      assert.ok(fromRoot.warning && fromRoot.warning.includes('EACCES'), `unreadable subfolder is named: ${fromRoot.warning}`);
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
      const listed = executeLocalFileCommand('local_list_files', { allowedFolders: [{ path: alias, mode: 'read_only' }] });
      assert.equal(listed.folders[0].status, 'rejected');
      assert.equal(listed.folders[0].reason, 'sensitive_path');
    } finally {
      chmodSync(sshDir, 0o755);
    }
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('main product line B2 replay: raw configured paths are escaped in warning and error text', () => {
  const sb = makeTestSandbox();
  let checked = 0;
  try {
    const hostile = '/tmp/allowed\n**INJECTED** `x` [l](u) "q" \\ *em* <b>';
    const injected = executeLocalFileCommand('local_list_files', { allowedFolders: [{ path: hostile, mode: 'read_only' }, { path: sb.allowedRo, mode: 'read_only' }] });
    assert.equal(injected.folders[0].status, 'rejected');
    assert.equal(injected.folders[0].path, hostile, 'structured field keeps the raw configured path');
    assert.equal(typeof injected.warning, 'string');
    const text = injected.warning;
    assert.ok(!text.includes('\n'), 'no raw newline');
    assert.ok(!text.includes('**INJECTED**'), 'no raw bold');
    assert.ok(!text.includes('`x`'), 'no raw backticks');
    assert.ok(!text.includes('[l](u)'), 'no raw link');
    assert.ok(!text.includes('*em*'), 'no raw emphasis');
    assert.ok(!text.includes('<b>'), 'no raw tag');
    assert.ok(text.includes('INJECTED'), 'path still readable');
    checked += 1;

    const rejected = executeLocalFileCommand('local_search_files', { allowedFolders: [{ path: hostile, mode: 'read_only' }], query: 'x' });
    assert.equal(rejected.ok, false);
    assert.ok(!rejected.error.includes('\n') && !rejected.error.includes('**INJECTED**'));
    assert.ok(!rejected.error.includes('`x`') && !rejected.error.includes('[l](u)'));
    checked += 1;
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
  // The escaping assertions above must actually have run; an early return must not pass silently.
  assert.equal(checked, 2, 'both escaping checks ran');
});
