/**
 * SEC-8 i18n — helpers for SOURCE-LEVEL pin tests (the readFileSync +
 * toContain idiom). A converted component's English copy moved from its JSX
 * into the en-CA catalog, so a pin that checks "this sentence is on the page"
 * reads the page source PLUS its catalog copy: the sentence is still pinned,
 * word for word, as the text the page renders in English.
 *
 * Test-only; never import from app code.
 */
import { enCA, type NamespaceName } from './catalogs/en-CA';

/** Every en-CA string (plural forms included) of the given namespaces, one per line. */
export function catalogCopy(...namespaces: NamespaceName[]): string {
  const lines: string[] = [];
  for (const ns of namespaces) {
    for (const message of Object.values(enCA[ns] as Record<string, unknown>)) {
      if (typeof message === 'string') lines.push(message);
      else if (message && typeof message === 'object') {
        for (const form of Object.values(message as Record<string, unknown>)) if (typeof form === 'string') lines.push(form);
      }
    }
  }
  return lines.join('\n');
}

/** A source file followed by the copy of the namespaces it renders. */
export function withCatalogCopy(source: string, ...namespaces: NamespaceName[]): string {
  return `${source}\n${catalogCopy(...namespaces)}`;
}
