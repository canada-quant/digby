/**
 * instance-identity — ONE source of truth for "who/where is this instance".
 *
 * Every call site this replaces made a claim about the operator's OWN server
 * with a literal: OAuth redirect fallbacks and share/webhook links fell back
 * to a fixed vendor origin (or to per-module placeholder hosts no operator
 * could ever configure) when FRONTEND_URL was unset, and agent commits were
 * authored with a fixed vendor address. On a self-hosted instance all of
 * those named somewhere the instance is not.
 *
 * Contract (pinned by instance-identity.test.ts):
 *  - PURE. No I/O, no logger, no prisma, no module-level `process.env` read —
 *    the env map is always a parameter, so a test can prove every branch.
 *  - DERIVED, never a vendor literal: the public origin comes from the
 *    instance's own FRONTEND_URL / SELFHOST_PUBLIC_URL, and the commit
 *    identity from that origin's host (`noreply@<host>`). An instance that
 *    configured nothing resolves to the self-host compose default
 *    (`http://localhost:8080`), the address an unconfigured install actually
 *    answers on.
 *  - An operator value is a URL, never markup: values are trimmed, capped and
 *    scheme-checked, and an out-of-contract value falls back rather than
 *    throwing at boot or emitting a broken link.
 */
import { isProdInstance, DIGBY_INSTANCE_ENV, PROD_INSTANCE } from './instance-targets';

/** What every unset resolver returns: the self-host compose default origin. */
export const DEFAULT_PUBLIC_BASE_URL = 'http://localhost:8080';
/** The product name agent commits are authored as. */
export const DEFAULT_GIT_AUTHOR_NAME = 'Digby';
/** Local part of the derived, never-a-real-mailbox commit address. */
export const GIT_AUTHOR_LOCAL_PART = 'noreply';

export type IdentityEnv = Record<string, string | undefined>;

/** URL_MAX: a base URL longer than this is not a base URL. */
const URL_MAX = 300;
/** Only http(s) — a `javascript:` or `data:` base must never reach a redirect. */
const HTTP_URL = /^https?:\/\/[^\s]+$/i;
/**
 * A BARE host — `digby.example.com`, `digby.example.com:8443/app` — with no
 * scheme. Letters / digits / dots / hyphens with a dot, or a loopback name
 * (`localhost`, `127.0.0.1`, `[::1]`), an optional numeric port and an
 * optional path. Nothing with a `scheme:` shape matches (`javascript:alert(1)`
 * has a non-numeric "port"), and the path may carry no whitespace, `"`, `<` or
 * `>`, so reading the value as a URL can never turn markup into a link. The
 * port range (1–65535) is checked in bareHostOrigin.
 */
const BARE_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(\d{1,5}))?(?:\/[^\s"<>]*)?$/i;
/** Loopback bare hosts are served over plain http (nothing terminates TLS there). */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;

/** The origin for a bare-host value, or null when it is not one: https, except
 *  a loopback host (http); a port outside 1–65535 is not a host. */
function bareHostOrigin(value: string): string | null {
  const m = BARE_HOST.exec(value);
  if (!m) return null;
  if (m[2] !== undefined) {
    const port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return `${LOOPBACK_HOST.test(m[1]) ? 'http' : 'https'}://${value}`;
}

const pick = (env: IdentityEnv, key: string): string => {
  const v = env[key];
  return typeof v === 'string' ? v.trim() : '';
};

/**
 * The public origin browsers use for THIS instance, trailing slash stripped.
 *
 * Order — deliberately `FRONTEND_URL` first: that is the rule every call site
 * this replaces already used (its FIRST comma-separated entry), so an instance
 * that sets FRONTEND_URL resolves exactly as before. `SELFHOST_PUBLIC_URL` is
 * the canonical self-host key (selfhost.env.example; the compose files feed it
 * INTO FRONTEND_URL), read second so an instance that sets only it still
 * resolves. A value written as a bare host (`digby.example.com`, no scheme)
 * is read as `https://digby.example.com` — an operator who typed the host
 * meant their public origin, and silently answering with localhost instead
 * broke every OAuth redirect and share link on that instance. A loopback bare
 * host (`localhost:8080`, `127.0.0.1:8080`, `[::1]:8080`) is read as http.
 * Any other invalid value falls through to the next.
 */
export function publicBaseUrl(env: IdentityEnv = process.env): string {
  const candidates = [pick(env, 'FRONTEND_URL').split(',')[0].trim(), pick(env, 'SELFHOST_PUBLIC_URL')];
  for (const raw of candidates) {
    if (!raw || raw.length > URL_MAX) continue;
    const stripped = raw.replace(/\/+$/, '');
    if (HTTP_URL.test(stripped)) return stripped;
    const bare = bareHostOrigin(stripped);
    if (bare) return bare;
  }
  return DEFAULT_PUBLIC_BASE_URL;
}

/**
 * The host this instance is reachable at — no scheme, PORT STRIPPED (an email
 * domain or a git address can never carry `host:port`). Null when the origin
 * cannot be parsed.
 */
export function publicHost(env: IdentityEnv = process.env): string | null {
  try {
    return new URL(publicBaseUrl(env)).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Git author/committer identity for agent-made commits. */
export interface GitIdentity { name: string; email: string }

/**
 * The identity agent commits are authored with: the product name and a
 * `noreply@<instance-host>` address derived from the instance's own public
 * origin. Never a real mailbox and never another party's domain — a commit
 * made on an operator's instance is attributed to that instance.
 *
 * The host comes from URL parsing (no whitespace, no newline), so the address
 * is always safe to pass as `git -c user.email=…`. A bracketed IPv6 host is
 * not a valid address domain and falls back to `localhost`.
 */
export function gitIdentity(env: IdentityEnv = process.env): GitIdentity {
  const host = publicHost(env);
  const domain = host && /^[a-z0-9.-]+$/.test(host) ? host : 'localhost';
  return { name: DEFAULT_GIT_AUTHOR_NAME, email: `${GIT_AUTHOR_LOCAL_PART}@${domain}` };
}

/**
 * The `git -c user.name=… -c user.email=…` arguments for one-off commits —
 * the pair must always be applied together or a commit inherits half of some
 * other identity.
 */
export function gitIdentityArgs(env: IdentityEnv = process.env): string[] {
  const id = gitIdentity(env);
  return ['-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`];
}

/** True when DIGBY_INSTANCE names anything other than production (instance-targets' rule). */
export function isSelfHosted(env: IdentityEnv = process.env): boolean {
  return !isProdInstance(env as NodeJS.ProcessEnv);
}

/**
 * True only when DIGBY_INSTANCE is EXPLICITLY the production value ('prod',
 * case / whitespace tolerant). Deliberately stricter than isProdInstance,
 * which also counts an UNSET DIGBY_INSTANCE as production (the backward-
 * compatible default its callers rely on): a from-source or custom deployment
 * that simply never set the variable must not inherit a production-only grant
 * such as the shipped debug-view allowlist.
 */
export function isDeclaredProdInstance(env: IdentityEnv = process.env): boolean {
  return String(env[DIGBY_INSTANCE_ENV] ?? '').trim().toLowerCase() === PROD_INSTANCE;
}

/** Rewrite the platform-identity host phrase on self-hosted instances with a non-loopback public host. */
export function localizeIdentityHost(block: string, env: IdentityEnv = process.env): string {
  if (!isSelfHosted(env) && !env.SELFHOST_PUBLIC_URL) return block;
  const host = publicHost(env);
  if (!host || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) || host === 'digby.ai') return block;
  return block.replace(/\b(an|the) AI assistant at digby\.ai\b/g, `$1 AI assistant at ${host}`);
}

/** Domains reserved against self-service registration (default host + this instance's public hostname). */
export function reservedSignupDomains(env: IdentityEnv = process.env): string[] {
  const hosts = new Set<string>(['digby.ai']);
  if (isSelfHosted(env) || env.SELFHOST_PUBLIC_URL) {
    const raw = publicHost(env);
    const host = raw ? raw.replace(/:\d+$/, '').toLowerCase() : '';
    if (host && !/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(host)) {
      hosts.add(host);
    }
  }
  return [...hosts];
}
