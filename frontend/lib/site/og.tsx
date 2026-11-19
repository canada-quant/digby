import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';
import { DEFAULT_BRANDING, brandingFromEnv, siteUrlFromEnv } from '@/lib/branding';
import { isSelfHostedBuild } from '@/lib/site/instance';

/** The host line on a shipped-identity card — the operator's own host on a
 *  self-host (L2 decoupling, todo 3c01f38c), 'digby.ai' unset. Reads the LIVE
 *  env (siteUrlFromEnv) — a bare resolveSiteUrl() here silently returned the
 *  shipped default, so the OG card kept saying digby.ai on every self-host
 *  (review D1, 2026-11-11). */
function ogHost(): string {
  try { return new URL(siteUrlFromEnv()).host; } catch { return 'digby.ai'; }
}
export { ogHost };

/**
 * The social card renderer (2026-10-16 site review): one design for the
 * default card and every page's own card — the real propeller-hat logo (the
 * old card drew a top-hat emoji), the page's eyebrow and headline, and the
 * Canadian line. Rendered at build time (every caller is statically generated).
 */
export const OG_SIZE = { width: 1200, height: 630 };

/**
 * Inline the brand mark for the card. Shared branding core (todo d2d32b57):
 * an operator's mark is inlined when it is a file under public/; an asset
 * served from the operator directory (`/branding/asset/…`) is not readable
 * from disk here, so the shipped Digby mark is inlined instead — a card never
 * renders without a logo, and never fetches a URL at render time.
 */
function hatDataUrl(): string | null {
  const configured = brandingFromEnv().assets.logo;
  const local = configured.startsWith('/branding/') ? DEFAULT_BRANDING.assets.logo : configured;
  for (const candidate of [local, DEFAULT_BRANDING.assets.logo]) {
    try {
      return `data:image/png;base64,${readFileSync(join(process.cwd(), 'public', candidate)).toString('base64')}`;
    } catch {
      // try the next candidate; never fail a card over the logo
    }
  }
  return null;
}

/**
 * The residency line on the card. PURE and env-parameterized so a test can
 * execute BOTH halves instead of grepping source (same contract as legal.ts).
 *
 * L2/R2b (todo 3c01f38c): this footer asserted "Models on Canadian hardware ·
 * data stored in Canada" on EVERY card, including a self-host's. Those facts
 * describe OUR production topology (content.ts CLAIMS DISCIPLINE); they are
 * false about a stranger's server, so a self-host would publish a claim about
 * infrastructure it does not own — and the card is the most-shared surface the
 * product has. Production keeps the exact shipped string, byte-for-byte.
 */
export function ogFooter(env: Record<string, string | undefined> = process.env): string {
  if (!isSelfHostedBuild(env)) return CLOUD_OG_FOOTER;
  return SELFHOST_OG_FOOTER;
}

/**
 * Which footer text a card actually renders. This is the WIRING seam: the
 * decision lives here, not inline in the renderer, so it can be pinned by a
 * test without executing ImageResponse (an earlier version left the wiring in
 * `renderOg` untested, where deleting the gate broke nothing in the suite).
 */
export function cardFooterText(
  override: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  return override ?? ogFooter(env);
}

/** The shipped Cloud card footer — must stay byte-identical to today's copy. */
export const CLOUD_OG_FOOTER =
  'Models on Canadian hardware · data stored in Canada · answers double-checked';

/** A self-host makes NO residency AND NO capability claim: the operator's
 *  topology is unknown to us, and a single-model instance renders no check pill
 *  at all (docs/SELF_HOST.md § "A single-model instance gets no second
 *  opinion"), so "every answer double-checked" would be the same class of false
 *  claim this gate exists to remove. Deliberately says nothing falsifiable. */
export const SELFHOST_OG_FOOTER = 'Private AI you run yourself';

export function renderOg({ eyebrow, title, footer }: {
  eyebrow?: string; title: string; footer?: string;
}) {
  const cardFooter = cardFooterText(footer);
  const hat = hatDataUrl();
  const size = title.length > 60 ? 60 : title.length > 36 ? 70 : 82;
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '64px 80px', background: '#171717', color: '#fafafa' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 18, fontSize: 40 }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- ImageResponse renders plain <img> */}
          {hat ? <img src={hat} width={60} height={60} alt="" /> : null}
          <span>{brandingFromEnv().name}</span>
          {eyebrow ? <span style={{ marginLeft: 18, fontSize: 22, letterSpacing: 2, color: '#a3a3a3', textTransform: 'uppercase' }}>{eyebrow}</span> : null}
        </div>
        <div style={{ display: 'flex', fontSize: size, lineHeight: 1.05, letterSpacing: -1.5, maxWidth: 1040 }}>{title}</div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', fontSize: 26, color: '#a3a3a3' }}>
          <span style={{ maxWidth: 820 }}>{cardFooter}</span>
          <span style={{ color: '#fafafa' }}>{brandingFromEnv().isDefault ? ogHost() : brandingFromEnv().name}</span>
        </div>
      </div>
    ),
    OG_SIZE,
  );
}
