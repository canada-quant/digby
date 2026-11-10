'use client';

/**
 * MermaidDiagram — render a Mermaid source string as an SVG diagram IN THE APP.
 *
 * Feedback ticket 3d674f10 (2026-11-10): a user asked why Digby does not render
 * graphs / charts / diagrams inline with a simple UI. Until now it did not:
 *   - a ```mermaid fence in an answer rendered as PLAINTEXT (the chat code block
 *     had no mermaid branch, so the fence fell through to a `text` block);
 *   - a `mermaid` canvas showed the raw source plus a "paste this at
 *     mermaid.live" hint.
 * Both surfaces now mount this component. It is the ONE place that talks to the
 * parser, so the security posture and the lazy-loading story exist once.
 *
 * POSTURE:
 *   - **Lazy.** `mermaid` is a large chunk and most answers contain no diagram, so
 *     the import sits inside the effect. An answer with no fence never
 *     downloads it.
 *   - **Measured in place.** `mermaid.render(id, code, host)` gets THIS
 *     component's own host element, and that host is NEVER `display:none` while
 *     rendering — mermaid sizes the SVG from a `getBBox()` measured in the real
 *     layout. Called without a container it appends its scratch
 *     `<svg width="100%">` to `document.body` and measures against an unsized
 *     body node, which is the long-standing "render into body" bug: a
 *     zero-width diagram with NO error to catch. A hidden host fails the same
 *     way, which is why the loading state is a SIBLING, not a class on the host.
 *   - **mermaid owns the host's children.** React never sets innerHTML here; it
 *     would fight the library's own DOM writes (and its `removeTempElements`).
 *     The component renders an empty host and mermaid fills it.
 *   - **Strict.** `securityLevel: 'strict'` is the load-bearing control: mermaid
 *     only runs DOMPurify over the serialized SVG when the level is neither
 *     `loose` nor `sandbox`. Diagram source is MODEL output and can be re-shared
 *     through a public link, so it is untrusted content, never our own markup.
 *   - **Honest failure.** A parse error keeps the source visible and states the
 *     parser's own one-line reason. Never silently drop the user's content.
 *   - **Source always reachable.** The header (kind, "View source", "Copy") is
 *     rendered in EVERY mode including the canvas's `bare` preview: a read-only
 *     canvas has no segmented control, so hiding these would make its diagram
 *     source unreachable — a regression against the pre-fix behaviour.
 *   - **SSR-safe.** The first render — the server AND the node vitest suite — is
 *     a neutral placeholder carrying `data-mermaid-diagram="loading"`; nothing
 *     touches `window` until the effect.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { Check, Copy, GitBranch, TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  MERMAID_MAX_SOURCE_CHARS,
  diagramKindLabel,
  isRenderableMermaidSource,
  normalizeMermaidSource,
  shortDiagramError,
} from '@/lib/mermaid-fence';

type Phase = 'loading' | 'ready' | 'error';

/** True when the app is painting its dark palette (globals.css keys off `.dark`). */
function prefersDark(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.classList.contains('dark');
}

export function MermaidDiagram({
  code,
  className,
  /** Canvas preview: drop the outer card chrome (the canvas panel already has a
   *  header) but KEEP the source affordances. Both modes share one parser path. */
  bare = false,
}: {
  code: string;
  className?: string;
  bare?: boolean;
}) {
  const rawId = useId();
  // mermaid's render() id must be a valid CSS/DOM token — React ids carry ':'.
  const domId = `mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const source = normalizeMermaidSource(code);
  const renderable = isRenderableMermaidSource(source);

  const [phase, setPhase] = useState<Phase>(renderable ? 'loading' : 'error');
  const [error, setError] = useState(renderable ? '' : 'Diagram source is empty or too large to render.');
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  // The element mermaid draws into — see "Measured in place" above.
  const hostRef = useRef<HTMLDivElement | null>(null);
  const darkRef = useRef<boolean | null>(null);
  const mountedRef = useRef(true);
  // Bumped by the theme observer to force ONE re-parse; a plain counter keeps
  // the effect's dependency list honest (no conditional expression in it).
  const [renderKey, setRenderKey] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Re-render when the app's palette flips: the diagram is inline SVG with baked
  // colours, so a theme change is a re-parse, not a CSS swap.
  useEffect(() => {
    if (!renderable) return;
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      const dark = root.classList.contains('dark');
      if (darkRef.current !== null && darkRef.current !== dark) {
        darkRef.current = dark;
        setPhase('loading');
        setRenderKey((k) => k + 1);
      }
    });
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, [renderable]);

  useEffect(() => {
    if (!renderable) return;
    let cancelled = false;
    (async () => {
      try {
        const mod = await import('mermaid');
        const mermaid = (mod as { default?: typeof import('mermaid').default }).default ?? (mod as any);
        // The effect only runs after commit, so the host is mounted. Bailing
        // rather than falling back to the body path is deliberate — see the
        // header: that path is the sizing bug this component exists to avoid.
        const host = hostRef.current;
        if (cancelled || !mountedRef.current || !host) return;
        const dark = prefersDark();
        darkRef.current = dark;
        mermaid.initialize({
          startOnLoad: false,
          // Untrusted content: sanitize labels, refuse click bindings.
          securityLevel: 'strict',
          theme: dark ? 'dark' : 'default',
          fontFamily: 'inherit',
          // A bad source must not leave an "error diagram" node in the DOM, and
          // the parser's own limits back up MERMAID_MAX_SOURCE_CHARS so a huge
          // block cannot wedge the render thread.
          suppressErrorRendering: true,
          maxTextSize: MERMAID_MAX_SOURCE_CHARS,
          maxEdges: 500,
          // The chat frame owns the surrounding chrome; the SVG should not
          // stretch an idle answer to the full column height.
          flowchart: { useMaxWidth: true, htmlLabels: true },
          sequence: { useMaxWidth: true },
        } as any);
        // mermaid writes the diagram into `host` itself and returns the
        // serialized SVG string (already DOMPurify-sanitized at strict).
        await mermaid.render(domId, source, host);
        if (cancelled || !mountedRef.current) return;
        setError('');
        setPhase('ready');
      } catch (err) {
        if (cancelled || !mountedRef.current) return;
        setError(shortDiagramError(err));
        setPhase('error');
      }
    })();
    return () => { cancelled = true; };
    // `renderKey` is bumped by the theme observer — one re-parse per palette flip.
  }, [source, renderable, renderKey, domId]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(source);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard blocked — no-op */ }
  };

  const kind = diagramKindLabel(source);

  const sourcePanel = (
    <pre className="overflow-x-auto rounded-lg border border-line bg-bg-2 p-3 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words">
      <code>{source}</code>
    </pre>
  );

  return (
    <div
      className={cn(
        bare ? 'flex h-full flex-col' : 'not-prose my-4 overflow-hidden rounded-xl border border-line bg-bg-2',
        className,
      )}
      data-mermaid-diagram={phase}
      data-mermaid-kind={kind}
    >
      {/* Source affordances in BOTH modes — a read-only canvas has no segmented
          control, so gating these behind !bare would make its diagram source
          unreachable (the pre-fix behaviour printed it). */}
      <div
        className={cn(
          'flex flex-shrink-0 items-center justify-between gap-2',
          bare ? 'px-4 py-1.5' : 'border-b border-line px-3.5 py-1.5',
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-ink-3 select-none">
          <GitBranch className="size-3 flex-shrink-0" aria-hidden />
          <span className="truncate">{kind}</span>
        </span>
        <span className="flex flex-shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            aria-expanded={showSource}
            className="rounded-md px-1.5 py-0.5 text-[11.5px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            {showSource ? 'Hide source' : 'View source'}
          </button>
          <button
            type="button"
            onClick={copy}
            aria-label="Copy diagram source"
            className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </span>
      </div>

      {/* Parsing — a SIBLING of the host, never a class on it: a display:none
          host would measure zero and reproduce the body-render bug. */}
      {phase === 'loading' && (
        <div className="flex items-center gap-2 px-3.5 py-4 text-[12.5px] text-ink-3">
          <span className="size-3 animate-spin rounded-full border-2 border-line-2 border-t-ink-3" aria-hidden />
          Rendering diagram…
        </div>
      )}

      {/* Honest failure — the source IS the content, never drop it */}
      {phase === 'error' && (
        <div className={cn('space-y-2', bare ? 'flex-1 overflow-auto px-4 pb-3' : 'px-3.5 py-3')}>
          <p className="flex items-start gap-1.5 text-[12.5px] text-ink-3">
            <TriangleAlert className="mt-0.5 size-3.5 flex-shrink-0" aria-hidden />
            <span>
              This diagram could not be rendered{error ? `: ${error}` : ''}. The source is below.
            </span>
          </p>
          {sourcePanel}
        </div>
      )}

      {/* THE HOST — mermaid owns its children; React renders it empty and never
          touches its innerHTML. Kept mounted and laid out through every phase so
          getBBox() measures the real column width. */}
      <div
        ref={hostRef}
        data-mermaid-host=""
        className={cn(
          'overflow-x-auto [&>svg]:h-auto [&>svg]:max-w-full',
          bare ? 'flex-1 px-3 py-3' : 'flex justify-center px-3 py-4',
          // Collapse only the vertical space once we know there is nothing to
          // draw; the node stays in the layout tree (not display:none).
          phase === 'error' ? 'h-0 overflow-hidden p-0' : '',
        )}
      />

      {/* Source view on a rendered diagram */}
      {phase === 'ready' && showSource && (
        <div className={cn('flex-shrink-0', bare ? 'px-4 pb-3' : 'px-3.5 pb-3.5')}>{sourcePanel}</div>
      )}
    </div>
  );
}

export default MermaidDiagram;