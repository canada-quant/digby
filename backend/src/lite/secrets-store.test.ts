/**
 * Digby Lite secrets on disk: generated once into the volume (0600 file, 0700
 * directory), reused after, never rewritten when nothing changed. Real files in
 * a temp dir; keys are generated at test time.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseSecretsFile } from './lite-env';
import { loadOrCreateLiteSecrets } from './secrets-store';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-lite-secrets-'));
  file = path.join(dir, 'secrets', 'lite.env');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const mode = (p: string) => fs.statSync(p).mode & 0o777;

it('first boot writes all four secrets, 0600 in a 0700 directory', () => {
  const r = loadOrCreateLiteSecrets(file, { env: {} });
  expect(r.generated).toHaveLength(4);
  expect(mode(file)).toBe(0o600);
  expect(mode(path.dirname(file))).toBe(0o700);
  const onDisk = parseSecretsFile(fs.readFileSync(file, 'utf8'));
  expect(onDisk).toEqual(r.stored);
  expect(onDisk.JWT_SECRET).toMatch(/^[0-9a-f]{64}$/);
});

it('later boots reuse the file byte for byte and do not rewrite it', () => {
  const first = loadOrCreateLiteSecrets(file, { env: {} });
  const before = fs.readFileSync(file, 'utf8');
  const mtime = fs.statSync(file).mtimeMs;
  const second = loadOrCreateLiteSecrets(file, { env: {} });
  expect(second.effective).toEqual(first.effective);
  expect(second.changed).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect(fs.statSync(file).mtimeMs).toBe(mtime);
});

it('re-tightens permissions someone loosened', () => {
  loadOrCreateLiteSecrets(file, { env: {} });
  fs.chmodSync(file, 0o644);
  fs.chmodSync(path.dirname(file), 0o755);
  loadOrCreateLiteSecrets(file, { env: {} });
  expect(mode(file)).toBe(0o600);
  expect(mode(path.dirname(file))).toBe(0o700);
});

it('a missing line is generated and appended; existing values stay', () => {
  const first = loadOrCreateLiteSecrets(file, { env: {} });
  const kept = fs.readFileSync(file, 'utf8').split('\n').filter((l) => !l.startsWith('GOOGLE_TOKEN_ENCRYPTION_KEY=')).join('\n');
  fs.writeFileSync(file, kept, { mode: 0o600 });
  const second = loadOrCreateLiteSecrets(file, { env: {} });
  expect(second.generated).toEqual(['GOOGLE_TOKEN_ENCRYPTION_KEY']);
  expect(second.effective.JWT_SECRET).toBe(first.effective.JWT_SECRET);
  expect(second.effective.GOOGLE_TOKEN_ENCRYPTION_KEY).not.toBe(first.effective.GOOGLE_TOKEN_ENCRYPTION_KEY);
});

it('a corrupted file refuses to boot rather than orphaning every sealed token', () => {
  loadOrCreateLiteSecrets(file, { env: {} });
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/GOOGLE_TOKEN_ENCRYPTION_KEY=.*/, 'GOOGLE_TOKEN_ENCRYPTION_KEY=oops'));
  expect(() => loadOrCreateLiteSecrets(file, { env: {} })).toThrow('malformed');
});

it('leaves no temp file behind', () => {
  loadOrCreateLiteSecrets(file, { env: {} });
  expect(fs.readdirSync(path.dirname(file))).toEqual(['lite.env']);
});
