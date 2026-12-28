/**
 * Safe remote `SKILL.md` URL importer (agentskills.io, GitHub, raw GitHub, Gist).
 *
 * Security invariants (fail-closed):
 *  - HTTPS only; rejects credentials in URL, IP literals, loopback/private/link-local/
 *    Tailscale-CGNAT hostnames, and any host outside the allowlist.
 *  - Follows at most 3 redirects manually, re-validating EVERY redirect hop against
 *    the same HTTPS + host allowlist rules (blocks open-redirect SSRF).
 *  - Hard 64 KB UTF-8 body cap (`SKILL_LIMITS.fileMaxBytes`) and 10s request timeout.
 *  - Parses through `parseSkillMd` (strict YAML front-matter; `allowed-tools` ignored)
 *    and scans through `scanSkill` (blocks secrets & hidden bidi/tag unicode).
 *  - Pure leaf: zero database or Redis imports.
 */

import { AppError } from '../../../middleware/app-error';
import { parseSkillMd, SKILL_LIMITS, utf8Bytes, type ParsedSkill } from './skill-md';
import { scanSkill, type ScanResult } from './skill-scan';
import { SkillScanError, blockedMessage, scanResultDto } from './skill-scan-records';

export const DEFAULT_SKILL_IMPORT_HOSTS: readonly string[] = Object.freeze([
  'agentskills.io',
  'www.agentskills.io',
  'raw.githubusercontent.com',
  'github.com',
  'gist.githubusercontent.com',
]);

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10_000;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** True when a host looks like an IP literal or local/private hostname. */
export function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  // Reject IPv4 and IPv6 literals outright (allowlist requires DNS hostnames).
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (h.includes(':') || h.startsWith('[') || h.endsWith(']')) return true;
  return !HOSTNAME_RE.test(h);
}

/** Allowed HTTPS hostnames: built-in defaults plus optional `SKILL_URL_IMPORT_EXTRA_HOSTS`. */
export function allowedSkillImportHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>(DEFAULT_SKILL_IMPORT_HOSTS);
  const extra = String(env.SKILL_URL_IMPORT_EXTRA_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/\.$/, ''))
    .filter((h) => h && !isBlockedHost(h));
  for (const h of extra) out.add(h);
  return out;
}

export interface ResolvedSkillUrl {
  sourceUrl: string;
  resolvedUrl: string;
}

/**
 * Validate and normalize a remote `SKILL.md` URL (supports `agentskills.io`,
 * `github.com/<owner>/<repo>/blob/<ref>/.../SKILL.md` → `raw.githubusercontent.com`,
 * and direct `raw.githubusercontent.com` / `gist.githubusercontent.com` URLs).
 */
export function resolveSkillImportUrl(
  rawInput: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSkillUrl {
  let trimmed = String(rawInput ?? '').trim();
  if (!trimmed || trimmed.length > 1024) {
    throw new AppError(400, 'Provide a valid HTTPS URL to a SKILL.md file.');
  }
  if (/[\u0000-\u001f\s]/.test(trimmed)) {
    throw new AppError(400, 'Skill URL must not contain whitespace or control characters.');
  }
  // Reject traversal segments BEFORE new URL() collapses dot-segments.
  if (/(?:\/|\\|%2f|%5c)\.\.?(?:\/|\\|%2f|%5c|$)/i.test(trimmed)) {
    throw new AppError(400, 'Skill URL path must not contain traversal segments.');
  }
  // Allow convenient `agentskills.io/...` shorthand without scheme.
  if (/^(?:www\.)?agentskills\.io\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError(400, 'Invalid skill URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError(400, 'Skill URL must use HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new AppError(400, 'Skill URL must not include embedded credentials.');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new AppError(400, 'Skill URL must use the default HTTPS port.');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const allowed = allowedSkillImportHosts(env);
  if (isBlockedHost(host) || !allowed.has(host)) {
    throw new AppError(
      400,
      `Host "${host}" is not allowed for SKILL.md URL imports. Allowed hosts: ${[...allowed].join(', ')}.`,
    );
  }

  // Reject path traversal segments before or after percent-decoding.
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new AppError(400, 'Skill URL contains invalid percent-encoding.');
  }
  if (decodedPath.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new AppError(400, 'Skill URL path must not contain traversal segments.');
  }

  let resolved = parsed.toString();

  // Rewrite GitHub blob URLs to raw.githubusercontent.com so the raw Markdown is fetched.
  if (host === 'github.com') {
    const m = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/blob\/([^/]+)\/(.+)$/.exec(parsed.pathname);
    if (!m) {
      throw new AppError(
        400,
        'GitHub skill URLs must point to a file blob (https://github.com/<owner>/<repo>/blob/<ref>/.../SKILL.md).',
      );
    }
    const [, owner, repo, ref, relPath] = m;
    if (!/\.md$/i.test(relPath)) {
      throw new AppError(400, 'GitHub skill URL must point to a Markdown file (SKILL.md).');
    }
    resolved = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${relPath}`;
  } else if (host === 'agentskills.io' || host === 'www.agentskills.io') {
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/') {
      throw new AppError(400, 'Specify a skill path on agentskills.io (for example https://agentskills.io/skills/<name>/SKILL.md).');
    }
    if (!/\.md$/i.test(cleanPath)) {
      const u = new URL(parsed.toString());
      u.pathname = `${cleanPath}/SKILL.md`;
      u.search = '';
      u.hash = '';
      resolved = u.toString();
    }
  } else if (!/\.md$/i.test(parsed.pathname) && !parsed.pathname.includes('/raw/')) {
    throw new AppError(400, 'Skill URL must point to a Markdown (.md / SKILL.md) file.');
  }

  return { sourceUrl: parsed.toString(), resolvedUrl: resolved };
}

export interface FetchedRemoteSkill {
  sourceUrl: string;
  resolvedUrl: string;
  content: string;
  parsed: ParsedSkill;
  scan: ScanResult;
}

/**
 * Fetch a remote `SKILL.md` from an allowlisted HTTPS source, enforce byte caps
 * and allowlisted redirects, parse front-matter, and scan for secrets/abuse.
 */
export async function fetchAndVerifySkillFromUrl(
  rawUrl: string,
  opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<FetchedRemoteSkill> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetch ?? fetch;
  const allowed = allowedSkillImportHosts(env);
  const { sourceUrl, resolvedUrl } = resolveSkillImportUrl(rawUrl, env);

  let currentUrl = resolvedUrl;
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          accept: 'text/markdown, text/plain;q=0.9, */*;q=0.1',
          'user-agent': 'digby-skill-import/1',
        },
        signal: controller.signal,
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new AppError(504, 'Timed out fetching remote SKILL.md.');
      }
      throw new AppError(502, `Could not fetch remote SKILL.md: ${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop === MAX_REDIRECTS) {
        throw new AppError(400, 'Too many redirects while fetching remote SKILL.md.');
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(loc, currentUrl);
      } catch {
        throw new AppError(400, 'Invalid redirect target while fetching remote SKILL.md.');
      }
      const nextHost = nextUrl.hostname.toLowerCase().replace(/\.$/, '');
      if (
        nextUrl.protocol !== 'https:' ||
        (nextUrl.port && nextUrl.port !== '443') ||
        nextUrl.username ||
        nextUrl.password ||
        isBlockedHost(nextHost) ||
        !allowed.has(nextHost)
      ) {
        throw new AppError(400, `Refused redirect to disallowed host "${nextHost}".`);
      }
      currentUrl = nextUrl.toString();
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    const code = res?.status ?? 502;
    throw new AppError(code === 404 ? 404 : 502, `Remote SKILL.md returned HTTP ${code}.`);
  }

  const contentLength = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > SKILL_LIMITS.fileMaxBytes) {
    throw new AppError(400, `Remote SKILL.md exceeds the ${Math.round(SKILL_LIMITS.fileMaxBytes / 1024)} KB limit.`);
  }

  let content: string;
  if (res.body && typeof (res.body as any).getReader === 'function') {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > SKILL_LIMITS.fileMaxBytes) {
          await reader.cancel().catch(() => {});
          throw new AppError(400, `Remote SKILL.md exceeds the ${Math.round(SKILL_LIMITS.fileMaxBytes / 1024)} KB limit.`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    content = new TextDecoder('utf-8').decode(merged);
  } else {
    content = await res.text();
  }
  if (utf8Bytes(content) > SKILL_LIMITS.fileMaxBytes) {
    throw new AppError(400, `Remote SKILL.md exceeds the ${Math.round(SKILL_LIMITS.fileMaxBytes / 1024)} KB limit.`);
  }
  if (content.includes('\u0000')) {
    throw new AppError(400, 'Remote SKILL.md contains invalid NUL bytes.');
  }

  const parsedResult = parseSkillMd(content);
  if (!parsedResult.ok) {
    throw new AppError(400, `Invalid SKILL.md: ${parsedResult.error}`);
  }

  const scan = scanSkill({
    name: parsedResult.skill.name,
    description: parsedResult.skill.description,
    body: parsedResult.skill.body,
  });
  if (scan.verdict === 'block') {
    throw new SkillScanError(scanResultDto(scan), blockedMessage(scan, 'The imported SKILL.md'));
  }

  return {
    sourceUrl,
    resolvedUrl: currentUrl,
    content,
    parsed: parsedResult.skill,
    scan,
  };
}
