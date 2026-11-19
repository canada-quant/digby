/**
 * Model profile — SOVEREIGN vs HOSTED (Gap-Closure Roadmap SEC-2).
 *
 * WHY THIS EXISTS
 *   Out of the box every model seat defaulted to a hosted vendor API (Moonshot,
 *   DeepSeek, Z.AI, Alibaba DashScope, TypeSafe) and many call sites fall back to
 *   those vendors silently when a self-hosted seat fails. A regulated buyer's
 *   third-party-risk review flags exactly that first. `MODEL_PROFILE=sovereign`
 *   makes the instance's model traffic stay on infrastructure the operator runs.
 *
 * WHAT `sovereign` DOES (all at process boot, before any module captures a key)
 *   1. Strips every hosted-vendor API key from process.env. Almost every
 *      built-in leg and fallback checks its key first, so they all become
 *      "not configured" instead of reaching the vendor.
 *   2. Installs an egress guard on Node's http/https request functions and on
 *      global fetch that REFUSES any request to a known hosted model API host.
 *      That closes the paths that do not check a key (a keyless POST to a
 *      built-in URL, a fallback chain that appends a vendor leg) — whatever the
 *      call site, the request never leaves the box.
 *   3. Seat defaults follow the env-defined self-hosted endpoint (see
 *      sovereign-endpoint.ts) instead of vendor built-ins.
 *
 *   SCOPE: the guard is defence in depth INSIDE the Node processes (backend,
 *   worker, relay, CLI scripts). It is a hostname denylist, so a relay or an IP
 *   literal that forwards to a vendor is not recognised, and the separate
 *   containers (coding sandboxes, MCP sidecars, browser service) are not
 *   covered. The hard boundary is network egress control — the air-gap
 *   compose's internal network, the Helm chart's default-deny NetworkPolicy, or
 *   a host firewall. docs/SELF_HOST.md says so.
 *
 *   Everything that is NOT a hosted model API is untouched: GitHub, Google
 *   Workspace connectors, user MCP servers, search providers, the operator's own
 *   endpoints. A specific host can be let through with
 *   SOVEREIGN_EGRESS_ALLOW_HOSTS (comma-separated hostnames).
 *
 * `hosted` (the default when MODEL_PROFILE is unset, so an existing install
 * upgrades without behaviour change) leaves everything exactly as before. New
 * installs get `sovereign` from selfhost.env.example and the installers.
 */
import http from 'http';
import https from 'https';

export type ModelProfile = 'sovereign' | 'hosted';

/** The env vars that hold a hosted model vendor's credential. Stripped in sovereign mode. */
export const HOSTED_VENDOR_KEY_ENVS: readonly string[] = [
  'MOONSHOT_API_KEY',
  'DEEPSEEK_API_KEY',
  'ZAI_API_KEY',
  'ZHIPU_API_KEY',
  'DASHSCOPE_API_KEY',
  'TYPESAFE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'XAI_API_KEY',
  'XAI_GROK_API_KEY',
  'GOOGLE_GEMINI_API_KEY',
  'COHERE_API_KEY',
];

/**
 * Hosted model API hosts — the vendor apex or any subdomain, anchored on a label
 * boundary so `notdeepseek.com` never matches. Kept to MODEL vendors: general
 * cloud hosts (googleapis.com as a whole, amazonaws.com) are deliberately not
 * listed because connectors legitimately use them.
 */
export const HOSTED_MODEL_HOST_PATTERNS: readonly RegExp[] = [
  // The built-in vendors Digby ships defaults for.
  /(^|\.)moonshot\.ai$/,
  /(^|\.)moonshot\.cn$/,
  /(^|\.)deepseek\.com$/,
  /(^|\.)z\.ai$/,
  /(^|\.)bigmodel\.cn$/,
  /(^|\.)aliyuncs\.com$/, // dashscope(-intl).aliyuncs.com and its result CDN
  /(^|\.)typesafe\.ai$/,
  // Frontier vendors (same list as provider-class FRONTIER_HOST_PATTERNS).
  /(^|\.)anthropic\.com$/,
  /(^|\.)openai\.com$/,
  /(^|\.)openai\.azure\.com$/,
  /^generativelanguage\.googleapis\.com$/,
  /(^|[.-])aiplatform\.googleapis\.com$/,
  /(^|\.)x\.ai$/,
  // Other hosted inference APIs an operator might paste in by habit.
  /(^|\.)mistral\.ai$/,
  /(^|\.)cohere\.(ai|com)$/,
  /(^|\.)groq\.com$/,
  /(^|\.)together\.(ai|xyz)$/,
  /(^|\.)fireworks\.ai$/,
  /(^|\.)openrouter\.ai$/,
  /(^|\.)perplexity\.ai$/,
  /(^|\.)minimax(i)?\.(io|com|chat)$/,
  /(^|\.)siliconflow\.(cn|com)$/,
  /(^|\.)volces\.com$/,
  // Alternate vendor domains and more hosted inference / speech APIs (review 2026-11-19).
  /(^|\.)kimi\.(ai|com)$/,
  /(^|\.)deepseek\.ai$/,
  /(^|\.)zhipuai\.cn$/,
  /(^|\.)cognitiveservices\.azure\.com$/,
  /(^|\.)inference\.ai\.azure\.com$/,
  /(^|\.)services\.ai\.azure\.com$/,
  /^bedrock-runtime(-fips)?\.[a-z0-9-]+\.amazonaws\.com$/,
  /^(api-inference|router)\.huggingface\.co$/,
  /(^|\.)replicate\.(com|delivery)$/,
  /(^|\.)deepinfra\.com$/,
  /(^|\.)cerebras\.ai$/,
  /(^|\.)sambanova\.ai$/,
  /^integrate\.api\.nvidia\.com$/,
  /(^|\.)ai21\.com$/,
  /(^|\.)voyageai\.com$/,
  /(^|\.)jina\.ai$/,
  /(^|\.)elevenlabs\.io$/,
  /(^|\.)deepgram\.com$/,
  /(^|\.)assemblyai\.com$/,
  /(^|\.)baidubce\.com$/,
  /(^|\.)hunyuan\.tencentcloudapi\.com$/,
  /(^|\.)stepfun\.com$/,
  /(^|\.)lingyiwanwu\.com$/,
  /(^|\.)baichuan-ai\.com$/,
];

export function modelProfile(env: NodeJS.ProcessEnv = process.env): ModelProfile {
  const v = String(env.MODEL_PROFILE ?? '').trim().toLowerCase();
  return v === 'sovereign' ? 'sovereign' : 'hosted';
}

export function isSovereignProfile(env: NodeJS.ProcessEnv = process.env): boolean {
  return modelProfile(env) === 'sovereign';
}

function normalizeHost(raw: string): string {
  let h = String(raw || '').trim().toLowerCase();
  if (h.startsWith('[')) return h; // IPv6 literal — never a vendor hostname
  if ((h.match(/:/g) || []).length > 1) return h; // bare IPv6 literal (no port to strip)
  const colon = h.lastIndexOf(':');
  if (colon > -1) h = h.slice(0, colon);
  return h.replace(/\.$/, '');
}

/** Hostnames the operator explicitly allows through the guard (SOVEREIGN_EGRESS_ALLOW_HOSTS). */
export function sovereignAllowedHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    String(env.SOVEREIGN_EGRESS_ALLOW_HOSTS ?? '')
      .split(',')
      .map(s => normalizeHost(s))
      .filter(Boolean),
  );
}

/** True when `host` is a hosted model API (port and trailing dot ignored, case-insensitive). */
export function isHostedModelHost(host: string): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  return HOSTED_MODEL_HOST_PATTERNS.some(re => re.test(h));
}

/**
 * True when a request to `host` stays on infrastructure the operator runs, by
 * the egress guard's own rule: the host is not a hosted model API
 * (isHostedModelHost), or the operator allowed it explicitly with
 * SOVEREIGN_EGRESS_ALLOW_HOSTS (the guard's one exception). Unlike the guard
 * this answer does not depend on MODEL_PROFILE — ghost-mode speech (speech.ts)
 * asks it on every profile. An empty or unparsable host is never self-hosted.
 */
export function isSelfHostedModelHost(host: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  return !isHostedModelHost(h) || sovereignAllowedHosts(env).has(h);
}

export class SovereignEgressRefusedError extends Error {
  readonly code = 'SOVEREIGN_EGRESS_REFUSED';
  constructor(readonly host: string) {
    super(
      `MODEL_PROFILE=sovereign refused an outbound request to the hosted model API "${host}". ` +
        'Assign this seat to a self-hosted endpoint (Account → Admin → Model endpoints), ' +
        'or allow the host explicitly with SOVEREIGN_EGRESS_ALLOW_HOSTS.',
    );
    this.name = 'SovereignEgressRefusedError';
  }
}

/** Throws SovereignEgressRefusedError when a request to `host` must not leave the box. */
export function assertEgressAllowed(host: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!isSovereignProfile(env)) return;
  const h = normalizeHost(host);
  if (!isHostedModelHost(h)) return;
  if (sovereignAllowedHosts(env).has(h)) return;
  throw new SovereignEgressRefusedError(h);
}

/** Pull the destination hostname out of http(s).request's overloaded arguments. */
export function hostFromRequestArgs(args: unknown[]): string {
  const [a, b] = args as [any, any];
  const fromOptions = (o: any): string => {
    if (!o || typeof o !== 'object') return '';
    return String(o.hostname || o.host || '');
  };
  if (typeof a === 'string') {
    try { return new URL(a).hostname; } catch { return fromOptions(b); }
  }
  if (a instanceof URL) return a.hostname;
  return fromOptions(a) || fromOptions(b);
}

function hostFromFetchInput(input: unknown): string {
  try {
    if (typeof input === 'string') return new URL(input).hostname;
    if (input instanceof URL) return input.hostname;
    const url = (input as any)?.url;
    if (typeof url === 'string') return new URL(url).hostname;
    // fetch() stringifies any other input — parse it the same way.
    if (input !== null && input !== undefined) return new URL(String(input)).hostname;
  } catch { /* unparsable → let the real fetch report it */ }
  return '';
}

const GUARD_MARK = Symbol.for('digby.sovereignEgressGuard');

/**
 * Install the egress guard (idempotent). The guard reads the profile on every
 * call, so it is inert while MODEL_PROFILE is not `sovereign`.
 */
export function installSovereignEgressGuard(onRefuse?: (host: string) => void): void {
  const wrap = (mod: typeof http | typeof https, fn: 'request' | 'get') => {
    const original = (mod as any)[fn];
    if (!original || original[GUARD_MARK]) return;
    const guarded = function (this: unknown, ...args: unknown[]) {
      const host = hostFromRequestArgs(args);
      try {
        assertEgressAllowed(host);
      } catch (err) {
        onRefuse?.(normalizeHost(host));
        throw err;
      }
      return original.apply(this, args);
    };
    (guarded as any)[GUARD_MARK] = true;
    (mod as any)[fn] = guarded;
  };
  wrap(http, 'request');
  wrap(http, 'get');
  wrap(https, 'request');
  wrap(https, 'get');

  const g = globalThis as any;
  if (typeof g.fetch === 'function' && !g.fetch[GUARD_MARK]) {
    const originalFetch = g.fetch;
    const guardedFetch = function (this: unknown, input: unknown, init?: unknown) {
      const host = hostFromFetchInput(input);
      try {
        assertEgressAllowed(host);
      } catch (err) {
        onRefuse?.(normalizeHost(host));
        return Promise.reject(err);
      }
      return originalFetch.call(this, input, init);
    };
    (guardedFetch as any)[GUARD_MARK] = true;
    g.fetch = guardedFetch;
  }
}

export interface ModelProfileBootResult {
  profile: ModelProfile;
  /** Names (never values) of the vendor key env vars that were removed. */
  strippedKeys: string[];
  guardInstalled: boolean;
}

/**
 * Apply the profile at process boot. MUST run before any module that reads a
 * vendor key at load time (utility-llm, rag.service, moonshot.integration) —
 * hence config/model-profile-boot.ts, imported first by every entrypoint.
 */
export function applyModelProfileAtBoot(
  env: NodeJS.ProcessEnv = process.env,
  log: (msg: string) => void = msg => process.stdout.write(`${msg}\n`),
): ModelProfileBootResult {
  const profile = modelProfile(env);
  if (profile !== 'sovereign') {
    return { profile, strippedKeys: [], guardInstalled: false };
  }
  const strippedKeys: string[] = [];
  for (const k of HOSTED_VENDOR_KEY_ENVS) {
    if (env[k] !== undefined && String(env[k]).trim() !== '') strippedKeys.push(k);
    delete env[k];
  }
  const refusedOnce = new Set<string>();
  installSovereignEgressGuard(host => {
    if (refusedOnce.has(host)) return;
    refusedOnce.add(host);
    log(`[model-profile] sovereign: refused outbound model API request to ${host} (logged once per host)`);
  });
  log(
    `[model-profile] MODEL_PROFILE=sovereign — hosted vendor keys ${strippedKeys.length ? `removed: ${strippedKeys.join(', ')}` : 'not set'}; ` +
      'outbound requests to hosted model APIs are refused',
  );
  return { profile, strippedKeys, guardInstalled: true };
}
