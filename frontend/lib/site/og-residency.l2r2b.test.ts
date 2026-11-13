/**
 * The social card's footer + the shipped meta description (release-audit L2/R2b,
 * todo 3c01f38c).
 *
 * WHY THIS FILE EXISTS: `renderOg()` shipped its residency line as a DEFAULT
 * PARAMETER — "Models on Canadian hardware · data stored in Canada" — with no
 * instance gate. All five callers omit `footer`, so every self-host published a
 * claim about infrastructure the operator does not own. Nothing exercised the
 * renderer, which is why the L2/R2–R7 slice merged green while leaving it.
 *
 * TWO DEFECTS PINNED HERE, both found by independent review of the first cut:
 *  F1 — the first fix swapped the residency claim for a CAPABILITY claim
 *       ("every answer double-checked"). docs/SELF_HOST.md § "A single-model
 *       instance gets no second opinion" states the usual single-endpoint
 *       self-host renders NO check pill, so that sentence was still false on the
 *       most common deployment. A self-host footer must assert neither.
 *  F2 — the gate lived inline in `renderOg` (`footer ?? ogFooter()`), which
 *       no test could reach without executing ImageResponse; deleting it left
 *       the suite green. The decision now lives in `cardFooterText()`, and the
 *       WIRING test below executes exactly that seam.
 *
 * CONTRACT: PURE + env-parameterized (map passed in, never a module-level
 * process.env read) so BOTH halves execute here. Production is the floor:
 * unset/''/'  '/'prod'/' PROD ' ⇒ the shipped string, byte-for-byte.
 */

import { describe, it, expect } from 'vitest';
import { CLOUD_OG_FOOTER, SELFHOST_OG_FOOTER, cardFooterText, ogFooter } from './og';
import { CLOUD_DESCRIPTION, SELFHOST_DESCRIPTION, defaultDescription, resolveBranding } from '@/lib/branding';

const SHIPPED_FOOTER =
  'Models on Canadian hardware · data stored in Canada · answers double-checked';

/** Neither a residency claim NOR a capability claim. */
const UNSAFE_SELFHOST_CLAIM =
  /Canadian hardware|stored in Canada|Canadian soil|AWS Canada Central|double-?checked|cross-?checked|second opinion|verified answers/i;

describe('ogFooter — a self-host claims neither residency nor a checker', () => {
  it('production (DIGBY_INSTANCE unset) is byte-identical to the shipped string', () => {
    expect(ogFooter({})).toBe(SHIPPED_FOOTER);
    expect(CLOUD_OG_FOOTER).toBe(SHIPPED_FOOTER);
  });

  it("explicit 'prod', empty and whitespace all count as production", () => {
    expect(ogFooter({ DIGBY_INSTANCE: 'prod' })).toBe(SHIPPED_FOOTER);
    expect(ogFooter({ DIGBY_INSTANCE: '' })).toBe(SHIPPED_FOOTER);
    expect(ogFooter({ DIGBY_INSTANCE: '  ' })).toBe(SHIPPED_FOOTER);
    expect(ogFooter({ DIGBY_INSTANCE: ' PROD ' })).toBe(SHIPPED_FOOTER);
  });

  it('F1 REGRESSION: a self-host card asserts NO residency AND NO checker', () => {
    for (const kind of ['selfhost', 'edge', 'anything-else']) {
      const text = ogFooter({ DIGBY_INSTANCE: kind });
      expect(text).not.toMatch(UNSAFE_SELFHOST_CLAIM);
      // The first cut's "every answer double-checked" is specifically dead.
      expect(text.toLowerCase()).not.toContain('double-checked');
    }
  });

  it('the self-host footer is a real sentence, not an empty mash', () => {
    expect(SELFHOST_OG_FOOTER.length).toBeGreaterThan(20);
    expect(SELFHOST_OG_FOOTER).toBe(ogFooter({ DIGBY_INSTANCE: 'selfhost' }));
  });
});

describe('cardFooterText — the WIRING the renderer actually calls (F2)', () => {
  // renderOg() calls exactly this, so a deleted/短路 gate now fails HERE
  // instead of silently reverting the card to the Cloud claim.
  it('no override ⇒ the instance-appropriate footer (the effective path for all 5 callers)', () => {
    expect(cardFooterText(undefined, { DIGBY_INSTANCE: 'selfhost' })).toBe(SELFHOST_OG_FOOTER);
    expect(cardFooterText(undefined, {})).toBe(CLOUD_OG_FOOTER);
    expect(cardFooterText(undefined, { DIGBY_INSTANCE: 'prod' })).toBe(CLOUD_OG_FOOTER);
  });

  it('a page MAY still override the line on both instance kinds', () => {
    const custom = 'A page-specific card line';
    expect(cardFooterText(custom, { DIGBY_INSTANCE: 'selfhost' })).toBe(custom);
    expect(cardFooterText(custom, {})).toBe(custom);
  });

  it('an EMPTY-STRING override is a real override, not a silent fallback', () => {
    // `??` (not `||`) is deliberate: a caller passing '' gets '', never the
    // Cloud claim leaking back in because the value was falsy.
    expect(cardFooterText('', { DIGBY_INSTANCE: 'selfhost' })).toBe('');
  });
});

describe('defaultDescription — the metadata front door is instance-gated (F3)', () => {
  it('production keeps the shipped sentence byte-for-byte', () => {
    expect(defaultDescription({})).toBe(CLOUD_DESCRIPTION);
    expect(defaultDescription({ DIGBY_INSTANCE: 'prod' })).toBe(CLOUD_DESCRIPTION);
    expect(CLOUD_DESCRIPTION).toContain('stored in Canada');
  });

  it('F3 REGRESSION: a self-host default description makes no residency/capability claim', () => {
    const text = defaultDescription({ DIGBY_INSTANCE: 'selfhost' });
    expect(text).toBe(SELFHOST_DESCRIPTION);
    expect(text).not.toMatch(/Canadian hardware|stored in Canada|Canadian soil|AWS Canada Central/i);
    expect(text.toLowerCase()).not.toContain('double-checked');
  });

  it('resolveBranding uses the instance default — this is what reaches <meta description>', () => {
    // app/layout.tsx sets `description: branding.description`, so this is the
    // value a crawler reads on the front door, not just a share card.
    expect(resolveBranding({}).description).toBe(CLOUD_DESCRIPTION);
    expect(resolveBranding({ DIGBY_INSTANCE: 'selfhost' }).description).toBe(SELFHOST_DESCRIPTION);
  });

  it('an operator-supplied DIGBY_BRAND_DESCRIPTION still wins on both kinds', () => {
    const mine = 'Acme AI runs open models on our own hardware.';
    expect(resolveBranding({ DIGBY_BRAND_DESCRIPTION: mine }).description).toBe(mine);
    expect(
      resolveBranding({ DIGBY_INSTANCE: 'selfhost', DIGBY_BRAND_DESCRIPTION: mine }).description,
    ).toBe(mine);
  });

  it('isDefault stays TRUE for an untouched self-host (else its card shows "Digby", not its own host)', () => {
    // og.tsx renders `isDefault ? ogHost() : name`. If the instance-aware
    // description made isDefault false, every untouched self-host would lose
    // its own hostname on the card — a regression this test exists to prevent.
    expect(resolveBranding({}).isDefault).toBe(true);
    expect(resolveBranding({ DIGBY_INSTANCE: 'selfhost' }).isDefault).toBe(true);
  });
});