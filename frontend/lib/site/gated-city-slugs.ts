/**
 * Request-time gate for the 30 generated city × sector pages.
 *
 * WHY (L2/R2–R7, review round 2). Those pages are statically prerendered
 * (`(site)/[slug]` is SSG with `dynamicParams = false`), so `sitePagesFor()`
 * bakes the BUILD-time DIGBY_INSTANCE into the HTML. That is correct for a
 * from-source build, which passes `--build-arg DIGBY_INSTANCE=selfhost`
 * (docker-compose.selfhost.yml frontend.build.args). It is NOT correct for a
 * published/airgap install: those pull a prebuilt image (built once, with no
 * instance arg) and set DIGBY_INSTANCE only as a runtime env.
 *
 * Measured on a prod-built image started with DIGBY_INSTANCE=selfhost:
 * `/ai-legal-victoria` returned 200 and still served "AWS Canada Central" — the
 * gate was inert on the install path `install.sh` actually produces. So the
 * static surface is also enforced per-request in frontend/proxy.ts, the one
 * seam that reads runtime env for a prerendered route.
 *
 * A PATTERN, NOT A SLUG LIST: middleware must stay small, and a hand-copied
 * list rots the moment a market is added (the first draft of this file was
 * hand-written and did not match the generated set). `gated-city-slugs.test.ts`
 * pins this regex to `cityPages()` exactly — it must match every generated
 * city slug and NO core page — so a new market fails a test instead of silently
 * staying published.
 */

/**
 * City pages are `ai-<vertical>-<city>` for the three verticals with a
 * provincial regulatory hook. Core pages that share the `ai-` prefix
 * (`ai-coding-agent`, `ai-for-business`, `ai-for-legal-teams`, …) do not have
 * one of these three vertical tokens, which the drift test enforces.
 */
export const GATED_CITY_PAGE_RE = /^\/ai-(?:legal|healthcare|public-sector)-[a-z][a-z-]*$/;

/** True when `pathname` names a generated city page this build may not serve. */
export function isGatedCityPath(pathname: string): boolean {
  return GATED_CITY_PAGE_RE.test(pathname);
}