/**
 * ENG-20 — registry signatures (registry-signing.ts) and keys (registry-keys.ts).
 *
 * Pins:
 *  - the canonical encoding is length-prefixed and covers exactly the six
 *    fields; tampering with ANY one of them breaks verification, as does
 *    moving bytes between two fields;
 *  - a signature by a key that is not trusted is "untrusted_key" (never
 *    verified), the wrong key is "untrusted_key", a garbled signature is
 *    "malformed";
 *  - public keys parse from PEM, hex, raw base64 and SPKI base64; non-ed25519
 *    keys are refused;
 *  - the signing key comes from env or a mounted file, never anything else;
 *    no key ⇒ publishing disabled with a clear message; the instance's own key
 *    is trusted; trusted keys from env / file with labels; bad entries are
 *    reported without the key text; no trusted key ⇒ an empty trust set.
 *
 * Every key is generated at runtime — none is committed.
 */

import { generateKeyPairSync, createPublicKey } from 'crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  SIGNED_FIELDS, canonicalSkillBytes, compareSkillVersions, keyIdFor, parseEd25519PrivateKey, parseEd25519PublicKey,
  publicKeyBase64, rawPublicKey, signSkillFields, verifySkillFields, type SignedSkillFields,
} from './registry-signing';
import {
  SIGNING_KEY_ENV, SIGNING_KEY_FILE_ENV, TRUSTED_KEYS_ENV, TRUSTED_KEYS_FILE_ENV, __resetRegistryKeysForTests,
  parseTrustedKeyEntries, publishDisabledReason, registryKeys,
} from './registry-keys';

const pair = () => generateKeyPairSync('ed25519');
const pemPrivate = (k: ReturnType<typeof pair>) => k.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const pemPublic = (k: ReturnType<typeof pair>) => k.publicKey.export({ type: 'spki', format: 'pem' }) as string;

const FIELDS: SignedSkillFields = {
  name: 'release-notes',
  version: '1.2.0',
  description: 'Write release notes from merged pull requests.',
  body: '# Release notes\n\n1. List the merged pull requests.\n2. Group by area.',
  author: 'Ada Admin',
  createdAt: '2026-11-20T10:00:00.000Z',
};

describe('canonical encoding', () => {
  it('is the domain line then length-prefixed fields in a fixed order', () => {
    const text = canonicalSkillBytes(FIELDS).toString('utf8');
    expect(text.startsWith('digby-skill/v1\nname:13:release-notes\nversion:5:1.2.0\n')).toBe(true);
    expect(text).toContain(`body:${Buffer.byteLength(FIELDS.body)}:${FIELDS.body}\n`);
    expect(text.endsWith('createdAt:24:2026-11-20T10:00:00.000Z\n')).toBe(true);
    expect(SIGNED_FIELDS).toEqual(['name', 'version', 'description', 'body', 'author', 'createdAt']);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const text = canonicalSkillBytes({ ...FIELDS, author: 'Élise' }).toString('utf8');
    expect(text).toContain('author:6:Élise\n');
  });

  it('moving bytes between fields changes the encoding (no boundary ambiguity)', () => {
    const a = canonicalSkillBytes({ ...FIELDS, description: 'ab', body: 'c' });
    const b = canonicalSkillBytes({ ...FIELDS, description: 'a', body: 'bc' });
    expect(a.equals(b)).toBe(false);
  });
});

describe('sign / verify', () => {
  const signer = pair();
  const trusted = new Map([[keyIdFor(signer.publicKey), signer.publicKey]]);
  const { signature, keyId } = signSkillFields(FIELDS, signer.privateKey);

  it('a fresh signature verifies against the trusted key', () => {
    expect(keyId).toMatch(/^ed25519:[0-9a-f]{16}$/);
    expect(keyId).toBe(keyIdFor(signer.publicKey));
    expect(verifySkillFields(FIELDS, signature, keyId, trusted)).toBe('verified');
  });

  it.each(SIGNED_FIELDS)('tampering with %s is detected', (field) => {
    const tampered = { ...FIELDS, [field]: field === 'createdAt' ? '2026-11-20T10:00:00.001Z' : `${FIELDS[field]}x` };
    expect(verifySkillFields(tampered, signature, keyId, trusted)).toBe('tampered');
  });

  it('a signature by another (untrusted) key is untrusted_key — even when its bytes are valid', () => {
    const other = pair();
    const s = signSkillFields(FIELDS, other.privateKey);
    expect(verifySkillFields(FIELDS, s.signature, s.keyId, trusted)).toBe('untrusted_key');
  });

  it('the wrong key under the right key id is tampered; an unknown key id is untrusted_key', () => {
    const other = pair();
    const forged = signSkillFields(FIELDS, other.privateKey).signature;
    expect(verifySkillFields(FIELDS, forged, keyId, trusted)).toBe('tampered');
    expect(verifySkillFields(FIELDS, signature, 'ed25519:0000000000000000', trusted)).toBe('untrusted_key');
    expect(verifySkillFields(FIELDS, signature, keyId, new Map())).toBe('untrusted_key');
  });

  it('a garbled signature is malformed', () => {
    expect(verifySkillFields(FIELDS, 'not-base64', keyId, trusted)).toBe('malformed');
    expect(verifySkillFields(FIELDS, '', keyId, trusted)).toBe('malformed');
    expect(verifySkillFields(FIELDS, signature.slice(0, 40), keyId, trusted)).toBe('malformed');
  });
});

describe('key parsing', () => {
  const k = pair();
  it('parses PEM, 64 hex, raw base64 and SPKI base64 to the same key id', () => {
    const id = keyIdFor(k.publicKey);
    const raw = rawPublicKey(k.publicKey);
    const spki = (k.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64');
    for (const form of [pemPublic(k), pemPublic(k).replace(/\n/g, '\\n'), raw.toString('hex'), raw.toString('base64'), spki]) {
      const parsed = parseEd25519PublicKey(form);
      expect(parsed && keyIdFor(parsed)).toBe(id);
    }
    expect(publicKeyBase64(k.publicKey)).toBe(raw.toString('base64'));
  });

  it('refuses garbage and non-ed25519 keys', () => {
    expect(parseEd25519PublicKey('hello')).toBeNull();
    expect(parseEd25519PublicKey('')).toBeNull();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 });
    expect(parseEd25519PublicKey(rsa.publicKey.export({ type: 'spki', format: 'pem' }) as string)).toBeNull();
    expect(parseEd25519PrivateKey(rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)).toBeNull();
    expect(parseEd25519PrivateKey('not a key')).toBeNull();
    const priv = parseEd25519PrivateKey(pemPrivate(k).replace(/\n/g, '\\n'));
    expect(priv && keyIdFor(createPublicKey(priv))).toBe(keyIdFor(k.publicKey));
  });

  it('splits a trusted-keys text into labelled entries (PEM blocks and one-line forms)', () => {
    const a = pair();
    const b = pair();
    const text = `# Partner Digby\n${pemPublic(a)}\nops team=${rawPublicKey(b.publicKey).toString('base64')}, ${rawPublicKey(b.publicKey).toString('hex')}`;
    const entries = parseTrustedKeyEntries(text);
    expect(entries.map((e) => e.label)).toEqual(['Partner Digby', 'ops team', null]);
  });
});

describe('versions', () => {
  it('compares MAJOR.MINOR.PATCH numerically', () => {
    expect(compareSkillVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareSkillVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareSkillVersions('0.9.0', '1.0.0')).toBe(-1);
    expect(compareSkillVersions('bogus', '1.0.0')).toBe(-1);
  });
});

describe('registry keys (env / mounted secret — never the database)', () => {
  const ENV = { ...process.env };
  let dir: string;
  beforeEach(() => {
    __resetRegistryKeysForTests();
    process.env = { ...ENV };
    for (const k of [SIGNING_KEY_ENV, SIGNING_KEY_FILE_ENV, TRUSTED_KEYS_ENV, TRUSTED_KEYS_FILE_ENV]) delete process.env[k];
    dir = mkdtempSync(path.join(os.tmpdir(), 'eng20-keys-'));
  });
  afterEach(() => { process.env = ENV; rmSync(dir, { recursive: true, force: true }); __resetRegistryKeysForTests(); });

  it('no key at all: publishing disabled with a clear message, nothing trusted', () => {
    const keys = registryKeys();
    expect(keys.signingKey).toBeNull();
    expect(keys.trusted.size).toBe(0);
    expect(publishDisabledReason(keys)).toMatch(/no registry signing key is configured\. Set DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE/);
  });

  it('a signing key from env ("\\n"-escaped PEM) enables publishing and trusts its own public key', () => {
    const k = pair();
    process.env[SIGNING_KEY_ENV] = pemPrivate(k).replace(/\n/g, '\\n');
    const keys = registryKeys();
    expect(keys.signingKeyId).toBe(keyIdFor(k.publicKey));
    expect(keys.trusted.has(keyIdFor(k.publicKey))).toBe(true);
    expect(keys.trustedInfo[0]).toMatchObject({ source: 'signing', label: 'This Digby (its signing key)' });
    expect(publishDisabledReason(keys)).toBeNull();
  });

  it('a signing key from a mounted file', () => {
    const k = pair();
    const file = path.join(dir, 'signing.pem');
    writeFileSync(file, pemPrivate(k));
    process.env[SIGNING_KEY_FILE_ENV] = file;
    expect(registryKeys().signingKeyId).toBe(keyIdFor(k.publicKey));
  });

  it('an unreadable or malformed signing key keeps publishing disabled and says why (without the key)', () => {
    process.env[SIGNING_KEY_FILE_ENV] = path.join(dir, 'missing.pem');
    expect(publishDisabledReason(registryKeys())).toMatch(/could not be read \(ENOENT\)/);
    __resetRegistryKeysForTests();
    delete process.env[SIGNING_KEY_FILE_ENV];
    process.env[SIGNING_KEY_ENV] = 'not-a-key-value';
    const reason = publishDisabledReason(registryKeys())!;
    expect(reason).toMatch(/is not an ed25519 private key/);
    expect(reason).not.toContain('not-a-key-value');
  });

  it('trusted keys from env and file, labelled; bad entries reported, duplicates collapsed', () => {
    const a = pair();
    const b = pair();
    process.env[TRUSTED_KEYS_ENV] = `Partner=${rawPublicKey(a.publicKey).toString('base64')}, bogus-entry-value`;
    const file = path.join(dir, 'trusted.pem');
    writeFileSync(file, `# Vendor\n${pemPublic(b)}\n${rawPublicKey(a.publicKey).toString('hex')}\n`);
    process.env[TRUSTED_KEYS_FILE_ENV] = file;
    const keys = registryKeys();
    expect(keys.signingKey).toBeNull();
    expect(keys.trustedInfo.map((t) => [t.label, t.source])).toEqual([['Partner', 'env'], ['Vendor', 'file']]);
    expect(keys.trusted.has(keyIdFor(a.publicKey)) && keys.trusted.has(keyIdFor(b.publicKey))).toBe(true);
    expect(keys.problems).toEqual(['DIGBY_SKILL_REGISTRY_TRUSTED_KEYS: entry 2 is not an ed25519 public key']);
    expect(keys.problems.join(' ')).not.toContain('bogus-entry-value');
  });
});
