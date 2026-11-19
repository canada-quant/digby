/**
 * The LDAP client and the directory-authentication flow against a FAKE LDAP
 * server that runs in this test process — over real TLS (LDAPS and StartTLS)
 * with a self-signed certificate GENERATED AT TEST TIME by `openssl` into a
 * temporary directory. No key or certificate is committed.
 *
 * The fake server speaks just enough LDAPv3 (decoded with the production BER
 * reader) to exercise the client honestly: binds are checked against fixture
 * passwords, searches honour base, scope, the equality filter and sizeLimit,
 * and — deliberately — an EMPTY-password bind SUCCEEDS, the way many real
 * servers answer an "unauthenticated bind". The client must never let that
 * count as a login.
 *
 * Skips loudly when `openssl` is not on PATH.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import {
  BerElement,
  decodeInteger,
  decodeString,
  encodeEnumerated,
  encodeInteger,
  encodeOctetString,
  encodeSequence,
  encodeSet,
  readChildren,
  readElement,
} from './ber';
import { OP, RESULT, STARTTLS_OID } from './ldap-protocol';
import { LdapConfig, LdapConfigError, loadLdapConfig } from './ldap-config';
import { DirectoryAuthError, authenticateDirectoryUser } from './ldap-auth';
import { LdapConnection, LdapError } from './ldap-client';

// ── Test-time certificate ───────────────────────────────────────────────────

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}
const OPENSSL = hasOpenssl();
const maybe = OPENSSL ? it : it.skip;
if (!OPENSSL) {
  console.warn('ldap-client.test: `openssl` is not on PATH — the fake-TLS-server legs are SKIPPED');
}

let tmp = '';
let KEY = '';
let CERT = '';
let CERT_FILE = '';

// ── Directory fixture (obviously fake values) ───────────────────────────────

const BASE = 'dc=example,dc=com';
const SVC_DN = `cn=digby-svc,ou=services,${BASE}`;
const SVC_PW = 'fixture-service-pw';
const ADMINS = `cn=digby-admins,ou=groups,${BASE}`;
const USERS = `cn=digby-users,ou=groups,${BASE}`;

interface FakeEntry {
  dn: string;
  password?: string;
  attrs: Record<string, Array<string | Buffer>>;
}

const ENTRIES: FakeEntry[] = [
  { dn: SVC_DN, password: SVC_PW, attrs: { cn: ['digby-svc'] } },
  {
    dn: `uid=alice,ou=people,${BASE}`,
    password: 'fixture-alice-pw',
    attrs: {
      uid: ['alice'],
      mail: ['Alice@Example.com'],
      displayName: ['Alice Liddell'],
      givenName: ['Alice'],
      sn: ['Liddell'],
      // memberOf as AD emits it: upper-case types, spaces after commas.
      memberOf: ['CN=digby-admins, OU=groups, DC=example, DC=com', `CN=digby-users,OU=groups,DC=example,DC=com`],
      entryUUID: ['5b2f0a8e-1c3d-4e5f-8a9b-0c1d2e3f4a5b'],
    },
  },
  {
    // No memberOf (OpenLDAP without the memberof overlay): membership comes from
    // the group entry's `member` attribute.
    dn: `uid=bob,ou=people,${BASE}`,
    password: 'fixture-bob-pw',
    attrs: { uid: ['bob'], mail: ['bob@example.com'], cn: ['Bob Builder'] },
  },
  {
    dn: `uid=carol,ou=people,${BASE}`,
    password: 'fixture-carol-pw',
    attrs: { uid: ['carol'], mail: ['carol@example.com'], objectGUID: [Buffer.from('00112233445566778899aabbccddeeff', 'hex')] },
  },
  { dn: `uid=twin,ou=people,${BASE}`, password: 'x1', attrs: { uid: ['twin'] } },
  { dn: `uid=twin,ou=contractors,${BASE}`, password: 'x2', attrs: { uid: ['twin'] } },
  { dn: ADMINS, attrs: { cn: ['digby-admins'], member: [`uid=alice,ou=people,${BASE}`] } },
  { dn: USERS, attrs: { cn: ['digby-users'], member: [`uid=alice,ou=people,${BASE}`, `uid=bob,ou=people,${BASE}`] } },
];

// ── The fake server ─────────────────────────────────────────────────────────

interface FakeOptions {
  mode: 'ldaps' | 'starttls' | 'plain';
  stall?: boolean;
  refuseStartTls?: boolean;
  injectAfterStartTls?: boolean;
  hugeEntry?: boolean;
}

const lc = (s: string) => s.toLowerCase().replace(/\s*,\s*/g, ',');

function result(tag: number, code: number, diag = ''): Buffer {
  return encodeSequence([encodeEnumerated(code), encodeOctetString(''), encodeOctetString(diag)], tag);
}
function message(id: number, op: Buffer): Buffer {
  return encodeSequence([encodeInteger(id), op]);
}
function entryOp(e: FakeEntry, attributes: string[]): Buffer {
  const wanted = attributes.map((a) => a.toLowerCase());
  const attrs = Object.entries(e.attrs)
    .filter(([t]) => wanted.length === 0 || wanted.includes(t.toLowerCase()))
    .map(([t, vals]) => encodeSequence([encodeOctetString(t), encodeSet(vals.map((v) => encodeOctetString(v)))]));
  return encodeSequence([encodeOctetString(e.dn), encodeSequence(attrs)], OP.SEARCH_RESULT_ENTRY);
}

class FakeLdapServer {
  port = 0;
  connections = 0;
  binds: Array<{ dn: string; password: string }> = [];
  searches: Array<{ base: string; scope: number; attribute: string; value: string; sizeLimit: number }> = [];
  private server!: net.Server;
  private sockets = new Set<net.Socket>();

  constructor(private readonly opts: FakeOptions) {}

  async start(): Promise<void> {
    const onConn = (raw: net.Socket) => {
      this.connections++;
      this.sockets.add(raw);
      raw.on('close', () => this.sockets.delete(raw));
      raw.on('error', () => undefined);
      this.serve(raw);
    };
    this.server = this.opts.mode === 'ldaps'
      ? tls.createServer({ key: KEY, cert: CERT }, onConn)
      : net.createServer(onConn);
    this.server.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private serve(socket: net.Socket): void {
    let buf = Buffer.alloc(0);
    let bound: string | null = null;
    let current = socket;
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const el = readElement(buf, 0);
        if (!el) return;
        buf = buf.subarray(el.byteLength);
        if (this.opts.stall) continue;
        const [idEl, op] = readChildren(el.value);
        const id = decodeInteger(idEl);
        const kids = op.constructed ? readChildren(op.value) : [];
        switch (op.tag) {
          case OP.BIND_REQUEST: {
            const dn = decodeString(kids[1]);
            const password = kids[2].value.toString('utf8');
            this.binds.push({ dn, password });
            const e = ENTRIES.find((x) => lc(x.dn) === lc(dn));
            if (password === '') {
              // THE TRAP: an unauthenticated bind "succeeds" (RFC 4513 §5.1.2).
              bound = null;
              current.write(message(id, result(OP.BIND_RESPONSE, RESULT.SUCCESS)));
            } else if (e?.password && e.password === password) {
              bound = e.dn;
              current.write(message(id, result(OP.BIND_RESPONSE, RESULT.SUCCESS)));
            } else {
              current.write(message(id, result(OP.BIND_RESPONSE, RESULT.INVALID_CREDENTIALS, 'invalid credentials')));
            }
            break;
          }
          case OP.SEARCH_REQUEST:
            this.search(current, id, kids, bound);
            break;
          case OP.EXTENDED_REQUEST: {
            const oid = decodeString(kids[0]);
            if (oid !== STARTTLS_OID || this.opts.refuseStartTls) {
              current.write(message(id, result(OP.EXTENDED_RESPONSE, RESULT.UNAVAILABLE, 'no TLS here')));
              break;
            }
            current.write(message(id, result(OP.EXTENDED_RESPONSE, RESULT.SUCCESS)));
            if (this.opts.injectAfterStartTls) {
              // Clear-text bytes before the handshake: a forged BindResponse.
              current.write(message(2, result(OP.BIND_RESPONSE, RESULT.SUCCESS)));
              return;
            }
            current.removeListener('data', onData);
            const secure = new tls.TLSSocket(current, { isServer: true, secureContext: tls.createSecureContext({ key: KEY, cert: CERT }) });
            secure.on('error', () => undefined);
            secure.on('data', onData);
            current = secure;
            return;
          }
          case OP.UNBIND_REQUEST:
            current.end();
            return;
          default:
            current.destroy();
            return;
        }
      }
    };
    socket.on('data', onData);
  }

  private search(socket: net.Socket, id: number, kids: BerElement[], bound: string | null): void {
    const base = decodeString(kids[0]);
    const scope = decodeInteger(kids[1]);
    const sizeLimit = decodeInteger(kids[3]);
    const filter = kids[6];
    const [attrEl, valueEl] = readChildren(filter.value);
    const attribute = decodeString(attrEl);
    const value = decodeString(valueEl);
    const attributes = readChildren(kids[7].value).map(decodeString);
    this.searches.push({ base, scope, attribute, value, sizeLimit });

    const done = (code: number, diag = ''): void => {
      socket.write(message(id, result(OP.SEARCH_RESULT_DONE, code, diag)));
    };
    if (!bound) return done(RESULT.INSUFFICIENT_ACCESS_RIGHTS, 'bind first');
    if (filter.tag !== 0xa3) return done(RESULT.PROTOCOL_ERROR, 'equality filters only');
    const exists = ENTRIES.some((e) => lc(e.dn) === lc(base)) || lc(base) === lc(BASE);
    if (!lc(base).endsWith(lc(BASE)) || !exists) return done(RESULT.NO_SUCH_OBJECT, 'no such base');

    const inScope = (e: FakeEntry) => (scope === 0 ? lc(e.dn) === lc(base) : lc(e.dn).endsWith(lc(base)));
    const matches = ENTRIES.filter((e) => inScope(e)).filter((e) => {
      const vals = Object.entries(e.attrs).find(([t]) => t.toLowerCase() === attribute.toLowerCase())?.[1] ?? [];
      return vals.some((v) => lc(v.toString()) === lc(value));
    });
    if (this.opts.hugeEntry && matches.length) {
      socket.write(message(id, entryOp({ dn: matches[0].dn, attrs: { description: ['x'.repeat(2 * 1024 * 1024)] } }, [])));
      return done(RESULT.SUCCESS);
    }
    const limited = sizeLimit > 0 ? matches.slice(0, sizeLimit) : matches;
    for (const e of limited) socket.write(message(id, entryOp(e, attributes)));
    done(sizeLimit > 0 && matches.length > sizeLimit ? RESULT.SIZE_LIMIT_EXCEEDED : RESULT.SUCCESS);
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function configFor(server: FakeLdapServer, extra: Record<string, string> = {}): LdapConfig {
  const scheme = server['opts'].mode === 'ldaps' ? 'ldaps' : 'ldap';
  return loadLdapConfig({
    LDAP_URL: `${scheme}://127.0.0.1:${server.port}`,
    LDAP_CA_FILE: CERT_FILE,
    LDAP_BIND_DN: SVC_DN,
    LDAP_BIND_PASSWORD: SVC_PW,
    LDAP_SEARCH_BASE: BASE,
    LDAP_USER_FILTER_ATTR: 'uid',
    LDAP_ADMIN_GROUP_DN: ADMINS,
    LDAP_ALLOWED_GROUP_DN: USERS,
    LDAP_TIMEOUT_MS: '3000',
    ...extra,
  } as NodeJS.ProcessEnv);
}

async function failure(p: Promise<unknown>): Promise<DirectoryAuthError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(DirectoryAuthError);
    return err as DirectoryAuthError;
  }
  throw new Error('expected the directory sign-in to fail');
}

beforeAll(() => {
  if (!OPENSSL) return;
  tmp = mkdtempSync(path.join(os.tmpdir(), 'ldap-fake-'));
  const keyFile = path.join(tmp, 'key.pem');
  CERT_FILE = path.join(tmp, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', keyFile, '-out', CERT_FILE, '-days', '1', '-subj', '/CN=digby-ldap-test',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  KEY = readFileSync(keyFile, 'utf8');
  CERT = readFileSync(CERT_FILE, 'utf8');
});

afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

// ── LDAPS ───────────────────────────────────────────────────────────────────

describe('directory sign-in over LDAPS (fake server, test-time certificate)', () => {
  let server: FakeLdapServer;
  beforeAll(async () => {
    if (!OPENSSL) return;
    server = new FakeLdapServer({ mode: 'ldaps' });
    await server.start();
  });
  afterAll(async () => {
    if (server) await server.stop();
  });
  beforeEach(() => {
    if (!server) return;
    server.binds = [];
    server.searches = [];
  });

  maybe('service bind → search → user bind: the found user, with names, email and groups', async () => {
    const user = await authenticateDirectoryUser(configFor(server), 'alice', 'fixture-alice-pw');
    expect(user).toEqual({
      dn: `uid=alice,ou=people,${BASE}`,
      subject: 'uuid:5b2f0a8e-1c3d-4e5f-8a9b-0c1d2e3f4a5b',
      email: 'alice@example.com',
      displayName: 'Alice Liddell',
      firstName: 'Alice',
      lastName: 'Liddell',
      isAdmin: true, // memberOf, despite AD's case and spacing
      isAllowed: true,
    });
    // Service account first, then the user's own bind with their password.
    expect(server.binds.map((b) => b.dn)).toEqual([SVC_DN, `uid=alice,ou=people,${BASE}`]);
    expect(server.searches[0]).toMatchObject({ base: BASE, scope: 2, attribute: 'uid', value: 'alice', sizeLimit: 2 });
  });

  maybe('group membership falls back to the group entry when memberOf is absent', async () => {
    const bob = await authenticateDirectoryUser(configFor(server), 'bob', 'fixture-bob-pw');
    expect(bob.isAllowed).toBe(true); // `member` of digby-users
    expect(bob.isAdmin).toBe(false);
    expect(bob.displayName).toBe('Bob Builder');
    expect(bob.firstName).toBe('Bob');
    expect(server.searches.filter((s) => s.scope === 0).map((s) => s.base)).toEqual([ADMINS, USERS]);
  });

  maybe('a user in neither group is authenticated but not allowed; objectGUID is the subject', async () => {
    const carol = await authenticateDirectoryUser(configFor(server), 'carol', 'fixture-carol-pw');
    expect(carol).toMatchObject({ isAdmin: false, isAllowed: false, subject: 'guid:00112233445566778899aabbccddeeff' });
    const open = await authenticateDirectoryUser(configFor(server, { LDAP_ALLOWED_GROUP_DN: '' }), 'carol', 'fixture-carol-pw');
    expect(open.isAllowed).toBe(true);
  });

  maybe('wrong password → invalid_credentials', async () => {
    const err = await failure(authenticateDirectoryUser(configFor(server), 'alice', 'not-it'));
    expect(err.kind).toBe('invalid_credentials');
  });

  maybe('unknown user → not_found; two matches → multiple (never a guess)', async () => {
    expect((await failure(authenticateDirectoryUser(configFor(server), 'mallory', 'pw'))).kind).toBe('not_found');
    expect((await failure(authenticateDirectoryUser(configFor(server), 'twin', 'x1'))).kind).toBe('multiple');
    // Neither twin's DN was ever bound with the password.
    expect(server.binds.some((b) => b.dn.startsWith('uid=twin'))).toBe(false);
  });

  maybe('an EMPTY password is refused before any connection, though this server would accept it', async () => {
    const before = server.connections;
    const err = await failure(authenticateDirectoryUser(configFor(server), 'alice', ''));
    expect(err.kind).toBe('empty_password');
    expect(server.connections).toBe(before);
    expect(server.binds).toEqual([]);
  });

  maybe('filter metacharacters in the username are literal values, not filter syntax', async () => {
    for (const name of ['*', 'alice)(uid=*', 'ali*', '\\2a']) {
      expect((await failure(authenticateDirectoryUser(configFor(server), name, 'pw'))).kind).toBe('not_found');
    }
    expect(server.searches.map((s) => s.value)).toEqual(['*', 'alice)(uid=*', 'ali*', '\\2a']);
  });

  maybe('a control character in the username never reaches the wire', async () => {
    const err = await failure(authenticateDirectoryUser(configFor(server), 'alice\u0000', 'fixture-alice-pw'));
    expect(err.kind).toBe('invalid_credentials');
    expect(server.searches).toEqual([]);
  });

  maybe('a wrong service-account password is a configuration error, not the user\'s fault', async () => {
    const err = await failure(authenticateDirectoryUser(configFor(server, { LDAP_BIND_PASSWORD: 'nope' }), 'alice', 'fixture-alice-pw'));
    expect(err.kind).toBe('misconfigured');
  });

  maybe('a search base that does not exist is a configuration error', async () => {
    const err = await failure(authenticateDirectoryUser(configFor(server, { LDAP_SEARCH_BASE: 'ou=nope,dc=example,dc=com' }), 'alice', 'pw'));
    expect(err.kind).toBe('misconfigured');
  });

  maybe('without the CA bundle the certificate is not trusted (verification is never off)', async () => {
    const err = await failure(authenticateDirectoryUser(configFor(server, { LDAP_CA_FILE: '' }), 'alice', 'fixture-alice-pw'));
    expect(err.kind).toBe('unavailable');
    expect(err.message).toMatch(/tls/i);
  });

  maybe('the certificate must match the host name', async () => {
    // 127.0.0.2 still reaches the loopback server but is not in the cert's SANs.
    const cfg = { ...configFor(server), host: '127.0.0.2' };
    const err = await failure(authenticateDirectoryUser(cfg, 'alice', 'fixture-alice-pw'));
    expect(err.kind).toBe('unavailable');
  });
});

// ── StartTLS and plain ──────────────────────────────────────────────────────

describe('StartTLS and plain transports', () => {
  maybe('StartTLS upgrades before the service account binds', async () => {
    const server = new FakeLdapServer({ mode: 'starttls' });
    await server.start();
    try {
      const user = await authenticateDirectoryUser(configFor(server, { LDAP_STARTTLS: 'true' }), 'alice', 'fixture-alice-pw');
      expect(user.email).toBe('alice@example.com');
    } finally {
      await server.stop();
    }
  });

  maybe('a server that refuses StartTLS gets no credentials', async () => {
    const server = new FakeLdapServer({ mode: 'starttls', refuseStartTls: true });
    await server.start();
    try {
      const err = await failure(authenticateDirectoryUser(configFor(server, { LDAP_STARTTLS: 'true' }), 'alice', 'fixture-alice-pw'));
      expect(err.kind).toBe('unavailable');
      expect(server.binds).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  maybe('clear-text bytes injected after the StartTLS response abort the connection', async () => {
    const server = new FakeLdapServer({ mode: 'starttls', injectAfterStartTls: true });
    await server.start();
    try {
      const started = Date.now();
      const err = await failure(authenticateDirectoryUser(configFor(server, { LDAP_STARTTLS: 'true' }), 'alice', 'fixture-alice-pw'));
      expect(err.kind).toBe('unavailable');
      // Detected as a protocol violation, not discovered by a timeout.
      expect(err.message).toMatch(/protocol/);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(server.binds).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it('plain ldap:// is refused by default, and with StartTLS or LDAP_ALLOW_INSECURE it is accepted', () => {
    const env = { LDAP_URL: 'ldap://dc1.example.com', LDAP_SEARCH_BASE: BASE } as NodeJS.ProcessEnv;
    expect(() => loadLdapConfig(env)).toThrow(LdapConfigError);
    expect(() => loadLdapConfig(env)).toThrow(/clear text/);
    expect(loadLdapConfig({ ...env, LDAP_STARTTLS: 'true' }).security).toBe('starttls');
    expect(loadLdapConfig({ ...env, LDAP_ALLOW_INSECURE: 'true' }).security).toBe('none');
    expect(loadLdapConfig({ ...env, LDAP_URL: 'ldaps://dc1.example.com' })).toMatchObject({ security: 'ldaps', port: 636 });
  });

  maybe('LDAP_ALLOW_INSECURE=true (labs only) really does talk plain LDAP', async () => {
    const server = new FakeLdapServer({ mode: 'plain' });
    await server.start();
    try {
      const user = await authenticateDirectoryUser(configFor(server, { LDAP_ALLOW_INSECURE: 'true', LDAP_CA_FILE: '' }), 'bob', 'fixture-bob-pw');
      expect(user.email).toBe('bob@example.com');
    } finally {
      await server.stop();
    }
  });
});

// ── Limits ──────────────────────────────────────────────────────────────────

describe('timeouts and response caps', () => {
  maybe('a server that accepts and then says nothing costs the timeout, not a hung request', async () => {
    const server = new FakeLdapServer({ mode: 'ldaps', stall: true });
    await server.start();
    try {
      const cfg = { ...configFor(server), timeoutMs: 400 };
      const started = Date.now();
      const err = await failure(authenticateDirectoryUser(cfg, 'alice', 'fixture-alice-pw'));
      expect(err.kind).toBe('unavailable');
      expect(err.message).toMatch(/timeout|did not answer/);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await server.stop();
    }
  });

  maybe('a connection that cannot be made fails fast as unavailable', async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const cfg = loadLdapConfig({ LDAP_URL: `ldaps://127.0.0.1:${port}`, LDAP_SEARCH_BASE: BASE } as NodeJS.ProcessEnv);
    const err = await failure(authenticateDirectoryUser(cfg, 'alice', 'pw'));
    expect(err.kind).toBe('unavailable');
  });

  maybe('an oversized response is refused, not buffered', async () => {
    const server = new FakeLdapServer({ mode: 'ldaps', hugeEntry: true });
    await server.start();
    try {
      const err = await failure(authenticateDirectoryUser(configFor(server), 'alice', 'fixture-alice-pw'));
      expect(err.kind).toBe('unavailable');
      expect(err.message).toMatch(/too_large|exceeds|exceeded/);
    } finally {
      await server.stop();
    }
  });

  maybe('one operation at a time, and a closed connection says so', async () => {
    const server = new FakeLdapServer({ mode: 'ldaps' });
    await server.start();
    try {
      const conn = await LdapConnection.open({ host: '127.0.0.1', port: server.port, security: 'ldaps', ca: CERT, timeoutMs: 2000 });
      const first = conn.bind(SVC_DN, SVC_PW);
      await expect(conn.bind(SVC_DN, SVC_PW)).rejects.toThrow(/one operation at a time/);
      await expect(first).resolves.toMatchObject({ resultCode: 0 });
      await conn.unbind();
      await expect(conn.bind(SVC_DN, SVC_PW)).rejects.toBeInstanceOf(LdapError);
    } finally {
      await server.stop();
    }
  });
});

describe('configuration validation', () => {
  const ok = { LDAP_URL: 'ldaps://dc1.example.com', LDAP_SEARCH_BASE: BASE } as NodeJS.ProcessEnv;

  it('a bind DN with an empty password is refused (that is an unauthenticated bind)', () => {
    expect(() => loadLdapConfig({ ...ok, LDAP_BIND_DN: SVC_DN })).toThrow(/unauthenticated bind/);
  });

  it('names the variable for every malformed value', () => {
    expect(() => loadLdapConfig({ ...ok, LDAP_URL: 'ldaps://user:pw@dc1/dc=x' })).toThrow(/LDAP_URL/);
    expect(() => loadLdapConfig({ ...ok, LDAP_URL: 'https://dc1' })).toThrow(/LDAP_URL/);
    expect(() => loadLdapConfig({ ...ok, LDAP_SEARCH_BASE: '' })).toThrow(/LDAP_SEARCH_BASE/);
    expect(() => loadLdapConfig({ ...ok, LDAP_SEARCH_BASE: 'not a dn' })).toThrow(/LDAP_SEARCH_BASE/);
    expect(() => loadLdapConfig({ ...ok, LDAP_USER_FILTER_ATTR: 'uid)(x=*' })).toThrow(/LDAP_USER_FILTER_ATTR/);
    expect(() => loadLdapConfig({ ...ok, LDAP_ADMIN_GROUP_DN: 'cn=a,' })).toThrow(/LDAP_ADMIN_GROUP_DN/);
    expect(() => loadLdapConfig({ ...ok, LDAP_STARTTLS: 'true' })).toThrow(/already TLS/);
    expect(() => loadLdapConfig({ ...ok, LDAP_JIT_PROVISION: 'maybe' })).toThrow(/LDAP_JIT_PROVISION/);
    expect(() => loadLdapConfig({ ...ok, LDAP_ALLOWED_EMAIL_DOMAINS: 'https://corp.example' })).toThrow(/LDAP_ALLOWED_EMAIL_DOMAINS/);
  });

  it('defaults: uid / mail / member, JIT on, linking off, 10 s timeout', () => {
    expect(loadLdapConfig(ok)).toMatchObject({
      userFilterAttr: 'uid', emailAttr: 'mail', groupMemberAttr: 'member',
      jitProvision: true, linkExistingAccounts: false, timeoutMs: 10_000, allowedEmailDomains: [],
    });
    expect(loadLdapConfig({ ...ok, LDAP_TIMEOUT_MS: '5' }).timeoutMs).toBe(1000);
    expect(loadLdapConfig({ ...ok, LDAP_ALLOWED_EMAIL_DOMAINS: '@Corp.Example, corp.example,other.example' }).allowedEmailDomains)
      .toEqual(['corp.example', 'other.example']);
  });
});
