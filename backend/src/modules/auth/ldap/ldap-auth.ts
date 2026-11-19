/**
 * Directory authentication: "is this username + password a real directory
 * account, and what does the directory say about it?" Nothing about Digby users
 * lives here — ldap-login.service.ts turns the answer into a session.
 *
 * THE FLOW (one connection, sequential):
 *   1. refuse an empty password BEFORE any network I/O
 *   2. bind as the service account (LDAP_BIND_DN), or stay anonymous if unset
 *   3. search LDAP_SEARCH_BASE (subtree) for LDAP_USER_FILTER_ATTR = <username>,
 *      as a BER equality filter — the username is a value, never filter syntax
 *   4. exactly one entry, or the attempt fails (none: not found; several: the
 *      attribute is not unique — refused rather than guessing which one)
 *   5. resolve the configured groups while still bound as the service account
 *      (memberOf first; else a base-scope read of the group for
 *      LDAP_GROUP_MEMBER_ATTR = <user DN>)
 *   6. bind as the found DN with the user's password — resultCode 0, and only
 *      0, is success
 *   7. unbind
 *
 * WHY STEP 1 IS NOT OPTIONAL. RFC 4513 §5.1.2: a simple bind with a DN and an
 * EMPTY password is an "unauthenticated bind", and many servers (OpenLDAP by
 * default, older AD) answer it with SUCCESS. A client that forwards an empty
 * password and trusts resultCode 0 lets anyone sign in as anyone. So the empty
 * check runs first, and step 6 also refuses an empty DN, so an anonymous bind
 * can never be mistaken for a user bind either.
 *
 * Every failure is a typed DirectoryAuthError. `invalid_credentials`,
 * `not_found` and `multiple` all surface to the user as the same "Invalid
 * credentials", so the response is not a username oracle.
 */

import { readFile } from 'node:fs/promises';
import { LdapConnection, LdapConnectOptions, LdapError } from './ldap-client';
import { LdapConfig } from './ldap-config';
import { dnEquals, equalityFilterString, isValidDn, normalizeDn } from './ldap-escape';
import { LdapEntry, RESULT, SCOPE, DEREF, attributeValues, firstString } from './ldap-protocol';

export type DirectoryAuthFailure =
  | 'empty_password'
  | 'invalid_credentials'
  | 'not_found'
  | 'multiple'
  | 'unavailable'
  | 'misconfigured';

export class DirectoryAuthError extends Error {
  constructor(
    public readonly kind: DirectoryAuthFailure,
    message: string,
  ) {
    super(message);
    this.name = 'DirectoryAuthError';
  }
}

export interface DirectoryUser {
  dn: string;
  /** Stable identity: objectGUID (AD), else entryUUID (OpenLDAP), else the normalized DN. */
  subject: string;
  email: string | null;
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  /** True when LDAP_ADMIN_GROUP_DN is set and the user is a member. */
  isAdmin: boolean;
  /** True when LDAP_ALLOWED_GROUP_DN is unset, or set and the user is a member. */
  isAllowed: boolean;
}

export interface DirectoryAuthDeps {
  open: (opts: LdapConnectOptions) => Promise<LdapConnection>;
  readFile: (path: string) => Promise<Buffer>;
}

const defaultDeps: DirectoryAuthDeps = {
  open: (opts) => LdapConnection.open(opts),
  readFile: (p) => readFile(p),
};

/** A sign-in name we will put on the wire: 1-256 chars, no control characters. */
export function isAcceptableUsername(username: string): boolean {
  return typeof username === 'string'
    && username.length > 0
    && username.length <= 256
    && !/[\u0000-\u001f\u007f]/.test(username);
}

function subjectOf(entry: LdapEntry): string {
  const guid = attributeValues(entry, 'objectGUID')[0];
  if (guid && guid.length === 16) return `guid:${guid.toString('hex')}`;
  const uuid = firstString(entry, 'entryUUID');
  if (uuid && /^[0-9a-f-]{32,36}$/i.test(uuid)) return `uuid:${uuid.toLowerCase()}`;
  return `dn:${normalizeDn(entry.dn)}`;
}

function namesOf(entry: LdapEntry): Pick<DirectoryUser, 'displayName' | 'firstName' | 'lastName'> {
  const displayName = firstString(entry, 'displayName') ?? firstString(entry, 'cn');
  let firstName = firstString(entry, 'givenName');
  let lastName = firstString(entry, 'sn');
  if (!firstName && !lastName && displayName) {
    const parts = displayName.split(/\s+/);
    firstName = parts[0] ?? null;
    lastName = parts.slice(1).join(' ') || null;
  }
  const cap = (s: string | null) => (s ? s.slice(0, 100) : null);
  return { displayName: cap(displayName), firstName: cap(firstName), lastName: cap(lastName) };
}

function emailOf(entry: LdapEntry, attr: string): string | null {
  const raw = firstString(entry, attr);
  if (!raw) return null;
  const email = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}

function asDirectoryError(err: unknown): DirectoryAuthError {
  if (err instanceof DirectoryAuthError) return err;
  if (err instanceof LdapError) {
    return new DirectoryAuthError('unavailable', `directory ${err.code}: ${err.message}`);
  }
  return new DirectoryAuthError('unavailable', `directory error: ${(err as Error)?.message ?? String(err)}`);
}

/**
 * Authenticate `username` / `password` against the configured directory.
 * Throws DirectoryAuthError; never resolves for a failed bind.
 */
export async function authenticateDirectoryUser(
  cfg: LdapConfig,
  username: string,
  password: string,
  deps: DirectoryAuthDeps = defaultDeps,
): Promise<DirectoryUser> {
  // 1. Before ANY network I/O.
  if (typeof password !== 'string' || password.length === 0) {
    throw new DirectoryAuthError('empty_password', 'an empty password is never sent to the directory');
  }
  const name = typeof username === 'string' ? username.trim() : '';
  if (!isAcceptableUsername(name)) {
    throw new DirectoryAuthError('invalid_credentials', 'unacceptable username');
  }

  let ca: Buffer | null = null;
  if (cfg.caFile) {
    try {
      ca = await deps.readFile(cfg.caFile);
    } catch (err) {
      throw new DirectoryAuthError('misconfigured', `LDAP_CA_FILE ${cfg.caFile} cannot be read: ${(err as Error).message}`);
    }
  }

  let conn: LdapConnection;
  try {
    conn = await deps.open({ host: cfg.host, port: cfg.port, security: cfg.security, ca, timeoutMs: cfg.timeoutMs });
  } catch (err) {
    throw asDirectoryError(err);
  }

  try {
    // 2. Service account.
    if (cfg.bindDn) {
      const svc = await conn.bind(cfg.bindDn, cfg.bindPassword);
      if (svc.resultCode !== RESULT.SUCCESS) {
        throw new DirectoryAuthError(
          svc.resultCode === RESULT.INVALID_CREDENTIALS ? 'misconfigured' : 'unavailable',
          `the service account bind (LDAP_BIND_DN) failed with result ${svc.resultCode}${svc.diagnosticMessage ? `: ${svc.diagnosticMessage}` : ''}`,
        );
      }
    }

    // 3. Find the user. sizeLimit 2 is enough to tell "one" from "several".
    const found = await conn.search({
      baseDn: cfg.searchBase,
      scope: SCOPE.SUB,
      derefAliases: DEREF.NEVER,
      sizeLimit: 2,
      timeLimit: Math.max(1, Math.ceil(cfg.timeoutMs / 1000)),
      filter: { type: 'equality', attribute: cfg.userFilterAttr, value: name },
      attributes: [cfg.emailAttr, 'displayName', 'givenName', 'sn', 'cn', 'memberOf', 'entryUUID', 'objectGUID'],
    });
    const { resultCode } = found.result;
    if (resultCode === RESULT.NO_SUCH_OBJECT) {
      throw new DirectoryAuthError('misconfigured', `LDAP_SEARCH_BASE ${cfg.searchBase} does not exist on the directory`);
    }
    // 4. Exactly one.
    if (found.entries.length > 1 || resultCode === RESULT.SIZE_LIMIT_EXCEEDED) {
      throw new DirectoryAuthError(
        'multiple',
        `${equalityFilterString(cfg.userFilterAttr, name)} matched more than one entry — LDAP_USER_FILTER_ATTR must be unique`,
      );
    }
    if (resultCode !== RESULT.SUCCESS) {
      throw new DirectoryAuthError('unavailable', `the user search failed with result ${resultCode}${found.result.diagnosticMessage ? `: ${found.result.diagnosticMessage}` : ''}`);
    }
    const entry = found.entries[0];
    if (!entry) throw new DirectoryAuthError('not_found', `no entry for ${equalityFilterString(cfg.userFilterAttr, name)}`);
    if (!entry.dn || !isValidDn(entry.dn)) {
      throw new DirectoryAuthError('unavailable', 'the directory returned an entry without a usable DN');
    }

    // 5. Groups, still as the service account (the user may not be allowed to
    // read group entries).
    const memberOf = attributeValues(entry, 'memberOf').map((v) => v.toString('utf8'));
    const isMember = async (groupDn: string): Promise<boolean> => {
      if (memberOf.some((g) => dnEquals(g, groupDn))) return true;
      const res = await conn.search({
        baseDn: groupDn,
        scope: SCOPE.BASE,
        derefAliases: DEREF.NEVER,
        sizeLimit: 1,
        timeLimit: Math.max(1, Math.ceil(cfg.timeoutMs / 1000)),
        filter: { type: 'equality', attribute: cfg.groupMemberAttr, value: entry.dn },
        attributes: ['1.1'], // RFC 4511 §4.5.1.8: no attributes
      });
      // noSuchObject (a mistyped group DN) is "not a member", never an error
      // that could be mistaken for one.
      return res.result.resultCode === RESULT.SUCCESS && res.entries.length === 1;
    };
    const isAdmin = cfg.adminGroupDn ? await isMember(cfg.adminGroupDn) : false;
    const isAllowed = cfg.allowedGroupDn ? await isMember(cfg.allowedGroupDn) : true;

    // 6. The user's own bind. A non-empty password was checked in step 1 and the
    // DN in step 4, so this cannot be an anonymous or unauthenticated bind.
    const user = await conn.bind(entry.dn, password);
    if (user.resultCode === RESULT.INVALID_CREDENTIALS
      || user.resultCode === RESULT.INAPPROPRIATE_AUTHENTICATION
      || user.resultCode === RESULT.UNWILLING_TO_PERFORM) {
      throw new DirectoryAuthError('invalid_credentials', `the user bind failed with result ${user.resultCode}`);
    }
    if (user.resultCode !== RESULT.SUCCESS) {
      throw new DirectoryAuthError('unavailable', `the user bind failed with result ${user.resultCode}`);
    }

    return {
      dn: entry.dn,
      subject: subjectOf(entry),
      email: emailOf(entry, cfg.emailAttr),
      ...namesOf(entry),
      isAdmin,
      isAllowed,
    };
  } catch (err) {
    throw asDirectoryError(err);
  } finally {
    // 7.
    await conn.unbind().catch(() => undefined);
  }
}
