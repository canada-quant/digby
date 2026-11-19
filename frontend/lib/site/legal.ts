/**
 * Legal-page operator identity — WHO operates the instance serving /privacy and
 * /terms, and where a reader writes to.
 *
 * Self-Hosted release audit §1 (todo 3c01f38c, L2 R2–R7): both legal pages
 * hardcoded "Digby ('we','our','or','us') operates the digby.ai platform" and a
 * `mailto:digby@digby.ai` contact. On a self-host BOTH are false statements to
 * the reader: the operator is whoever runs that server, and that mailbox
 * belongs to us, not to them.
 *
 * Contract (pinned by selfhost-decoupling.l2r2.test.ts):
 *  - PURE. The env map is always a parameter — no module-level process.env
 *    read — so a test can execute BOTH halves instead of grepping source.
 *  - Production is the floor: `isSelfHosted` false ⇒ every field is exactly
 *    today's value, and the two sentences are byte-identical to the shipped
 *    copy. The Cloud pages cannot drift by refactor.
 *  - A self-host names the operator's own brand/host, and yields
 *    `contactEmail: null` when no operator address is configured — the page
 *    then omits the mailto instead of mailing a third party.
 *  - Digby is still named as the SOFTWARE. The AGPL requires the attribution,
 *    and the operator's users must be able to find the upstream project; what
 *    changes is only the claim about who RUNS this instance.
 *
 * ⚠ SAFETY NET (review round 2, defect D1). These routes are `force-dynamic`
 * because a published/airgap install can only correct them at request time. The
 * consequence is that the operator NAME must not silently fall back to the
 * shipped "Digby" default when no brand is configured — that renders
 * "Digby … operates this instance", i.e. the very false claim this file exists
 * to remove. So a self-host with no `DIGBY_BRAND_NAME` gets NEUTRAL, explicitly
 * non-Digby wording instead of the default name. A named brand still wins.
 */

import { brandingFromEnv, resolveSiteUrl } from '@/lib/branding';
import { isSelfHostedBuild } from '@/lib/site/instance';

export type LegalEnv = Record<string, string | undefined>;

export interface LegalOperator {
  /** True when this build carries a self-host signal (DIGBY_INSTANCE non-prod). */
  isSelfHosted: boolean;
  /**
   * The company operating THIS instance as the reader should see it. On a
   * self-host with no configured brand this is the neutral
   * "the operator of this instance" — never "Digby".
   */
  operatorName: string;
  /** The host the reader is on, without scheme — null when a self-host has no public origin (Cloud: "digby.ai"). */
  host: string | null;
  /** Where privacy/terms questions go — null when a self-host configured none. */
  contactEmail: string | null;
  /** The software's own name — still "Digby" everywhere (AGPL attribution). */
  softwareName: string;
  /** Privacy §1 sentence. */
  operatorSentence(): string;
  /** Terms §1 sentence. */
  termsSentence(): string;
}

/** The shipped Cloud identity — every default below. */
export const CLOUD_OPERATOR_NAME = 'Digby';
export const CLOUD_HOST = 'digby.ai';
export const CLOUD_CONTACT_EMAIL = 'digby@digby.ai';
export const SOFTWARE_NAME = 'Digby';

/** Longest host rendered in the legal sentences; beyond it we say "this instance". */
const HOST_DISPLAY_MAX = 120;

/** Shown when a self-host configured no brand: honest, and never "Digby". */
export const NEUTRAL_OPERATOR_NAME = 'The operator of this instance';

/**
 * Host without scheme, from a resolved origin. Falls back to the Cloud host.
 *
 * On a self-host we do NOT render a loopback origin back at the reader
 * (finding 5, L2/R2 review): `SELFHOST_PUBLIC_URL` defaults to
 * `http://localhost:8080`, and a sentence like "operates the localhost:8080
 * platform" is its own false claim — the operator's readers are not on
 * localhost. So `null` here means "use the host-free phrasing".
 */
function hostOf(origin: string): string | null {
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return null;
  }
  if (!host) return null;
  // Loopback / unspecified / empty-ish — not a name a reader can reach.
  if (/^(localhost|127\.|0\.0\.0\.0|::1|\[::\]|\[::1\]|\[?0:0:)/.test(host)) return null;
  return host;
}

export function legalOperator(env: LegalEnv = process.env): LegalOperator {
  if (!isSelfHostedBuild(env)) {
    // Cloud: byte-identical to the shipped copy. Deliberately built from the
    // constants above so the two sentences cannot drift from today's text, and
    // asserted verbatim by the suite.
    return {
      isSelfHosted: false,
      operatorName: CLOUD_OPERATOR_NAME,
      host: CLOUD_HOST,
      contactEmail: CLOUD_CONTACT_EMAIL,
      softwareName: SOFTWARE_NAME,
      operatorSentence: () =>
        `${CLOUD_OPERATOR_NAME} ("we", "our", or "us") operates the ${CLOUD_HOST} platform. This Privacy Policy explains how we collect, use, and protect your personal information when you use our multi-model AI chat service.`,
      termsSentence: () =>
        `By accessing or using ${CLOUD_OPERATOR_NAME} at ${CLOUD_HOST} ("the Service"), you agree to be bound by these Terms of Service. If you do not agree to these terms, please do not use the Service.`,
    };
  }

  // Self-host: the operator is whoever runs this server. Only an EXPLICITLY
  // configured brand is used — falling back to brandingFromEnv()'s "Digby"
  // default here would restore the false claim (review defect D1).
  const configuredBrand = String(env.DIGBY_BRAND_NAME ?? '').trim();
  const named = configuredBrand !== '';
  const operatorName = named ? brandingFromEnv(env).name : NEUTRAL_OPERATOR_NAME;
  // Loopback / unset public origin ⇒ null: the host-free phrasing is used
  // rather than printing "localhost:8080" back at the reader (finding 5).
  // Clamped for display (finding 7): resolveSiteUrl accepts up to 300 chars,
  // and that must not become an unreadable legal paragraph.
  const fullHost = hostOf(resolveSiteUrl(env));
  const host = fullHost && fullHost.length > HOST_DISPLAY_MAX ? null : fullHost;
  // One resolver, shared with the branding snapshot (review round 3): the
  // footers and these pages show the same address, so both sides must resolve
  // it the same way. Self-host with no configured address ⇒ null, and the page
  // omits the mailto entirely rather than falling back to OUR mailbox.
  const contactEmail = brandingFromEnv(env).contactEmail;

  return {
    isSelfHosted: true,
    operatorName,
    host,
    contactEmail,
    softwareName: SOFTWARE_NAME,
    // The trailing software clause keeps AGPL attribution while the operator
    // claim is corrected — this is the sentence the reader relies on. The
    // unnamed variant says "not by Digby" outright, because a reader who was
    // told otherwise yesterday deserves the correction stated plainly.
    operatorSentence: () =>
      named
        ? `${operatorName} ("we", "our", or "us") operates${host ? ` the ${host} platform` : ' this instance'}. This Privacy Policy explains how we collect, use, and protect your personal information when you use our multi-model AI chat service, powered by the open-source Digby software.`
        : `This instance is run by its own operator ("we", "our", or "us"), not by Digby. This Privacy Policy explains how your personal information is collected, used, and protected when you use this multi-model AI chat service, which is powered by the open-source Digby software.`,
    termsSentence: () =>
      named
        ? `By accessing or using ${operatorName}${host ? ` at ${host}` : ''} ("the Service"), you agree to be bound by these Terms of Service. If you do not agree to these terms, please do not use the Service. The Service runs the open-source Digby software; the operator named here provides it.`
        : `By accessing or using this instance ("the Service"), you agree to be bound by these Terms of Service. If you do not agree to these terms, please do not use the Service. The Service runs the open-source Digby software and is operated by the person or organization running this server, not by Digby.`,
  };
}

/**
 * The address this instance offers its readers — Cloud: digby@digby.ai;
 * self-host: the operator's own, or null when they configured none.
 *
 * Used by the footer, the contact links and schema.org so those stop
 * contradicting /privacy (review finding 9): the page had stopped offering our
 * mailbox while the footer two inches below still did.
 */
export function operatorContactEmail(env: LegalEnv = process.env): string | null {
  return legalOperator(env).contactEmail;
}