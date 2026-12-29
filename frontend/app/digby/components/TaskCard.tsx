'use client';

/**
 * TaskCard — the ONE live status surface for a task's lifecycle in the chat it
 * was asked in (cohesive chat, 2026-09-28; contract lib/task-card.ts, backend
 * twin chat-agent/task-events.ts). It replaces prose like "Deck build is
 * staged and waiting on your one click" with harness facts only:
 *
 *   status glyph · title · kind · status · clock (+ steps / receipts / spend /
 *   ETA in full debug mode) · deliverables (files, PRs, canvases) · lightweight
 *   inline actions.
 *
 * Styled as a clean, containerless inline trace (no heavy bordered card chrome
 * or noisy pill badges) so background work reads naturally alongside Digby's
 * ThinkingBlock and minimal activity lines. Active (`running` / `waiting_user`)
 * tasks hoist to the most recent bottom of the transcript in CodeSessionView
 * and settle back inline once done or failed.
 *
 * TaskResultSection is the sub-session view's "Result" block: the same
 * artifacts + links at the top of a finished session, matching the same quiet
 * hairline aesthetic.
 */

import { createContext, useContext, useEffect, useState } from 'react';
import { useMinimalView } from '@/lib/view-mode';
import {
  ArrowDownToLine, ArrowUpRight, Check, ChevronDown, ChevronRight, CircleAlert, ExternalLink, FileText,
  GitPullRequest, HelpCircle, LayoutTemplate, MessageSquare,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  OPEN_RESULT_LABEL, OPEN_SESSION_LABEL, REPLY_BELOW_LABEL, RESULT_SECTION_LABEL,
  TASK_KIND_LABEL, TASK_STATUS_LABEL, formatBytes, formatDurationShort, formatSpend,
  type TaskArtifact, type TaskEventPayload,
} from '@/lib/task-card';

export interface TaskCardActions {
  /** Jump to the assistant row the result was posted as. */
  openResult?: (messageId: string) => void;
  /** Focus the composer (a 'waiting_user' card asks the user to reply). */
  focusComposer?: () => void;
  /** Open the spawned sub-session (kind 'session'). */
  openChat?: (chatId: string) => void;
}

export const TaskCardActionsContext = createContext<TaskCardActions>({});

/** Isolated 1 s clock for the running card — never re-renders the transcript. */
function ElapsedSince({ since }: { since: string }) {
  const start = Date.parse(since);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);
  if (!Number.isFinite(start)) return null;
  return <>{formatDurationShort(now - start)}</>;
}

function StatusGlyph({ status }: { status: TaskEventPayload['status'] }) {
  if (status === 'running') {
    return (
      <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden>
        <span className="dg-pulse size-1.5 rounded-full bg-ink-2" />
      </span>
    );
  }
  if (status === 'done') return <Check className="size-3.5 shrink-0 text-ok" aria-hidden />;
  if (status === 'failed') return <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden />;
  return <HelpCircle className="size-3.5 shrink-0 text-warn-ink" aria-hidden />;
}

function KindLabel({ kind }: { kind: TaskEventPayload['kind'] }) {
  return (
    <span data-task-kind={kind} className="text-[11.5px] text-ink-3 select-none">
      {TASK_KIND_LABEL[kind]}
    </span>
  );
}

function StatusLabel({ status }: { status: TaskEventPayload['status'] }) {
  if (status === 'running') {
    return <span data-task-status="running" className="text-[11.5px] text-ink-3 select-none">{TASK_STATUS_LABEL.running}</span>;
  }
  if (status === 'done') {
    return <span data-task-status="done" className="text-[11.5px] text-ok select-none">{TASK_STATUS_LABEL.done}</span>;
  }
  if (status === 'failed') {
    return <span data-task-status="failed" className="text-[11.5px] text-destructive select-none">{TASK_STATUS_LABEL.failed}</span>;
  }
  return <span data-task-status="waiting_user" className="text-[11.5px] font-medium text-warn-ink select-none">{TASK_STATUS_LABEL.waiting_user}</span>;
}

function ArtifactIcon({ kind }: { kind: TaskArtifact['kind'] }) {
  if (kind === 'pr') return <GitPullRequest className="size-3 shrink-0 text-ink-3" />;
  if (kind === 'canvas') return <LayoutTemplate className="size-3 shrink-0 text-ink-3" />;
  return <FileText className="size-3 shrink-0 text-ink-3" />;
}

/** The deliverables list — files download, PRs open in a new tab, canvases open their link. */
export function TaskArtifactList({ artifacts, className }: { artifacts: TaskArtifact[]; className?: string }) {
  if (!artifacts.length) return null;
  return (
    <ul data-task-artifacts className={cn('space-y-1', className)}>
      {artifacts.map((a, i) => {
        const size = formatBytes(a.bytes);
        const label = (
          <>
            <ArtifactIcon kind={a.kind} />
            <span className="truncate min-w-0">{a.name}</span>
            {size && <span className="shrink-0 text-[10.5px] text-ink-3/80 tabular-nums">{size}</span>}
          </>
        );
        if (!a.url) {
          return <li key={`${a.kind}:${a.name}:${i}`} className="flex items-center gap-1.5 text-xs text-ink-2 min-w-0">{label}</li>;
        }
        const external = a.kind === 'pr' || /^https?:\/\//i.test(a.url);
        return (
          <li key={`${a.kind}:${a.name}:${i}`} className="min-w-0">
            <a
              href={a.url}
              {...(a.kind === 'file' && !external ? { download: a.name } : {})}
              {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
              data-task-artifact={a.kind}
              className="inline-flex max-w-full items-center gap-1.5 text-xs text-ink underline decoration-line-2 underline-offset-[3px] hover:decoration-ink-3 min-w-0"
            >
              {label}
              {a.kind === 'file' && !external ? <ArrowDownToLine className="size-3 shrink-0 opacity-70" /> : <ExternalLink className="size-3 shrink-0 opacity-70" />}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

export interface TaskCardProps {
  task: TaskEventPayload;
}

export function TaskCard({ task }: TaskCardProps) {
  const actions = useContext(TaskCardActionsContext);
  // Minimal view (2026-10-16): title, status, result files and the actions — no steps, receipts, spend or ETA.
  const minimal = useMinimalView();
  const running = task.status === 'running';
  const waiting = task.status === 'waiting_user';
  const failed = task.status === 'failed';
  const settled = task.status === 'done' || failed;
  const spend = formatSpend(task.spendUsd);
  const started = Date.parse(task.startedAt);
  const updated = Date.parse(task.updatedAt);
  const took = settled && Number.isFinite(started) && Number.isFinite(updated) && updated >= started ? formatDurationShort(updated - started) : '';
  const startedLabel = Number.isFinite(started) ? new Date(started).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const showArtifacts = task.artifacts.length > 0;

  const hasDebugFacts = !minimal && (
    task.steps.total > 0 || task.receipts.total > 0 || !!spend || (!!task.etaText && !settled)
  );
  const hasChildLink = Boolean(task.childChatId && typeof actions.openChat === 'function');
  const hasHeaderLinks = Boolean(task.resultMessageId || hasChildLink);
  const hasBody = hasDebugFacts || Boolean(task.note) || showArtifacts || waiting;
  const accentBar = waiting || failed;

  return (
    <div
      data-task-card={task.status}
      data-task-id={task.taskId}
      className={cn(
        'my-1.5 py-0.5 font-sans text-[12.5px] leading-5 [contain:layout_style]',
        waiting && 'border-l-2 border-warn/70 pl-3',
        failed && 'border-l-2 border-destructive/60 pl-3',
      )}
    >
      {/* Compact single-line header — subtle status glyph, title, muted metadata, and ghost inline actions. */}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0">
        <StatusGlyph status={task.status} />
        <span
          className={cn(
            'truncate min-w-0 text-[13px] font-medium leading-5',
            running ? 'dg-shimmer' : 'text-ink-2',
          )}
          title={task.title}
        >
          {task.title}
        </span>
        <span className="text-ink-3/50 select-none" aria-hidden>·</span>
        <KindLabel kind={task.kind} />
        <span className="text-ink-3/50 select-none" aria-hidden>·</span>
        <StatusLabel status={task.status} />
        {startedLabel && (
          <>
            <span className="text-ink-3/50 select-none" aria-hidden>·</span>
            <span data-task-clock className="inline-flex items-center gap-1 text-[11.5px] text-ink-3 tabular-nums select-none">
              <span>Started {startedLabel}</span>
              {running && (
                <>
                  <span aria-hidden>·</span>
                  <span className="inline-block min-w-[3.2ch]"><ElapsedSince since={task.startedAt} /></span>
                </>
              )}
              {took && (
                <>
                  <span aria-hidden>·</span>
                  <span>took {took}</span>
                </>
              )}
            </span>
          </>
        )}
        {hasHeaderLinks && (
          <div className="ml-auto flex flex-wrap items-center gap-2 pl-2">
            {task.resultMessageId && (
              <button
                type="button"
                data-task-action="open-result"
                onClick={() => { if (task.resultMessageId) actions.openResult?.(task.resultMessageId); }}
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11.5px] font-medium text-ink-2 hover:bg-hover/70 hover:text-ink transition-colors cursor-pointer"
              >
                <ChevronDown className="size-3 shrink-0" />
                {OPEN_RESULT_LABEL}
              </button>
            )}
            {hasChildLink && (
              <button
                type="button"
                data-task-action="open-session"
                onClick={() => { if (task.childChatId) actions.openChat?.(task.childChatId); }}
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11.5px] text-ink-3 hover:bg-hover/70 hover:text-ink transition-colors cursor-pointer"
              >
                {OPEN_SESSION_LABEL}
                <ArrowUpRight className="size-3 shrink-0 opacity-75" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Subtle hairline trace branch — aligns directly beneath the status glyph (zero outer box). */}
      {hasBody && (
        <div className={cn('mt-1 space-y-1', !accentBar && 'ml-[6.5px] border-l border-line/70 pl-3.5')}>
          {/* Full-view harness telemetry — every number here is the server's, never the model's. */}
          {hasDebugFacts && (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-ink-3 tabular-nums">
              {task.steps.total > 0 && <span data-task-steps>Steps {task.steps.done}/{task.steps.total}</span>}
              {task.receipts.total > 0 && <span data-task-receipts>Receipts {task.receipts.ok}/{task.receipts.total}</span>}
              {spend && <span data-task-spend>{spend}</span>}
              {task.etaText && !settled && <span data-task-eta className="text-ink-2">{task.etaText}</span>}
            </div>
          )}

          {/* A note the harness attached — for waiting_user it is the question itself. */}
          {task.note && (
            <div
              data-task-note
              className={cn(
                'whitespace-pre-wrap break-words leading-snug',
                running ? 'text-[12.5px] text-ink-3' : waiting ? 'text-[12.5px] text-ink' : failed ? 'text-[12.5px] text-destructive/90' : 'text-[12px] text-ink-3',
              )}
            >
              {task.note}
            </div>
          )}

          {showArtifacts && <TaskArtifactList artifacts={task.artifacts} className="pt-0.5" />}

          {waiting && (
            <div className="pt-1">
              <button
                type="button"
                data-task-action="reply"
                onClick={() => actions.focusComposer?.()}
                className="inline-flex items-center gap-1 rounded-full bg-send px-3 py-1 text-[11.5px] font-medium text-send-ink hover:bg-send/90 transition-colors cursor-pointer"
              >
                <MessageSquare className="size-3" /> {REPLY_BELOW_LABEL}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The sub-session view's Result section: shown at the top of a finished
 * session (same artifacts + links as the parent's card) so the deliverable is
 * the first thing a visitor sees — not a status line. Collapsible; open by
 * default.
 */
export function TaskResultSection({ task, defaultOpen = true }: { task: TaskEventPayload; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const actions = useContext(TaskCardActionsContext);
  const failed = task.status === 'failed';
  const count = task.artifacts.length;
  const summary = failed
    ? 'The run did not finish'
    : count ? `${count} deliverable${count === 1 ? '' : 's'}` : 'No files handed back';
  return (
    <section
      data-task-result={task.status}
      className={cn('mb-3 rounded-lg border px-3 py-2 text-xs', failed ? 'border-destructive/40 bg-destructive/6 dark:bg-destructive/8' : 'border-success-border bg-success-soft/40')}
    >
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className="w-full flex items-center gap-1.5 text-left"
      >
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        {failed ? <CircleAlert className="size-3.5 shrink-0 text-destructive" /> : <Check className="size-3.5 shrink-0 text-success-strong" />}
        <span className="font-medium text-foreground">{RESULT_SECTION_LABEL}</span>
        <span className="text-muted-foreground truncate min-w-0">· {task.title} · {summary}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {task.note && <p className="whitespace-pre-wrap break-words text-muted-foreground leading-relaxed">{task.note}</p>}
          <TaskArtifactList artifacts={task.artifacts} />
          {task.resultMessageId && actions.openResult && (
            <button
              type="button"
              data-task-action="open-result"
              onClick={() => { if (task.resultMessageId) actions.openResult?.(task.resultMessageId); }}
              className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted transition-colors"
            >
              <ChevronDown className="size-3" /> {OPEN_RESULT_LABEL}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
