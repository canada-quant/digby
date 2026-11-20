/**
 * LDAP sign-in configuration — read from the environment, validated in one
 * place, and OFF unless LDAP_URL is set (docs/LDAP.md).
 *
 * TRANSPORT POSTURE (the part that matters):
 *   - `ldaps://` (TLS from the first byte) or `ldap://` + LDAP_STARTTLS=true
 *     (upgraded before any credential is sent). Certificates are always
 *     verified against the system CAs plus LDAP_CA_FILE; there is no switch to
 *     turn verification off.
 *   - plain `ldap://` with no StartTLS is REFUSED unless LDAP_ALLOW_INSECURE=true.
 *     That setting is for labs only: every password, including the service
 *     account's, crosses the network in clear text.
 *
 * Validation errors name the variable and the fix, because the person reading
 * them is an operator staring at a login page that says "misconfigured".
 */

import { isValidAttributeName, isValidDn } from './ldap-escape';

/** Every variable this module reads. Pinned by charts/digby (chart-parity C19). */
export const LDAP_ENV = {
  URL: 'LDAP_URL',
  STARTTLS: 'LDAP_STARTTLS',
  ALLOW_INSECURE: 'LDAP_ALLOW_INSECURE',
  CA_FILE: 'LDAP_CA_FILE',
  BIND_DN: 'LDAP_BIND_DN',
  BIND_PASSWORD: 'LDAP_BIND_PASSWORD',
  SEARCH_BASE: 'LDAP_SEARCH_BASE',
  USER_FILTER_ATTR: 'LDAP_USER_FILTER_ATTR',
  EMAIL_ATTR: 'LDAP_EMAIL_ATTR',
  ADMIN_GROUP_DN: 'LDAP_ADMIN_GROUP_DN',
  ALLOWED_GROUP_DN: 'LDAP_ALLOWED_GROUP_DN',
  GROUP_MEMBER_ATTR: 'LDAP_GROUP_MEMBER_ATTR',
  JIT_PROVISION: 'LDAP_JIT_PROVISION',
  LINK_EXISTING_ACCOUNTS: 'LDAP_LINK_EXISTING_ACCOUNTS',
  ALLOWED_EMAIL_DOMAINS: 'LDAP_ALLOWED_EMAIL_DOMAINS',
  TIMEOUT_MS: 'LDAP_TIMEOUT_MS',
} as const;

export type LdapSecurity = 'ldaps' | 'starttls' | 'none';

export interface LdapConfig {
  host: string;
  port: number;
  security: LdapSecurity;
  caFile: string | null;
  bindDn: string;
  bindPassword: string;
  searchBase: string;
  userFilterAttr: string;
  emailAttr: string;
  adminGroupDn: string | null;
  allowedGroupDn: string | null;
  groupMemberAttr: string;
  jitProvision: boolean;
  linkExistingAccounts: boolean;
  allowedEmailDomains: string[];
  timeoutMs: number;
}

export class LdapConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LdapConfigError';
  }
}

export const LDAP_DEFAULT_TIMEOUT_MS = 10_000;

/** Directory sign-in is on exactly when LDAP_URL has a value. */
export function ldapEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env[LDAP_ENV.URL] ?? '').trim().length > 0;
}

function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = String(env[name] ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new LdapConfigError(`${name}=${env[name]} is not a boolean (use true or false)`);
}

function str(env: NodeJS.ProcessEnv, name: string): string {
  return String(env[name] ?? '').trim();
}

/** Bare lowercase email domains, the same shape the SSO allowlist stores. */
export function parseEmailDomains(raw: string): string[] {
  const out = new Set<string>();
  for (const part of raw.split(',')) {
    const d = part.trim().toLowerCase().replace(/^@/, '');
    if (!d) continue;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) {
      throw new LdapConfigError(`${LDAP_ENV.ALLOWED_EMAIL_DOMAINS}: "${part.trim()}" is not a bare email domain`);
    }
    out.add(d);
  }
  return [...out];
}

/** Parse `ldaps://host[:port]` / `ldap://host[:port]`. Nothing else is accepted. */
export function parseLdapUrl(raw: string): { scheme: 'ldaps' | 'ldap'; host: string; port: number } {
  const m = /^(ldaps?):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?\/?$/.exec(raw.trim());
  if (!m) {
    throw new LdapConfigError(
      `${LDAP_ENV.URL}=${raw} is not ldaps://host[:port] or ldap://host[:port] (no path, query or credentials)`,
    );
  }
  const scheme = m[1].toLowerCase() as 'ldaps' | 'ldap';
  const host = m[2].replace(/^\[|\]$/g, '');
  const port = m[3] ? Number(m[3]) : scheme === 'ldaps' ? 636 : 389;
  if (port < 1 || port > 65535) throw new LdapConfigError(`${LDAP_ENV.URL}: port ${port} is out of range`);
  return { scheme, host, port };
}

/**
 * Read and validate the configuration. Throws LdapConfigError naming the
 * variable and the fix. Call only when ldapEnabled() is true.
 */
export function loadLdapConfig(env: NodeJS.ProcessEnv = process.env): LdapConfig {
  const url = parseLdapUrl(str(env, LDAP_ENV.URL));
  const startTls = flag(env, LDAP_ENV.STARTTLS, false);
  const allowInsecure = flag(env, LDAP_ENV.ALLOW_INSECURE, false);

  let security: LdapSecurity;
  if (url.scheme === 'ldaps') {
    if (startTls) {
      throw new LdapConfigError(`${LDAP_ENV.STARTTLS}=true with an ldaps:// URL: ldaps is already TLS — drop one`);
    }
    security = 'ldaps';
  } else if (startTls) {
    security = 'starttls';
  } else if (allowInsecure) {
    security = 'none';
  } else {
    throw new LdapConfigError(
      `${LDAP_ENV.URL} is plain ldap:// — refused, because passwords would cross the network in clear text. ` +
        `Use ldaps://, or set ${LDAP_ENV.STARTTLS}=true. (${LDAP_ENV.ALLOW_INSECURE}=true exists for labs only.)`,
    );
  }

  const searchBase = str(env, LDAP_ENV.SEARCH_BASE);
  if (!searchBase) throw new LdapConfigError(`${LDAP_ENV.SEARCH_BASE} is required (e.g. ou=people,dc=example,dc=com)`);
  if (!isValidDn(searchBase)) throw new LdapConfigError(`${LDAP_ENV.SEARCH_BASE}=${searchBase} is not a valid DN`);

  const bindDn = str(env, LDAP_ENV.BIND_DN);
  // NOT trimmed: a password may legitimately start or end with a space.
  const bindPassword = String(env[LDAP_ENV.BIND_PASSWORD] ?? '');
  if (bindDn && !isValidDn(bindDn)) throw new LdapConfigError(`${LDAP_ENV.BIND_DN}=${bindDn} is not a valid DN`);
  if (bindDn && bindPassword === '') {
    // RFC 4513 §5.1.2: a DN with an empty password is an UNAUTHENTICATED bind,
    // which many servers answer with success and no rights at all.
    throw new LdapConfigError(
      `${LDAP_ENV.BIND_DN} is set but ${LDAP_ENV.BIND_PASSWORD} is empty — that is an unauthenticated bind, not a login`,
    );
  }
  if (!bindDn && bindPassword !== '') {
    throw new LdapConfigError(`${LDAP_ENV.BIND_PASSWORD} is set without ${LDAP_ENV.BIND_DN}`);
  }

  const userFilterAttr = str(env, LDAP_ENV.USER_FILTER_ATTR) || 'uid';
  const emailAttr = str(env, LDAP_ENV.EMAIL_ATTR) || 'mail';
  const groupMemberAttr = str(env, LDAP_ENV.GROUP_MEMBER_ATTR) || 'member';
  for (const [name, value] of [
    [LDAP_ENV.USER_FILTER_ATTR, userFilterAttr],
    [LDAP_ENV.EMAIL_ATTR, emailAttr],
    [LDAP_ENV.GROUP_MEMBER_ATTR, groupMemberAttr],
  ] as const) {
    if (!isValidAttributeName(value)) throw new LdapConfigError(`${name}=${value} is not an attribute name`);
  }

  const adminGroupDn = str(env, LDAP_ENV.ADMIN_GROUP_DN) || null;
  const allowedGroupDn = str(env, LDAP_ENV.ALLOWED_GROUP_DN) || null;
  if (adminGroupDn && !isValidDn(adminGroupDn)) {
    throw new LdapConfigError(`${LDAP_ENV.ADMIN_GROUP_DN}=${adminGroupDn} is not a valid DN`);
  }
  if (allowedGroupDn && !isValidDn(allowedGroupDn)) {
    throw new LdapConfigError(`${LDAP_ENV.ALLOWED_GROUP_DN}=${allowedGroupDn} is not a valid DN`);
  }

  const rawTimeout = str(env, LDAP_ENV.TIMEOUT_MS);
  let timeoutMs = LDAP_DEFAULT_TIMEOUT_MS;
  if (rawTimeout) {
    const n = Number(rawTimeout);
    if (!Number.isFinite(n) || n <= 0) throw new LdapConfigError(`${LDAP_ENV.TIMEOUT_MS}=${rawTimeout} is not a positive number`);
    timeoutMs = Math.min(Math.max(Math.round(n), 1000), 60_000);
  }

  return {
    host: url.host,
    port: url.port,
    security,
    caFile: str(env, LDAP_ENV.CA_FILE) || null,
    bindDn,
    bindPassword,
    searchBase,
    userFilterAttr,
    emailAttr,
    adminGroupDn,
    allowedGroupDn,
    groupMemberAttr,
    jitProvision: flag(env, LDAP_ENV.JIT_PROVISION, true),
    linkExistingAccounts: flag(env, LDAP_ENV.LINK_EXISTING_ACCOUNTS, false),
    allowedEmailDomains: parseEmailDomains(str(env, LDAP_ENV.ALLOWED_EMAIL_DOMAINS)),
    timeoutMs,
  };
}
