/**
 * G19 Cowork Mode — Scoped Local-Folder Access security guard & tool gate tests.
 *
 * Verifies:
 *  - empty allowlist fail-closed rejection across all operations;
 *  - `..` traversal, relative paths, UNC shares, NUL/control bytes, Windows ADS;
 *  - forbidden root/system/bare-home paths (`/`, `/etc`, `/System`, `/usr`,
 *    `/var`, `/private`, `C:\`, `C:\Windows`, `C:\Program Files`, `/Users/alice`);
 *  - sensitive paths (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.git/config`,
 *    `Library/Keychains`, `AppData/Local/Google/Chrome`, `Cookies`, `.env`,
 *    `.env.local`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`);
 *  - real-filesystem `fs.realpathSync` symlink escape defense (file symlink out
 *    of root, symlinked parent dir on non-existent write target, leaf symlink
 *    write refusal, symlink to `.env`);
 *  - read_only vs read_write access mode enforcement & nested-folder precedence;
 *  - HMAC-SHA256 allowlist envelope signing / tampering / expiry;
 *  - hard bounds (`MAX_READ_BYTES`, `MAX_WRITE_BYTES`, `MAX_LIST_ENTRIES`,
 *    `MAX_SEARCH_MATCHES`, `MAX_ALLOWED_FOLDERS`);
 *  - `local_write_file` unattended/machine refusal in both `stageLocalWriteFile`
 *    and `executeLocalFileTool`!
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ALLOWLIST_SIGNATURE_MAX_AGE_MS,
  MAX_ALLOWED_FOLDERS,
  MAX_LIST_ENTRIES,
  MAX_READ_BYTES,
  MAX_SEARCH_MATCHES,
  MAX_WRITE_BYTES,
  resolveSafeLocalPath,
  signLocalFoldersAllowlist,
  validateAllowedFolderPath,
  validateLocalPathLexical,
  verifyLocalFoldersAllowlist,
  type WireAllowedFolder,
} from './local-files-guard';
import {
  executeLocalFileTool,
  stageLocalWriteFile,
  UNATTENDED_LOCAL_WRITE_REFUSAL,
} from '../platform/local-files-tools';

function makeDiskSandbox() {
  const realTmp = fs.realpathSync(os.tmpdir());
  // On macOS os.tmpdir() resolves under /private/var (blocked by the guard).
  const base = /^\/(?:private|var)(?:\/|$)/i.test(realTmp)
    ? path.join(os.homedir(), '.cache')
    : realTmp;
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'digby-cowork-guard-test-'));
  const allowedRo = path.join(root, 'work-ro');
  const allowedRw = path.join(root, 'work-rw');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(allowedRo, { recursive: true });
  fs.mkdirSync(allowedRw, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  fs.writeFileSync(path.join(allowedRo, 'readme.md'), 'hello cowork', 'utf8');
  fs.writeFileSync(path.join(allowedRo, '.env'), 'SECRET=1', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret', 'utf8');
  fs.writeFileSync(path.join(allowedRw, 'real.txt'), 'real-data', 'utf8');

  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(allowedRo, 'escape-file.txt'));
  fs.symlinkSync(outside, path.join(allowedRw, 'escape-dir'));
  fs.symlinkSync(path.join(allowedRo, '.env'), path.join(allowedRo, 'link-to-env.txt'));
  fs.symlinkSync(path.join(allowedRw, 'real.txt'), path.join(allowedRw, 'leaf-symlink.txt'));

  return { root, allowedRo, allowedRw, outside };
}

describe('local-files-guard — bounds & default empty allowlist', () => {
  it('pins the hard safety bounds', () => {
    expect(MAX_READ_BYTES).toBe(256 * 1024);
    expect(MAX_WRITE_BYTES).toBe(512 * 1024);
    expect(MAX_LIST_ENTRIES).toBe(200);
    expect(MAX_SEARCH_MATCHES).toBe(50);
    expect(MAX_ALLOWED_FOLDERS).toBe(10);
  });

  it('rejects every operation when allowlist is empty (default fail-closed)', () => {
    for (const op of ['list', 'read', 'search', 'write'] as const) {
      const r = validateLocalPathLexical('/Users/alice/Documents/notes.txt', [], op);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('empty_allowlist');
    }
  });
});

describe('local-files-guard — forbidden roots, traversal & sensitive paths', () => {
  it('blocks filesystem roots, system directories, bare home folders, UNC, and relative paths', () => {
    const forbidden = [
      '/',
      '/etc',
      '/etc/passwd',
      '/System',
      '/System/Library/CoreServices',
      '/usr',
      '/usr/local/bin',
      '/var',
      '/var/log/system.log',
      '/private',
      '/private/etc/hosts',
      '/Users',
      '/Users/alice',
      '/home',
      '/home/alice',
      'C:\\',
      'D:/',
      'C:',
      'C:\\Windows',
      'C:\\Windows\\System32',
      'C:\\Program Files',
      'C:\\Program Files (x86)\\Tool',
      'C:\\ProgramData',
      'C:\\Users',
      'C:\\Users\\alice',
      '\\\\nas\\share\\docs',
      '//nas/share/docs',
      '~/Documents/Work',
      'relative/folder',
      '/Users/alice/Documents/Work\0evil',
      '/Users/alice/Documents/Work/../.ssh',
      'C:\\Users\\alice\\Documents\\a.txt:ads',
    ];
    for (const p of forbidden) {
      const res = validateAllowedFolderPath(p);
      expect({ p, ok: res.ok }).toEqual({ p, ok: false });
    }
  });

  it('blocks sensitive subdirectories and secret filenames anywhere in the path', () => {
    const allow: WireAllowedFolder[] = [
      { path: '/Users/alice/Documents', mode: 'read_write' },
      { path: 'C:\\Users\\alice\\Documents', mode: 'read_write' },
    ];
    const sensitive = [
      '/Users/alice/Documents/.ssh/config',
      '/Users/alice/Documents/.aws/credentials',
      '/Users/alice/Documents/.gnupg/secring.gpg',
      '/Users/alice/Documents/.kube/config',
      '/Users/alice/Documents/project/.git/config',
      '/Users/alice/Documents/Library/Keychains/login.keychain-db',
      'C:\\Users\\alice\\Documents\\AppData\\Local\\Google\\Chrome\\User Data',
      '/Users/alice/Documents/Cookies',
      '/Users/alice/Documents/.env',
      '/Users/alice/Documents/.env.production',
      '/Users/alice/Documents/tls/server.pem',
      '/Users/alice/Documents/tls/server.key',
      '/Users/alice/Documents/keys/id_rsa',
      '/Users/alice/Documents/keys/id_ed25519',
    ];
    for (const p of sensitive) {
      const res = validateLocalPathLexical(p, allow, 'read');
      expect({ p, ok: res.ok, code: res.ok ? 'ok' : res.code }).toEqual({ p, ok: false, code: 'sensitive_path' });
    }
  });

  it('uses separator-bounded prefix checks (sibling prefix never matches) and enforces read_only vs read_write', () => {
    const allow: WireAllowedFolder[] = [
      { path: '/Users/alice/Documents/Work', mode: 'read_only' },
      { path: '/Users/alice/Documents/Work/Drafts', mode: 'read_write' },
    ];

    // Sibling prefix must NOT match
    const sibling = validateLocalPathLexical('/Users/alice/Documents/Work-Secret/a.txt', allow, 'read');
    expect(sibling.ok).toBe(false);
    if (!sibling.ok) expect(sibling.code).toBe('outside_allowlist');

    // Read inside read_only succeeds; write refused
    expect(validateLocalPathLexical('/Users/alice/Documents/Work/spec.md', allow, 'read').ok).toBe(true);
    const roWrite = validateLocalPathLexical('/Users/alice/Documents/Work/spec.md', allow, 'write');
    expect(roWrite.ok).toBe(false);
    if (!roWrite.ok) expect(roWrite.code).toBe('read_only_folder');

    // More-specific nested read_write subfolder allows write
    const rwWrite = validateLocalPathLexical('/Users/alice/Documents/Work/Drafts/out.md', allow, 'write');
    expect(rwWrite.ok).toBe(true);
  });
});

describe('local-files-guard — real disk realpathSync & symlink escape defense', () => {
  it('blocks file symlink escapes, symlinked parent dirs for new writes, leaf symlink writes, and symlinks to .env', () => {
    const sb = makeDiskSandbox();
    try {
      const allow: WireAllowedFolder[] = [
        { path: sb.allowedRo, mode: 'read_only' },
        { path: sb.allowedRw, mode: 'read_write' },
      ];

      // Valid read inside allowedRo
      const okRead = resolveSafeLocalPath(path.join(sb.allowedRo, 'readme.md'), allow, 'read');
      expect(okRead.ok).toBe(true);

      // Symlink to outside file -> symlink_escape
      const fileEsc = resolveSafeLocalPath(path.join(sb.allowedRo, 'escape-file.txt'), allow, 'read');
      expect(fileEsc.ok).toBe(false);
      if (!fileEsc.ok) expect(fileEsc.code).toBe('symlink_escape');

      // Symlink to .env inside allowedRo -> sensitive_path
      const envLink = resolveSafeLocalPath(path.join(sb.allowedRo, 'link-to-env.txt'), allow, 'read');
      expect(envLink.ok).toBe(false);
      if (!envLink.ok) expect(envLink.code).toBe('sensitive_path');

      // Write to non-existent file inside symlinked parent dir escaping root -> symlink_escape
      const dirEscWrite = resolveSafeLocalPath(path.join(sb.allowedRw, 'escape-dir', 'new-evil.txt'), allow, 'write');
      expect(dirEscWrite.ok).toBe(false);
      if (!dirEscWrite.ok) expect(dirEscWrite.code).toBe('symlink_escape');

      // Write directly through leaf symlink inside allowedRw -> symlink_escape
      const leafSymWrite = resolveSafeLocalPath(path.join(sb.allowedRw, 'leaf-symlink.txt'), allow, 'write');
      expect(leafSymWrite.ok).toBe(false);
      if (!leafSymWrite.ok) expect(leafSymWrite.code).toBe('symlink_escape');

      // Write to brand new nested file inside allowedRw -> allowed!
      const okNewWrite = resolveSafeLocalPath(path.join(sb.allowedRw, 'nested', 'draft.md'), allow, 'write');
      expect(okNewWrite.ok).toBe(true);
      if (okNewWrite.ok) expect(okNewWrite.exists).toBe(false);
    } finally {
      fs.rmSync(sb.root, { recursive: true, force: true });
    }
  });
});

describe('local-files-guard — HMAC allowlist signing', () => {
  it('accepts valid fresh signatures and rejects tampered or expired envelopes', () => {
    const key = 'a'.repeat(64);
    const folders: WireAllowedFolder[] = [{ path: '/Users/alice/Documents/Work', mode: 'read_only' }];
    const t0 = 1_700_000_000_000;
    const signed = signLocalFoldersAllowlist(folders, key, t0);

    expect(verifyLocalFoldersAllowlist(signed.allowedFolders, key, signed.allowlistIssuedAt, signed.allowlistSig, t0 + 1000).ok).toBe(true);

    // Tampered mode fails verification
    const tampered = verifyLocalFoldersAllowlist(
      [{ path: '/Users/alice/Documents/Work', mode: 'read_write' }],
      key,
      signed.allowlistIssuedAt,
      signed.allowlistSig,
      t0 + 1000,
    );
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe('invalid_signature');

    // Expired fails verification
    const expired = verifyLocalFoldersAllowlist(
      signed.allowedFolders,
      key,
      signed.allowlistIssuedAt,
      signed.allowlistSig,
      t0 + ALLOWLIST_SIGNATURE_MAX_AGE_MS + 1000,
    );
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe('invalid_signature');
  });
});

describe('local_write_file — fail-closed on unattended / machine runs', () => {
  it('stageLocalWriteFile and executeLocalFileTool both refuse when userTurnAt is absent or machineTriggered is true', async () => {
    const noTurn = await stageLocalWriteFile({ userId: 'u1', userTurnAt: undefined }, { path: '/Users/alice/Documents/a.txt', content: 'hi' });
    expect(noTurn).toEqual({ ok: false, error: UNATTENDED_LOCAL_WRITE_REFUSAL });

    const machineFlag = await stageLocalWriteFile(
      { userId: 'u1', userTurnAt: new Date(), machineTriggered: true },
      { path: '/Users/alice/Documents/a.txt', content: 'hi' },
    );
    expect(machineFlag).toEqual({ ok: false, error: UNATTENDED_LOCAL_WRITE_REFUSAL });

    const execNoTurn = JSON.parse(
      await executeLocalFileTool({ userId: 'u1', userTurnAt: undefined }, 'local_write_file', { path: '/Users/alice/Documents/a.txt', content: 'hi' }),
    );
    expect(execNoTurn).toMatchObject({ ok: false, reason: 'unattended_refused' });

    const execMachine = JSON.parse(
      await executeLocalFileTool({ userId: 'u1', userTurnAt: new Date(), machineTriggered: true }, 'local_write_file', { path: '/Users/alice/Documents/a.txt', content: 'hi' }),
    );
    expect(execMachine).toMatchObject({ ok: false, reason: 'unattended_refused' });
  });
});
