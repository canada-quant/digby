/**
 * Lazy KaTeX for the chat renderer — fetch the KaTeX chunk (rehype-katex +
 * katex + katex.min.css, lib/katex-plugin.ts) only when a message carries math.
 *
 * react-markdown runs its plugins synchronously, so the renderer cannot await
 * a plugin mid-render. Instead: a message whose source may contain math
 * (`mayContainMath`) asks `useKatexPlugin(true)`; until the chunk resolves the
 * math renders as its plain TeX source (the `language-math` fallback in
 * markdown-content.tsx), then every waiting message re-renders with KaTeX. Once
 * loaded the plugin is cached module-wide, so later math messages render KaTeX
 * on their first paint. A failed fetch leaves the source visible and is retried
 * on the next message that needs it.
 *
 * Hydration-safe: nothing loads during SSR (effects never run there), and the
 * module cache is empty at hydration time, so server and client agree on the
 * source fallback.
 */
import { useEffect, useReducer } from 'react';
import type { RehypePlugin } from './katex-plugin';

let loaded: RehypePlugin | null = null;
let inflight: Promise<RehypePlugin | null> | null = null;

/** The cached plugin, or null when the chunk has not loaded (yet). */
export function loadedKatexPlugin(): RehypePlugin | null {
  return loaded;
}

/** Fetch the KaTeX chunk once; concurrent callers share one request. Never rejects. */
export function loadKatexPlugin(): Promise<RehypePlugin | null> {
  if (loaded) return Promise.resolve(loaded);
  if (!inflight) {
    inflight = import('./katex-plugin')
      .then((m) => { loaded = m.KATEX_REHYPE_PLUGIN; return loaded; })
      .catch(() => { inflight = null; return null; });
  }
  return inflight;
}

/**
 * The KaTeX rehype plugin when `needed` and loaded, else null. A component
 * that needs math and does not have it yet starts the fetch and re-renders
 * when it lands. `needed=false` never fetches and always returns null, so a
 * message without math never runs KaTeX even after the chunk is cached.
 */
export function useKatexPlugin(needed: boolean): RehypePlugin | null {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const plugin = needed ? loaded : null;
  useEffect(() => {
    // Keyed on what THIS render returned: a chunk that landed between render
    // and effect still re-renders (loadKatexPlugin resolves at once then).
    if (!needed || plugin) return;
    let live = true;
    void loadKatexPlugin().then((p) => { if (live && p) rerender(); });
    return () => { live = false; };
  }, [needed, plugin]);
  return plugin;
}
