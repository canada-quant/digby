/**
 * Sovereign Strict Mode (`SOVEREIGN_STRICT_MODE=1`) — zero external vendor
 * inference egress across every model, embedding, rerank, speech, image,
 * video, decision-gate, and frontier-provider seam.
 *
 * Pure ZERO-DEPENDENCY leaf (no DB, no config/env, no logger at import time —
 * safe for keyless Jest suites and low-level modules like `coding-model.ts`,
 * `utility-llm.ts`, and `serving-plans-hook.ts`).
 *
 * Contract when `SOVEREIGN_STRICT_MODE=1` (also `true` / `yes` / `on`):
 *  1. Built-in external provider env keys (`ZAI_API_KEY`, `DEEPSEEK_API_KEY`,
 *     `MOONSHOT_API_KEY`, `DASHSCOPE_API_KEY`, `TYPESAFE_API_KEY`,
 *     `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_GEMINI_API_KEY`,
 *     `XAI_GROK_API_KEY`) read as absent — even when present in `process.env`.
 *  2. Fallback chains omit built-in external vendor legs, and Serving Plans
 *     never redirect traffic onto external vendor plan or pay-as-you-go hosts.
 *  3. Any registered custom endpoint pointing to a known public third-party
 *     AI vendor host (DashScope, Z.AI, DeepSeek, Moonshot/Kimi, TypeSafe,
 *     OpenAI, Anthropic, Google Gemini/Vertex, xAI, OpenRouter, Groq,
 *     Together, Fireworks, Mistral, Cohere, Perplexity) is treated as
 *     unresolvable and hard-blocked at the HTTP transport boundary.
 *  4. Sovereign endpoints — operator-hosted gateways (e.g. `https://models.example.internal/v1`,
 *     private domains), Tailscale/RFC6598 CGNAT (`100.64.0.0/10`), RFC1918 LAN,
 *     Docker service names, and localhost — continue serving normally.
 *
 * When `SOVEREIGN_STRICT_MODE` is unset or falsy, every helper is a pass-through
 * so default production and self-hosted behavior stays byte-identical.
 */

export const SOVEREIGN_STRICT_ENV = 'SOVEREIGN_STRICT_MODE' as const;
export const SOVEREIGN_STRICT_REFUSAL_CODE = 'SOVEREIGN_STRICT_BLOCKED' as const;

/** Known public third-party AI vendor API host suffixes hard-blocked under strict mode. */
const EXTERNAL_THIRD_PARTY_VENDOR_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)dashscope(?:-intl)?\.aliyuncs\.com$/i,
  /(?:^|\.)maas\.aliyuncs\.com$/i,
  /(?:^|\.)z\.ai$/i,
  /(?:^|\.)bigmodel\.cn$/i,
  /(?:^|\.)deepseek\.com$/i,
  /(?:^|\.)moonshot\.ai$/i,
  /(?:^|\.)moonshot\.cn$/i,
  /(?:^|\.)kimi\.com$/i,
  /(?:^|\.)typesafe\.ai$/i,
  /(?:^|\.)openai\.com$/i,
  /(?:^|\.)anthropic\.com$/i,
  /^generativelanguage\.googleapis\.com$/i,
  /(?:^|\.)aiplatform\.googleapis\.com$/i,
  /(?:^|\.)x\.ai$/i,
  /(?:^|\.)openrouter\.ai$/i,
  /(?:^|\.)groq\.com$/i,
  /(?:^|\.)together\.xyz$/i,
  /(?:^|\.)fireworks\.ai$/i,
  /(?:^|\.)mistral\.ai$/i,
  /(?:^|\.)cohere\.com$/i,
  /(?:^|\.)cohere\.ai$/i,
  /(?:^|\.)perplexity\.ai$/i,
  /(?:^|\.)openai\.azure\.com$/i,
  /(?:^|\.)services\.ai\.azure\.com$/i,
  /(?:^|\.)cognitiveservices\.azure\.com$/i,
  /(?:^|\.)bedrock(?:-runtime)?\.[a-z0-9-]+\.amazonaws\.com$/i,
];

/** True when `SOVEREIGN_STRICT_MODE` is armed (`1`, `true`, `yes`, or `on`). */
export function sovereignStrictMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env[SOVEREIGN_STRICT_ENV] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * Read an external built-in vendor API key from `env`, returning `undefined`
 * whenever `SOVEREIGN_STRICT_MODE` is active so built-in vendor legs never fire.
 */
export function externalProviderEnvKey(
  keyName: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (sovereignStrictMode(env)) return undefined;
  const val = env[keyName];
  return typeof val === 'string' && val.trim().length > 0 ? val : undefined;
}

/** Extract a normalized lowercase hostname from a URL string, or `''` on invalid input. */
export function urlHostname(rawUrl: string | undefined | null): string {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  try {
    return new URL(s).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return '';
  }
}

/**
 * True when `rawUrl` targets a known public third-party AI vendor API host.
 * Sovereign operator domains, private DNS, localhost, RFC1918, and RFC6598
 * CGNAT/tailnet hosts return `false`.
 */
export function isExternalThirdPartyVendorUrl(rawUrl: string | undefined | null): boolean {
  const host = urlHostname(rawUrl);
  if (!host) return false;
  return EXTERNAL_THIRD_PARTY_VENDOR_HOST_PATTERNS.some((re) => re.test(host));
}

export function sovereignStrictRefusalMessage(surface: string, detail?: string): string {
  const suffix = detail ? ` (${detail})` : '';
  return `Blocked by ${SOVEREIGN_STRICT_ENV}=1 on ${surface}${suffix}: external third-party AI provider egress is disabled on this instance — configure a sovereign custom endpoint under Account → Admin → Endpoints → Model roles.`;
}

/** Typed transport-boundary error thrown if an external vendor call is attempted under strict mode. */
export class SovereignStrictError extends Error {
  readonly code = SOVEREIGN_STRICT_REFUSAL_CODE;
  readonly surface: string;
  readonly target?: string;

  constructor(surface: string, target?: string) {
    super(sovereignStrictRefusalMessage(surface, target));
    this.name = 'SovereignStrictError';
    this.surface = surface;
    this.target = target;
  }
}

/**
 * Transport defense-in-depth guard: throws `SovereignStrictError` before an
 * outbound HTTP call if `SOVEREIGN_STRICT_MODE=1` is active and `url` points
 * to a public third-party AI vendor host.
 */
export function assertSovereignUrlAllowed(
  url: string | undefined | null,
  surface: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!sovereignStrictMode(env)) return;
  if (isExternalThirdPartyVendorUrl(url)) {
    throw new SovereignStrictError(surface, urlHostname(url) || String(url ?? ''));
  }
}

/**
 * Transport defense-in-depth guard for `ProviderConfig`-shaped callers: under
 * `SOVEREIGN_STRICT_MODE=1`, blocks both built-in vendor providers (anything
 * not marked `(custom endpoint)`) and any custom endpoint pointing at a known
 * public third-party AI vendor host.
 */
export function assertSovereignProviderAllowed(
  provider: { url?: string; label?: string; model?: string },
  surface: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!sovereignStrictMode(env)) return;
  const label = String(provider?.label ?? '');
  const isCustom = label.endsWith('(custom endpoint)');
  if (!isCustom) {
    throw new SovereignStrictError(surface, `built-in provider ${provider?.model || label || 'unknown'}`);
  }
  assertSovereignUrlAllowed(provider?.url, surface, env);
}
