/// <reference types="node" />
/**
 * The mobile catalog guard — the same rules as the web app's
 * frontend/lib/i18n/catalog-parity.test.ts (docs/I18N.md):
 *  - fr-CA has exactly the en-CA namespaces and keys; the same placeholders per
 *    key; plurals stay plurals (with `other`); no empty strings;
 *  - French typography: a non-breaking space (never a plain one, never none)
 *    before : ; ? ! — typographic apostrophes — « » with non-breaking spaces
 *    inside — no straight double quotes;
 *  - the translator: plural selection per locale, placeholders, fallback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { enCA, NAMESPACES } from './en-CA';
import { frCA } from './fr-CA';
import { createTranslator, formatMessage, isPluralForms, placeholdersOf, resolveLocale, type Message } from './translate';

type Ns = Record<string, Message>;
const en = enCA as unknown as Record<string, Ns>;
const fr = frCA as unknown as Record<string, Ns>;
const texts = (m: Message): string[] => (typeof m === 'string' ? [m] : Object.values(m).filter((v): v is string => typeof v === 'string'));

test('fr-CA mirrors en-CA: namespaces, keys, placeholders, plural shape', () => {
  assert.deepEqual(Object.keys(fr).sort(), [...NAMESPACES].sort());
  const problems: string[] = [];
  for (const ns of NAMESPACES) {
    const enKeys = Object.keys(en[ns]).sort();
    const frKeys = Object.keys(fr[ns]).sort();
    for (const k of enKeys) if (!frKeys.includes(k)) problems.push(`missing ${ns}.${k}`);
    for (const k of frKeys) if (!enKeys.includes(k)) problems.push(`extra ${ns}.${k}`);
    for (const [k, enMsg] of Object.entries(en[ns])) {
      const frMsg = fr[ns][k];
      if (frMsg === undefined) continue;
      if (isPluralForms(enMsg) !== isPluralForms(frMsg)) problems.push(`${ns}.${k}: plural/string shape differs`);
      if (placeholdersOf(enMsg).join(',') !== placeholdersOf(frMsg).join(',')) problems.push(`${ns}.${k}: placeholders differ`);
    }
  }
  assert.deepEqual(problems, []);
});

test('no empty strings in either locale', () => {
  const empty: string[] = [];
  for (const [locale, catalog] of [['en-CA', en], ['fr-CA', fr]] as const) {
    for (const ns of NAMESPACES) for (const [k, m] of Object.entries(catalog[ns])) if (texts(m).some((t) => !t.trim())) empty.push(`${locale} ${ns}.${k}`);
  }
  assert.deepEqual(empty, []);
});

const all = NAMESPACES.flatMap((ns) => Object.entries(fr[ns]).flatMap(([k, m]) => texts(m).map((t) => ({ id: `${ns}.${k}`, t }))));
const PUNCT_WITHOUT_NBSP = /(?:^|[^  ])[:;?!]/;
const BAD_QUOTES = /«(?![  ])|(?<![  ])»|"/;

test('the typography checks catch what they should (self-test)', () => {
  assert.equal(PUNCT_WITHOUT_NBSP.test('Bonjour !'), true);
  assert.equal(PUNCT_WITHOUT_NBSP.test('Note: x'), true);
  assert.equal(PUNCT_WITHOUT_NBSP.test('Bonjour !'), false);
  assert.equal(BAD_QUOTES.test('« x »'), true);
  assert.equal(BAD_QUOTES.test('"x"'), true);
  assert.equal(BAD_QUOTES.test('« x »'), false);
});

test('fr-CA: a non-breaking space before : ; ? !', () => {
  assert.deepEqual(all.filter(({ t }) => PUNCT_WITHOUT_NBSP.test(t.replace(/https?:\/\//g, ''))), []);
});

test('fr-CA: « » with non-breaking spaces inside, no straight double quotes', () => {
  assert.deepEqual(all.filter(({ t }) => BAD_QUOTES.test(t)), []);
});

test('typographic apostrophes only (both locales)', () => {
  const both = [...all, ...NAMESPACES.flatMap((ns) => Object.entries(en[ns]).flatMap(([k, m]) => texts(m).map((t) => ({ id: `en ${ns}.${k}`, t }))))];
  assert.deepEqual(both.filter(({ t }) => /[A-Za-zÀ-ÿ]'[A-Za-zÀ-ÿ]/.test(t)), []);
});

test('the product name stays as it is', () => {
  const joined = all.map(({ t }) => t).join('\n');
  assert.ok(joined.includes('Digby'));
  assert.doesNotMatch(joined, /Digbé|Digbi\b/);
});

test('translator: plurals per locale, placeholders, en-CA fallback', () => {
  assert.equal(formatMessage(en.agents.openFindings, { count: 1 }, 'en-CA'), '1 open finding');
  assert.equal(formatMessage(en.agents.openFindings, { count: 0 }, 'en-CA'), '0 open findings');
  // French counts 0 and 1 as `one`.
  assert.equal(formatMessage(fr.agents.openFindings, { count: 0 }, 'fr-CA'), '0 constat ouvert');
  assert.equal(formatMessage(fr.agents.openFindings, { count: 2 }, 'fr-CA'), '2 constats ouverts');
  assert.equal(formatMessage('Hi {name} {missing}', { name: 'Ana' }, 'en-CA'), 'Hi Ana {missing}');
  const t = createTranslator(enCA.agents, { title: 'Agents FR' }, 'fr-CA');
  assert.equal(t('title'), 'Agents FR');
  assert.equal(t('pause'), 'Pause'); // falls back to the source
});

test('device language → app locale (any French → fr-CA)', () => {
  assert.equal(resolveLocale(['fr-FR']), 'fr-CA');
  assert.equal(resolveLocale(['fr_BE', 'en-US']), 'fr-CA');
  assert.equal(resolveLocale(['de-DE', 'fr-CA']), 'fr-CA');
  assert.equal(resolveLocale(['en-GB']), 'en-CA');
  assert.equal(resolveLocale(['es-MX']), 'en-CA');
  assert.equal(resolveLocale([null, undefined, '']), 'en-CA');
});
