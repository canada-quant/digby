'use client';

/**
 * CHAT-10 — the "Ran Python" card for a run_python tool call in the chat
 * transcript (rendered by AssistantParts in place of the generic one-line
 * ToolCard). It shows:
 *   - a header in plain English ("Running Python…", "Ran Python", "Ran Python —
 *     failed (exit 1)", "Ran Python — timed out", "Python did not run"), the
 *     elapsed time and how many files the run saved;
 *   - the program, collapsed by default, monospace, with a copy button;
 *   - stdout and stderr, each collapsible; stderr is styled as a warning and
 *     opens by itself when the run failed;
 *   - the saved files: PNG/JPEG charts render inline right under the card (the
 *     transcript's own generated-image part, with Download/Open), everything
 *     else as a FileLinkCard (authed download);
 *   - what was not saved, and why.
 * The result text is parsed by lib/python-run.ts (the backend's layout contract).
 */

import { useState } from 'react';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, Copy, CopyCheck, Loader2, SquareTerminal, TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { MessagePart } from '@/lib/api/coding';
import { parsePythonRunResult, pythonRunLabel, type PythonRunStream } from '@/lib/python-run';
import { FileLinkCard } from '@/components/ui/custom/prompt/file-link-card';

export interface PythonRunCardOpen {
  code?: boolean;
  stdout?: boolean;
  stderr?: boolean;
}

/** The program text of a run_python call (its `code` argument). */
export function pythonRunCode(args: unknown): string {
  const code = args && typeof args === 'object' ? (args as Record<string, unknown>).code : undefined;
  return typeof code === 'string' ? code : '';
}

function CopyCodeButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => toast.error('Failed to copy'));
  };
  return (
    <button
      type="button"
      onClick={copy}
      className="absolute right-1 top-1 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground/70 transition hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [@media(pointer:coarse)]:size-9"
      aria-label={copied ? 'Copied' : 'Copy code'}
      title={copied ? 'Copied!' : 'Copy code'}
    >
      {copied ? <CopyCheck className="size-3.5 text-success-accent" /> : <Copy className="size-3.5" />}
    </button>
  );
}

/** One collapsible block: a toggle line + (when open) its body. */
function Section({ label, open, onToggle, tone, children, testId }: {
  label: string; open: boolean; onToggle: () => void; tone?: 'warn'; children: React.ReactNode; testId: string;
}) {
  return (
    <div data-python-section={testId}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(
          'group inline-flex max-w-full items-center gap-1 py-0.5 text-left text-[11px]',
          tone === 'warn' ? 'text-warn-ink' : 'text-muted-foreground hover:text-ink-2',
        )}
      >
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        {tone === 'warn' && <TriangleAlert className="size-3 shrink-0" aria-hidden />}
        <span className="truncate">{label}</span>
      </button>
      {open && children}
    </div>
  );
}

function streamLabel(name: 'Output' | 'Errors', s: PythonRunStream): string {
  return `${name} · ${s.chars.toLocaleString('en-US')} chars${s.capped ? ' (capped)' : ''}`;
}

export function PythonRunCard({ part, live, defaultOpen }: {
  part: MessagePart;
  /** The call is at the live edge of a streaming turn (no result yet ⇒ running). */
  live?: boolean;
  defaultOpen?: PythonRunCardOpen;
}) {
  const code = pythonRunCode(part.args);
  const resultText = typeof part.result === 'string' ? part.result : '';
  const hasResult = resultText.trim() !== '';
  const running = !hasResult && live === true;
  const parsed = hasResult ? parsePythonRunResult(resultText) : null;
  const failed = !!parsed && (parsed.status === 'error' || parsed.status === 'timeout' || parsed.status === 'killed');
  const refused = parsed?.status === 'refused';
  const [codeOpen, setCodeOpen] = useState(defaultOpen?.code ?? false);
  const [stdoutOpen, setStdoutOpen] = useState(defaultOpen?.stdout ?? false);
  const [stderrOpen, setStderrOpen] = useState(defaultOpen?.stderr ?? failed);
  const label = !hasResult && !running ? 'Ran Python — no result was recorded' : pythonRunLabel(parsed, { running });
  const inlineImages = parsed?.files.filter((f) => f.inline) ?? [];
  const fileCards = parsed?.files.filter((f) => !f.inline) ?? [];
  const meta = [
    parsed?.elapsed ?? '',
    parsed && parsed.files.length ? `${parsed.files.length} file${parsed.files.length === 1 ? '' : 's'} saved` : '',
  ].filter(Boolean).join(' · ');
  const state = running ? 'running' : !hasResult ? 'no-result' : refused ? 'refused' : failed ? 'failed' : 'ok';

  return (
    <div className="my-1 rounded-lg border border-line px-2.5 py-1.5 text-xs" data-python-run={state}>
      <div className="flex items-center gap-1.5">
        {running
          ? <Loader2 className="size-3.5 shrink-0 animate-spin text-ink-3" aria-hidden />
          : <SquareTerminal className={cn('size-3.5 shrink-0', failed || refused ? 'text-destructive' : 'text-ink-3')} aria-hidden />}
        <span className={cn('flex-1 truncate text-[12px]', failed || refused ? 'text-destructive' : 'text-ink-2')}>{label}</span>
        {meta && <span className="shrink-0 text-[10.5px] text-muted-foreground">{meta}</span>}
      </div>

      {refused && parsed && (
        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-muted-foreground">{parsed.headline}</p>
      )}

      <div className="mt-0.5 space-y-0.5">
        {code && (
          <Section label="Code" open={codeOpen} onToggle={() => setCodeOpen((o) => !o)} testId="code">
            <div className="relative mt-0.5">
              <pre className="max-h-80 overflow-auto whitespace-pre rounded-md border border-line bg-muted/40 py-1.5 pl-2 pr-8 font-mono text-[11px] leading-relaxed text-foreground/90">{code}</pre>
              <CopyCodeButton text={code} />
            </div>
          </Section>
        )}

        {parsed?.stdout && parsed.stdout.chars > 0 && (
          <Section label={streamLabel('Output', parsed.stdout)} open={stdoutOpen} onToggle={() => setStdoutOpen((o) => !o)} testId="stdout">
            <pre className="mt-0.5 max-h-72 overflow-auto whitespace-pre rounded-md border border-line bg-muted/40 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-foreground/90">{parsed.stdout.text}</pre>
          </Section>
        )}

        {parsed?.stderr && parsed.stderr.chars > 0 && (
          <Section label={streamLabel('Errors', parsed.stderr)} open={stderrOpen} onToggle={() => setStderrOpen((o) => !o)} tone="warn" testId="stderr">
            <pre className="mt-0.5 max-h-72 overflow-auto whitespace-pre rounded-md border border-warn/60 bg-warn/10 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-warn-ink">{parsed.stderr.text}</pre>
          </Section>
        )}

        {fileCards.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1" data-python-files="">
            {fileCards.map((f) => (
              <FileLinkCard key={f.fileId} filename={f.filename} target={{ kind: 'generated', id: f.fileId }} />
            ))}
          </div>
        )}
        {inlineImages.length > 0 && (
          <p className="pt-0.5 text-[10.5px] text-muted-foreground">
            {inlineImages.length === 1 ? `${inlineImages[0].filename} is shown below.` : `${inlineImages.length} images are shown below.`}
          </p>
        )}
        {parsed && parsed.skipped.length > 0 && (
          <ul className="pt-0.5 text-[10.5px] text-muted-foreground" data-python-skipped="">
            {parsed.skipped.map((s) => <li key={s.filename} className="break-words">Not saved: {s.filename} — {s.reason}</li>)}
          </ul>
        )}
        {parsed?.truncatedView && (
          <p className="pt-0.5 text-[10.5px] text-muted-foreground">Output shortened in this view.</p>
        )}
      </div>
    </div>
  );
}
