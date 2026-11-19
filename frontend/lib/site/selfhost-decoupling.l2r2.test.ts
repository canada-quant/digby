/**
 * Self-Hosted release audit, L2 R2–R7 (todo 3c01f38c) — the public site must not
 * make claims about a stranger's server.
 *
 * WHY THESE ARE EXECUTED ASSERTIONS, NOT SOURCE-TEXT PINS: the L2/R1 slice
 * (#2993) shipped a green test that asserted the Dockerfile contained a prune
 * RUN block, and certified an image that still carried every artifact. A test
 * that greps source proves the author wrote something, not that the program
 * behaves. Every assertion below CALLS the real resolver with an explicit env
 * map and reads the real return value — the house idiom established by
 * platform/instance-identity.ts ("the env map is always a parameter, so a test
 * can prove both halves").
 *
 * The three surfaces, and what a self-host must stop claiming:
 *   · cities.ts   30 generated "AI for <vertical> in <city>" pages asserting
 *                 "data stored in Canada (AWS Canada Central)" and a "Victoria
 *                 tuning lab" — true of OUR cloud, false of the operator's box.
 *   · /help       Cloud-client docs (macOS app, iMessage agent + installer,
 *                 backend API reference) describing binaries that sign into
 *                 digby.ai and a service the self-host does not run.
 *   · /privacy /terms  name Digby as the operator of THIS instance and mailto
 *                 digby@digby.ai as its contact — on a self-host the operator
 *                 is whoever runs it, and that mailbox is not theirs.
 *
 * Production is the floor: with DIGBY_INSTANCE unset the resolvers must return
 * today's values byte-for-byte (Cloud behaviour unchanged).
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { SITE_PAGES, sitePagesFor } from './content';
import { legalOperator, operatorContactEmail, NEUTRAL_OPERATOR_NAME } from './legal';
import { CLOUD_CLIENT_HELP_SLUGS, visibleHelpDocs } from '../help-docs';
import { grammarDefects, isGatedCityHref } from './hosted-claims';
import { siteStrings } from './strings';
import { resolveBranding } from '@/lib/branding';

// This file lives at frontend/lib/site/, so the frontend root is TWO up.
const FRONTEND_ROOT = fileURLToPath(new URL('../..', import.meta.url));

const CLOUD = {} as Record<string, string | undefined>;
const SELFHOST = { DIGBY_INSTANCE: 'selfhost' } as Record<string, string | undefined>;

describe('cities SEO layer — Cloud-only (30 geo pages)', () => {
  it('Cloud (DIGBY_INSTANCE unset) keeps all 30 generated city pages', () => {
    const local = sitePagesFor(CLOUD).filter((p) => p.group === 'local');
    expect(local).toHaveLength(30);
  });

  it('PRODUCTION is the default: an empty env is identical to an explicit prod env', () => {
    expect(sitePagesFor({ DIGBY_INSTANCE: 'prod' }).map((p) => p.slug)).toEqual(
      sitePagesFor(CLOUD).map((p) => p.slug),
    );
  });

  it('a self-host publishes NO city page', () => {
    const local = sitePagesFor(SELFHOST).filter((p) => p.group === 'local');
    expect(local).toEqual([]);
  });

  it('a self-host keeps every hand-written core page (we do not gut the site)', () => {
    const core = (env: Record<string, string | undefined>) =>
      sitePagesFor(env).filter((p) => p.group !== 'local').map((p) => p.slug);
    expect(core(SELFHOST)).toEqual(core(CLOUD));
    expect(core(SELFHOST).length).toBeGreaterThan(10);
  });

  it('the city layer is where the "Victoria lab" claim lives, and a self-host cannot render it', () => {
    // The only local hardware fact in the corpus is the Victoria tuning lab
    // (cities.ts CITY_MARKETS[0].proximity). Assert on the RENDERED string, not
    // the source comment that describes it — a test that matches a comment
    // proves nothing about what a page shows.
    const text = (env: Record<string, string | undefined>) => JSON.stringify(sitePagesFor(env));
    expect(text(CLOUD)).toMatch(/tuning and evaluation lab/i); // real on Cloud …
    expect(text(SELFHOST)).not.toMatch(/tuning and evaluation lab/i); // … gone on a self-host
  });

  it('L2/R2b: a self-host renders ZERO Cloud residency claims — measured by EXECUTING the resolver', () => {
    // MEASURED, NOT ESTIMATED. History of this assertion, because the numbers
    // moved for reasons that matter:
    //
    //   2026-11-11 (pre-R2b): 23 of 30 served pages carried >=1 claim, 121
    //     claim occurrences. Earlier notes quoted three inconsistent, UNMEASURED
    //     sizes (~15 pages/79 strings; 71 strings/25 pages) — the gap's size was
    //     the one fact nobody had executed.
    //   2026-11-12 (THIS slice, #3c01f38c R2b): 8 occurrences over 3 pages
    //     remain in the RAW scan — and every one of them is in `keywords`,
    //     `prompts` or `q`, fields that are NOT rendered assertions and must
    //     not be rewritten. So the RENDERED residual is 0.
    //
    // The two facts are asserted SEPARATELY on purpose. Collapsing them into
    // one "the scan returns 0" would let a future change pass by narrowing the
    // scan instead of fixing copy — the exact failure mode the pre-R2b comment
    // warned about.
    const RESIDUE_CLAIMS = [
      /AWS Canada Central/i,
      /Montr[eé]al/i,
      /Canadian hardware/i,
      /stored in Canada/i,
      /data stored in Canada/i,
      /Victoria/i,
      /tuning and evaluation lab/i,
      /sovereign Canada/i,
    ];
    /** Fields that are NOT claims about the operator: SEO terms, chat prompts, questions. */
    const NON_ASSERTION = new Set(['keywords', 'prompts', 'q', 'slug', 'href', 'related', 'updated', 'published', 'lang']);

    const scan = (env: Record<string, string | undefined>, assertionOnly: boolean) => {
      let hits = 0;
      let pages = 0;
      for (const page of sitePagesFor(env)) {
        let n = 0;
        const walk = (node: unknown, key: string | null) => {
          if (typeof node === 'string') {
            if (assertionOnly && key !== null && NON_ASSERTION.has(key)) return;
            for (const re of RESIDUE_CLAIMS) n += node.match(new RegExp(re.source, 'gi'))?.length ?? 0;
          } else if (Array.isArray(node)) {
            node.forEach((v) => walk(v, key));
          } else if (node && typeof node === 'object') {
            for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, k);
          }
        };
        walk(page, null);
        if (n > 0) {
          pages += 1;
          hits += n;
        }
      }
      return { hits, pages };
    };

    // (1) THE FIX: nothing a self-host RENDERS claims our region, our hardware
    //     or our tuning lab. This is the number that must stay at zero.
    expect(scan(SELFHOST, true)).toEqual({ pages: 0, hits: 0 });

    // (2) The honest remainder, pinned so nobody "fixes" it: 8 occurrences in
    //     SEO keywords and in the competitor question "Is my ChatGPT data stored
    //     in Canada?" — a question about OpenAI is NOT a claim about this
    //     instance, so rewriting it would be a bug.
    expect(scan(SELFHOST, false)).toEqual({ pages: 3, hits: 8 });

    // (3) Cloud is the floor: production keeps every one of these claims (they
    //     are TRUE of digby.ai), so an over-broad fix cannot pass by deleting
    //     them from the Cloud build. Two DISTINCT facts, asserted separately so
    //     the numbers can never be confused again.
    expect(sitePagesFor(CLOUD)).toHaveLength(60);
    expect(sitePagesFor(SELFHOST)).toHaveLength(30);
    const cloud = scan(CLOUD, false);
    expect(cloud.pages).toBe(53);
    expect(cloud.hits).toBeGreaterThan(0);
  });

  it('L2/R2b: Cloud copy is BYTE-IDENTICAL (production is the floor)', () => {
    // The rewrite is applied ONLY on the self-host branch of `sitePagesFor`.
    // If this ever fails, production's TRUE claims were altered — which is a
    // worse bug than the one R2b fixes.
    expect(JSON.stringify(sitePagesFor(CLOUD))).toBe(JSON.stringify(sitePagesFor({ DIGBY_INSTANCE: 'prod' })));
    expect(sitePagesFor(CLOUD).map((p) => p.description).join('\n')).toMatch(/Canadian hardware/);
    expect(sitePagesFor(CLOUD).map((p) => p.description).join('\n')).toMatch(/stored in Canada/);
  });

  it('L2/R2b: no DEAD city links survive on a self-host (the city layer is not served)', () => {
    // A self-host serves no `group: 'local'` page, so any surviving /ai-<vertical>-<city>
    // link is a 404 in the shipped site. A first draft regex-guessed the vertical
    // list and left two dangling public-sector links; the predicate is now derived
    // from the shipped set and this asserts the outcome.
    const collect = (env: Record<string, string | undefined>) => {
      const out: string[] = [];
      const walk = (node: unknown) => {
        if (Array.isArray(node)) node.forEach(walk);
        else if (node && typeof node === 'object') {
          const o = node as Record<string, unknown>;
          if (typeof o.href === 'string') out.push(o.href);
          Object.values(o).forEach(walk);
        }
      };
      sitePagesFor(env).forEach(walk);
      return out;
    };
    const served = new Set(sitePagesFor(SELFHOST).map((p) => p.slug));
    const dangling = [...new Set(collect(SELFHOST))]
      .filter((h) => isGatedCityHref(h))
      .filter((h) => !served.has(h.slice(1)));
    expect(dangling).toEqual([]);
    // Cloud keeps them: 30 distinct city URLs, referenced 97 times. Counted
    // from `href` PROPERTIES only — an earlier ad-hoc scan also collected bare
    // strings and reported 194, double-counting a link's href twice. The unique
    // target count is the metric that means "does the layer get linked".
    const cloudCity = collect(CLOUD).filter((h) => isGatedCityHref(h));
    expect(new Set(cloudCity).size).toBe(30);
    expect(cloudCity.length).toBe(97);
  });

  it('L2/R2b: every rewritten self-host string passes the grammar gate', () => {
    // User-visible marketing copy: a word swap that breaks a sentence is a bug
    // of the same severity as the false claim. The gate machine-checks every
    // assertion field of every served page (it caught "a a GPU server", a
    // doubled parenthetical and "built where the operator runs Digby" during
    // development — none shipped).
    const ASSERTION_FIELDS = new Set([
      'title', 'description', 'nav', 'h1', 'lede', 'card', 'eyebrow',
      'heading', 'paragraphs', 'bullets', 'chips', 'cells', 'columns', 'note', 'label', 'a',
    ]);
    const defects: string[] = [];
    for (const page of sitePagesFor(SELFHOST)) {
      const walk = (node: unknown, key: string | null) => {
        if (typeof node === 'string') {
          if (key !== null && ASSERTION_FIELDS.has(key)) {
            for (const d of grammarDefects(node)) defects.push(`${page.slug}[${key}]: ${d} — ${node.slice(0, 100)}`);
          }
        } else if (Array.isArray(node)) {
          node.forEach((v) => walk(v, key));
        } else if (node && typeof node === 'object') {
          for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, k);
        }
      };
      walk(page, null);
    }
    expect(defects).toEqual([]);
  });

  it('the module-level SITE_PAGES export is the Cloud view under a Cloud env', () => {
    // Consumers (generateStaticParams, sitemap, footer) read the const; it must
    // stay the gated view of process.env rather than a hardcoded superset.
    const fromEnv = sitePagesFor(process.env as Record<string, string | undefined>);
    expect(SITE_PAGES.map((p) => p.slug)).toEqual(fromEnv.map((p) => p.slug));
  });
});

describe('/help — Cloud-client docs are not served on a self-host', () => {
  const docs = [
    { slug: 'self-host', source: 'docs/SELF_HOST.md', title: 'Self-hosting', category: 'x', description: '', filename: 'self-host.md', headings: [] },
    { slug: 'platform-api', source: 'docs/DIGBY_PLATFORM_API.md', title: 'API', category: 'x', description: '', filename: 'platform-api.md', headings: [] },
    { slug: 'digby-mcp', source: 'docs/DIGBY_MCP.md', title: 'MCP', category: 'x', description: '', filename: 'digby-mcp.md', headings: [] },
    { slug: 'macos-app', source: 'macos-app/README.md', title: 'macOS', category: 'x', description: '', filename: 'macos-app.md', headings: [] },
    { slug: 'imessage-agent', source: 'imessage-agent/README.md', title: 'Agent', category: 'x', description: '', filename: 'imessage-agent.md', headings: [] },
    { slug: 'imessage-agent-install', source: 'imessage-agent/install.sh', title: 'Install', category: 'x', description: '', filename: 'imessage-agent-install.md', headings: [] },
    { slug: 'api-reference', source: 'docs/API.md', title: 'Ref', category: 'x', description: '', filename: 'api-reference.md', headings: [] },
  ];
  const slugs = (env: Record<string, string | undefined>) => visibleHelpDocs(docs, env).map((d) => d.slug);

  it('Cloud serves the whole corpus, in the shipped order', () => {
    expect(slugs(CLOUD)).toEqual(docs.map((d) => d.slug));
  });

  it('a self-host serves the operator-relevant docs and drops the Cloud clients', () => {
    const s = slugs(SELFHOST);
    expect(s).toEqual(['self-host', 'platform-api', 'digby-mcp']);
    for (const cloudOnly of CLOUD_CLIENT_HELP_SLUGS) expect(s).not.toContain(cloudOnly);
  });

  it('the Cloud-client list is explicit and non-empty (never an accidental blanket)', () => {
    expect(CLOUD_CLIENT_HELP_SLUGS.length).toBeGreaterThan(0);
    // Every name must correspond to a real shipped doc — a typo here would
    // silently serve the doc it meant to hide.
    for (const slug of CLOUD_CLIENT_HELP_SLUGS) expect(docs.map((d) => d.slug)).toContain(slug);
  });
});

describe('legal pages — the operator of THIS instance is not necessarily Digby', () => {
  it('Cloud copy is byte-identical to what ships today', () => {
    const o = legalOperator(CLOUD);
    expect(o.isSelfHosted).toBe(false);
    expect(o.operatorName).toBe('Digby');
    expect(o.host).toBe('digby.ai');
    expect(o.contactEmail).toBe('digby@digby.ai');
    // The exact sentences, so a refactor cannot soften Cloud's disclosure.
    expect(o.operatorSentence()).toBe(
      'Digby ("we", "our", or "us") operates the digby.ai platform. This Privacy Policy explains how we collect, use, and protect your personal information when you use our multi-model AI chat service.',
    );
    expect(o.termsSentence()).toBe(
      'By accessing or using Digby at digby.ai ("the Service"), you agree to be bound by these Terms of Service. If you do not agree to these terms, please do not use the Service.',
    );
  });

  it('a self-host stops claiming Digby operates it and stops naming digby.ai as the host', () => {
    const o = legalOperator({
      DIGBY_INSTANCE: 'selfhost',
      DIGBY_BRAND_NAME: 'Acme AI',
      SELFHOST_PUBLIC_URL: 'https://ai.acme.example',
    });
    expect(o.isSelfHosted).toBe(true);
    expect(o.operatorName).toBe('Acme AI');
    expect(o.host).toBe('ai.acme.example');
    // No claim that DIGBY operates this instance, and no digby.ai operator/host.
    expect(o.operatorSentence()).not.toContain('operates the digby.ai platform');
    expect(o.operatorSentence()).toContain('Acme AI');
    expect(o.termsSentence()).not.toContain('using Digby at digby.ai');
    // Digby is still named honestly as the SOFTWARE.
    expect(o.softwareName).toBe('Digby');
  });

  it('a self-host with no configured contact must not mailto digby@digby.ai', () => {
    const o = legalOperator({ DIGBY_INSTANCE: 'selfhost' });
    expect(o.contactEmail).toBeNull();
    // An operator who DOES have a contact address can configure one.
    expect(legalOperator({ DIGBY_INSTANCE: 'selfhost', DIGBY_OPERATOR_CONTACT_EMAIL: 'legal@acme.example' }).contactEmail)
      .toBe('legal@acme.example');
  });

  it('a junk operator email is refused rather than rendered as a broken mailto', () => {
    const o = legalOperator({ DIGBY_INSTANCE: 'selfhost', DIGBY_OPERATOR_CONTACT_EMAIL: 'not an email' });
    expect(o.contactEmail).toBeNull();
  });

  it('Cloud ignores the operator override keys entirely', () => {
    const o = legalOperator({ DIGBY_OPERATOR_CONTACT_EMAIL: 'legal@acme.example', SELFHOST_PUBLIC_URL: 'https://ai.acme.example' });
    expect(o.contactEmail).toBe('digby@digby.ai');
    expect(o.host).toBe('digby.ai');
  });
});

describe('review findings 2/5/7/9 — the fixes that stop the gate being cosmetic', () => {
  it('finding 5: a loopback public origin is never printed back at the reader', () => {
    // SELFHOST_PUBLIC_URL defaults to http://localhost:8080, and "operates the
    // localhost:8080 platform" is a second false claim on the page that exists
    // to remove the first one.
    const o = legalOperator({
      DIGBY_INSTANCE: 'selfhost',
      DIGBY_BRAND_NAME: 'Acme AI',
      SELFHOST_PUBLIC_URL: 'http://localhost:8080',
    });
    expect(o.host).toBeNull();
    expect(o.operatorSentence()).toContain('operates this instance');
    expect(o.operatorSentence()).not.toContain('localhost');
    expect(o.termsSentence()).not.toContain('localhost');
  });

  it('finding 5: a real public origin IS named', () => {
    const o = legalOperator({
      DIGBY_INSTANCE: 'selfhost',
      DIGBY_BRAND_NAME: 'Acme AI',
      SELFHOST_PUBLIC_URL: 'https://ai.acme.example',
    });
    expect(o.host).toBe('ai.acme.example');
    expect(o.operatorSentence()).toContain('operates the ai.acme.example platform');
  });

  it('finding 7: an absurdly long host degrades to "this instance" instead of a wall of text', () => {
    const long = `https://${'a'.repeat(200)}.example`;
    const o = legalOperator({ DIGBY_INSTANCE: 'selfhost', DIGBY_BRAND_NAME: 'Acme AI', SELFHOST_PUBLIC_URL: long });
    expect(o.host).toBeNull();
    expect(o.operatorSentence()).toContain('operates this instance');
  });

  it('D1 REGRESSION PIN: an unnamed self-host must NEVER render "Digby operates ..."', () => {
    // Review round 2, defect D1. These routes became force-dynamic to fix the
    // image-pull path, which means operatorName reads RUNTIME env — and a
    // runtime env with no DIGBY_BRAND_NAME falls back to brandingFromEnv()'s
    // shipped "Digby" default. That combination rendered
    // "Digby ... operates this instance": the exact false claim this wave
    // exists to delete, restored by its own fix. The unnamed path must be
    // neutral and say so outright.
    const o = legalOperator({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'http://localhost:8080' });
    expect(o.operatorName).toBe(NEUTRAL_OPERATOR_NAME);
    expect(o.operatorName).not.toBe('Digby');
    expect(o.operatorSentence()).not.toMatch(/^Digby/);
    expect(o.operatorSentence()).toContain('not by Digby');
    expect(o.termsSentence()).not.toMatch(/^By accessing or using Digby/);
    // Cloud is untouched by any of this.
    expect(legalOperator({}).operatorName).toBe('Digby');
  });

  it('finding 2: both legal routes are REQUEST-time, so a published/airgap image can set them', async () => {
    // Next logged these `○ Static`, which freezes build-time env into the HTML —
    // that is why an image-pull install could never correct the operator claim.
    // The export is the mechanism Next reads, so asserting it IS the contract.
    const privacy = await import('@/app/(site)/privacy/page');
    const terms = await import('@/app/(site)/terms/page');
    expect((privacy as { dynamic?: string }).dynamic).toBe('force-dynamic');
    expect((terms as { dynamic?: string }).dynamic).toBe('force-dynamic');
  });

  it('finding 9: the footer + JSON-LD contact agrees with the legal page (no contradiction)', () => {
    // Cloud: unchanged, the shipped address.
    expect(operatorContactEmail({})).toBe('digby@digby.ai');
    // Self-host, no operator address: nothing to render — so the footer stops
    // offering our mailbox while /privacy withholds it.
    expect(operatorContactEmail({ DIGBY_INSTANCE: 'selfhost' })).toBeNull();
    // Self-host with one configured: the operator's own.
    expect(operatorContactEmail({ DIGBY_INSTANCE: 'selfhost', DIGBY_OPERATOR_CONTACT_EMAIL: 'legal@acme.example' }))
      .toBe('legal@acme.example');
  });

  // ── Review round 4 (the public port) ─────────────────────────────────────
  // Two majors the wave's own tests could not see, both now pinned.

  it('round 4: the CTA subline is instance-aware — chrome sits OUTSIDE neutralizeHostedClaims', () => {
    // The shipped subline is a data-residency claim rendered by ContentBlocks'
    // ChatCta (every landing page) and SiteChrome's desktop CTA card. Those
    // read siteStrings(), not SitePage data, so the rewrite never touched them.
    expect(siteStrings(undefined, CLOUD).ctaSub).toBe('No account needed. Models and data stay in Canada.');
    expect(siteStrings('fr-CA', CLOUD).ctaSub).toBe('Sans compte. Modèles et données restent au Canada.');
    expect(siteStrings(undefined, SELFHOST).ctaSub).toBe('No account needed. Your instance, your rules.');
    expect(siteStrings('fr-CA', SELFHOST).ctaSub).toBe('Sans compte. Votre instance, vos règles.');
  });

  it('round 4: the unbranded <title> is instance-aware (the suffix was a residency claim)', () => {
    const cloud = resolveBranding(CLOUD);
    const selfhost = resolveBranding(SELFHOST);
    expect(cloud.title).toBe('Digby — Private, Canadian AI Assistant');
    expect(selfhost.title).toBe('Digby — Private AI you run yourself');
    // An operator's own suffix always wins, on any instance.
    expect(resolveBranding({ ...SELFHOST, DIGBY_BRAND_TITLE_SUFFIX: 'Acme Lab AI' }).title)
      .toBe('Digby — Acme Lab AI');
  });

  it('round 4: metadataBase follows the instance — relative OG images resolve against it', () => {
    // Next resolves RELATIVE og/twitter images (lib/site/seo.ts OG_IMAGE) against
    // metadataBase. Hardcoded, every self-host's shared link rendered OUR card —
    // residency line included — and a NEXT_PUBLIC_SITE_URL rebuild fixed only
    // og:url, never the image. Source pin (marketing-pins precedent): layout.tsx
    // has no unit-importable surface, so assert the binding directly.
    const src = readFileSync(join(FRONTEND_ROOT, 'app/layout.tsx'), 'utf8');
    expect(src).toContain('metadataBase: new URL(SITE_URL)');
    expect(src).not.toContain("new URL('https://digby.ai')");
  });

  it('round 4: the social-card headline is instance-aware on every card route', () => {
    // The three file-based card routes drew 'Private, Canadian AI.' regardless
    // of instance. Each now switches its (fallback) headline; a rebranded page
    // keeps its own h1 untouched.
    for (const rel of ['app/opengraph-image.tsx', 'app/(site)/[slug]/opengraph-image.tsx', 'app/(site)/[slug]/twitter-image.tsx']) {
      const src = readFileSync(join(FRONTEND_ROOT, rel), 'utf8');
      expect(src, rel).toContain('isSelfHostedBuild()');
      expect(src, rel).toContain("'Private AI, your instance.'");
      expect(src, rel).toContain("'Private, Canadian AI.'");
    }
  });
});
