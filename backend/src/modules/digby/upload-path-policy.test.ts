import {
  normalizeUploadRelPath,
  classifyUploadPath,
  sanitizeArchiveRootName,
} from './upload-path-policy';

describe('upload-path-policy (Phase 1 consolidation)', () => {
  describe('normalizeUploadRelPath', () => {
    it('accepts clean nested relative paths and computes lowercase collisionKey', () => {
      const r = normalizeUploadRelPath('MyApp/src/Components/Button.tsx');
      expect(r).toEqual({
        ok: true,
        relPath: 'MyApp/src/Components/Button.tsx',
        segments: ['MyApp', 'src', 'Components', 'Button.tsx'],
        collisionKey: 'myapp/src/components/button.tsx',
      });
    });

    it('normalizes Unicode to NFC so NFD/NFC duplicates collide deterministically', () => {
      const nfd = normalizeUploadRelPath('cafe\u0301/readme.md');
      const nfc = normalizeUploadRelPath('caf\u00e9/readme.md');
      expect(nfd.ok && nfc.ok).toBe(true);
      if (nfd.ok && nfc.ok) {
        expect(nfd.relPath).toBe(nfc.relPath);
        expect(nfd.collisionKey).toBe(nfc.collisionKey);
      }
    });

    it.each([
      ['', 'empty'],
      ['/etc/passwd', 'absolute'],
      ['\\windows\\system32', 'backslash'],
      ['a\\b.txt', 'backslash'],
      ['C:/Users/me/file.txt', 'drive letter'],
      ['a/foo:bar.txt', 'alternate data stream'],
      ['../secret.txt', 'traversal'],
      ['a/../../secret.txt', 'nested traversal'],
      ['./index.ts', 'dot segment'],
      ['a//b.txt', 'empty segment'],
      ['a/\0b.txt', 'NUL byte'],
      ['a/\x9b31mred.txt', 'C1 CSI control'],
      ['a/line\u2028break.txt', 'Unicode line separator'],
      ['a/\u202etxt.exe', 'bidi override'],
      ['a/file.txt ', 'trailing space'],
      ['a/file.', 'trailing dot'],
      ['a/CON.txt', 'Windows reserved device'],
      ['a/nul', 'Windows reserved device'],
      ['a/COM1', 'Windows reserved device'],
      ['a/LPT9.log', 'Windows reserved device'],
    ])('rejects unsafe path %j (%s)', (bad) => {
      expect(normalizeUploadRelPath(bad).ok).toBe(false);
    });

    it('rejects paths exceeding depth 32', () => {
      const deep = Array.from({ length: 33 }, (_, i) => `d${i}`).join('/') + '/a.txt';
      expect(normalizeUploadRelPath(deep).ok).toBe(false);
    });
  });

  describe('classifyUploadPath', () => {
    it('hard-denies .git and .digby at ANY depth, including HFS-ignorable & Windows 8.3 aliases', () => {
      for (const segments of [
        ['.git', 'config'],
        ['my-app', '.git', 'hooks', 'pre-commit'],
        ['my-app', '.GIT', 'HEAD'],
        ['my-app', '.g\u200cit', 'config'],
        ['my-app', 'GIT~1', 'config'],
        ['.digby', 'secrets', 'token'],
        ['my-app', '.digby', 'session', 'plan.md'],
      ]) {
        const v = classifyUploadPath(segments, false);
        expect(v.action).toBe('skip');
        if (v.action === 'skip') expect(v.category).toBe('security');
      }
    });

    it('excludes secret files and credential directories at any depth', () => {
      for (const segments of [
        ['my-app', '.env'],
        ['my-app', '.env.local'],
        ['my-app', '.env.production'],
        ['my-app', '.env.example'],
        ['my-app', 'sub', 'server.pem'],
        ['my-app', 'certs', 'private.key'],
        ['my-app', '.ssh', 'id_ed25519'],
        ['my-app', '.aws', 'credentials'],
        ['my-app', '.docker', 'config.json'],
        ['my-app', 'infra', 'terraform.tfstate'],
        ['my-app', 'infra', 'terraform.tfstate.backup'],
        ['my-app', 'infra', 'prod.tfvars'],
        ['my-app', '.terraform', 'state.json'],
        ['my-app', '.cargo', 'credentials.toml'],
        ['my-app', '.pgpass'],
        ['my-app', '.npmrc'],
        ['my-app', '.gitconfig'],
        ['my-app', 'credentials'],
        ['my-app', 'token.json'],
        ['my-app', 'auth.json'],
        ['my-app', 'id_ed448'],
        ['my-app', 'id_ed448.pub'],
      ]) {
        const v = classifyUploadPath(segments, false);
        expect(v.action).toBe('skip');
        if (v.action === 'skip') expect(v.category).toBe('secret');
      }
    });

    it('excludes build/vendor folders and OS metadata while allowing normal source & config files', () => {
      expect(classifyUploadPath(['my-app', 'node_modules', 'pkg', 'index.js']).action).toBe('skip');
      expect(classifyUploadPath(['my-app', '.next', 'cache', 'x']).action).toBe('skip');
      expect(classifyUploadPath(['my-app', '.DS_Store']).action).toBe('skip');
      expect(classifyUploadPath(['my-app', '._readme.md']).action).toBe('skip');

      // Normal files MUST be allowed!
      expect(classifyUploadPath(['my-app', '.gitignore'])).toEqual({ action: 'allow' });
      expect(classifyUploadPath(['my-app', '.github', 'workflows', 'ci.yml'])).toEqual({ action: 'allow' });
      expect(classifyUploadPath(['my-app', '.docker', 'Dockerfile'])).toEqual({ action: 'allow' });
      expect(classifyUploadPath(['my-app', 'src', 'index.ts'])).toEqual({ action: 'allow' });
    });
  });

  describe('sanitizeArchiveRootName', () => {
    it('strips .zip extension, traversal chars, and reserved names', () => {
      expect(sanitizeArchiveRootName('my-app.zip')).toBe('my-app');
      expect(sanitizeArchiveRootName('../evil/folder.zip')).toBe('evil-folder');
      expect(sanitizeArchiveRootName('CON.zip')).toBe('folder');
      expect(sanitizeArchiveRootName('')).toBe('folder');
    });
  });
});
