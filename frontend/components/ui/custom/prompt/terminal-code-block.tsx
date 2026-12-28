'use client';

/**
 * TerminalCodeBlock — sleek dark terminal code drawer with lazy dual-theme
 * Shiki highlighting (never statically imported — keeps the grammar bundle out
 * of the shared shell chunk, matching markdown-code-block.tsx).
 *
 * Used by PythonRunCard (`run_python`) and ToolCard (`run_command`) so executed
 * scripts and shell commands render with clean syntax colors, a muted terminal
 * prompt header, a copy action, and a subtle bottom fade-out gradient when
 * scrollable.
 *
 * SSR / pre-hydration contract: before Shiki resolves on the client, renders a
 * plain `<pre className="... font-mono ...">{code}</pre>` with the code text
 * verbatim (no flash, zero blanking, and compatible with SSR tests).
 */

import { memo, useEffect, useRef, useState } from 'react';
import { Copy, CopyCheck } from 'lucide-react';
import { cn, copyTextToClipboard } from '@/lib/utils';

const CACHE_MAX = 80;
const highlightCache = new Map<string, { code: string; html: string }>();

function cacheKey(lang: string, code: string): string {
  let h = 5381;
  for (let i = 0; i < code.length; i++) h = ((h << 5) + h + code.charCodeAt(i)) | 0;
  return `${lang}:${code.length}:${h}`;
}

function cacheGet(lang: string, code: string): string | null {
  const key = cacheKey(lang, code);
  const hit = highlightCache.get(key);
  if (!hit || hit.code !== code) return null;
  highlightCache.delete(key);
  highlightCache.set(key, hit);
  return hit.html;
}

function cacheSet(lang: string, code: string, html: string): void {
  const key = cacheKey(lang, code);
  highlightCache.delete(key);
  highlightCache.set(key, { code, html });
  while (highlightCache.size > CACHE_MAX) {
    const oldest = highlightCache.keys().next().value;
    if (oldest === undefined) break;
    highlightCache.delete(oldest);
  }
}

export interface TerminalCodeBlockProps {
  code: string;
  language: 'python' | 'bash' | 'text';
  /** Prompt line displayed at the top of the dark terminal surface (e.g. `python3 - <<'PY'`). */
  prompt?: string;
  copyLabel?: string;
  copiedLabel?: string;
  maxHeightClass?: string;
  className?: string;
}

export const TerminalCodeBlock = memo(function TerminalCodeBlock({
  code,
  language,
  prompt,
  copyLabel = 'Copy code',
  copiedLabel = 'Copied',
  maxHeightClass = 'max-h-72',
  className,
}: TerminalCodeBlockProps) {
  const [highlighted, setHighlighted] = useState<{ code: string; html: string } | null>(() => {
    const cached = cacheGet(language, code);
    return cached ? { code, html: cached } : null;
  });
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  useEffect(() => {
    if (language === 'text' || !code.trim()) return;
    const cached = cacheGet(language, code);
    if (cached) {
      setHighlighted({ code, html: cached });
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        // Dynamic import keeps Shiki + Oniguruma out of the initial chat shell.
        const { codeToHtml } = await import('shiki');
        const out = await codeToHtml(code, {
          lang: language,
          theme: 'github-dark',
        });
        cacheSet(language, code, out);
        if (!cancelled) setHighlighted({ code, html: out });
      } catch {
        if (!cancelled) setHighlighted(null);
      }
    })();
    return () => { cancelled = true; };
  }, [code, language]);

  const html = highlighted && highlighted.code === code ? highlighted.html : null;
  const lineCount = code ? code.split('\n').length : 0;

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div
      data-terminal-code={language}
      className={cn(
        'relative mt-1 overflow-hidden rounded-xl border border-zinc-800/80 dark:border-white/[0.08] bg-[#0e1117] text-zinc-100 shadow-xs',
        className,
      )}
    >
      {prompt && (
        <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] bg-white/[0.02] px-3 py-1.5 font-mono text-[11px] leading-none">
          <div className="flex min-w-0 items-center gap-1.5 truncate">
            <span className="select-none text-zinc-500">~/</span>
            <span className="select-none text-emerald-400/85">$</span>
            <span className="truncate text-zinc-300">{prompt}</span>
          </div>
          <button
            type="button"
            onClick={() => void handleCopy()}
            aria-label={copied ? copiedLabel : copyLabel}
            title={copied ? copiedLabel : copyLabel}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30 [@media(pointer:coarse)]:size-9"
          >
            {copied ? <CopyCheck className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
          </button>
        </div>
      )}
      {!prompt && (
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? copiedLabel : copyLabel}
          title={copied ? copiedLabel : copyLabel}
          className="absolute right-1.5 top-1.5 z-10 inline-flex size-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30 [@media(pointer:coarse)]:size-9"
        >
          {copied ? <CopyCheck className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
        </button>
      )}
      <div className={cn('relative overflow-auto', maxHeightClass)}>
        {html ? (
          <div
            className="text-[11.5px] leading-relaxed [&>pre]:!bg-transparent [&>pre]:px-3 [&>pre]:py-2.5 [&>pre]:m-0 [&>pre]:min-w-full [&>pre]:font-mono"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : (
          <pre className="whitespace-pre px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-zinc-200">{code}</pre>
        )}
        {lineCount > 12 && (
          <div
            aria-hidden
            className="pointer-events-none sticky bottom-0 left-0 right-0 h-6 bg-gradient-to-t from-[#0e1117] to-transparent"
          />
        )}
      </div>
    </div>
  );
});
