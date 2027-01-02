'use client';

/**
 * Hermes-Plus (P1) — the ready-made template gallery and the "Import a pack"
 * control inside the "Start from a template" dialog (`TemplatePickerDialog`).
 *
 *   GET  /digby/named-agents/templates                 → the curated gallery
 *   POST /digby/named-agents/templates/:templateId/use → one-click chat
 *   POST /digby/named-agents/import                    → a pack file → chat
 *
 * A created chat opens through the caller's own `onStarted` callback (its home
 * chat, same host flow the caller's templates use). Copy lives in the
 * `chatCapabilities` catalog (F1: chats and templates — never the retired
 * nouns), and a refusal (422 safety scan) shows the server's own sentence.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { FileUp, Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { capabilityErrorMessage, type StartedFromTemplate } from '@/lib/api/chat-capabilities';
import {
  namedAgentsApi,
  type AgentPackImportSummary,
  type AgentTemplateSummary,
  type NamedAgent,
} from '@/lib/api/named-agents';
import { useT, type ClientTranslator } from '@/lib/i18n/client';

type T = ClientTranslator<'chatCapabilities'>;

const INPUT = 'w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50';
const BUTTON = 'inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent transition-colors';
const CHIP = 'rounded-md bg-brand-soft/60 px-1.5 py-0.5 font-mono text-[10.5px] text-brand-text';
const BADGE = 'rounded-full bg-muted px-1.5 py-0.5 text-[10.5px] text-ink-3';

/** Hand the created chat to the host's own template flow (its home chat). */
function startChatFor(
  agent: Pick<NamedAgent, 'name' | 'emoji' | 'description' | 'homeChatId'>,
  onStarted: (started: StartedFromTemplate) => void,
): boolean {
  if (!agent.homeChatId) return false;
  onStarted({
    chatId: agent.homeChatId,
    kind: 'template',
    template: { name: agent.name, emoji: agent.emoji ?? null, description: agent.description ?? '', starters: [] },
  });
  return true;
}

/** The import / clone summary: skipped skills, pending credentials, schedule warnings and the proactive note. */
export function PackResultSummary({ imported, warnings, t }: { imported: AgentPackImportSummary; warnings: string[]; t: T }) {
  const lines: string[] = [];
  if (imported.skills.length) lines.push(t('resultSkills', { skills: imported.skills.join(', ') }));
  if (imported.skillsSkipped.length) {
    lines.push(t('resultSkipped', { items: imported.skillsSkipped.map((s) => `${s.name} (${s.reason})`).join('; ') }));
  }
  if (imported.customTools.length) lines.push(t('resultTools', { tools: imported.customTools.join(', ') }));
  if (imported.customToolsPendingCredentials.length) {
    lines.push(t('resultPendingCredentials', {
      items: imported.customToolsPendingCredentials
        .map((c) => `${c.name} (${c.placeholders.map((p) => p.envKey).join(', ')})`)
        .join('; '),
    }));
  }
  if (imported.customToolsSkipped.length) {
    lines.push(t('resultToolsSkipped', { items: imported.customToolsSkipped.map((c) => `${c.name} (${c.reason})`).join('; ') }));
  }
  const scheduleNames = imported.schedules.map((s) => s.name).filter((n): n is string => Boolean(n));
  if (scheduleNames.length) lines.push(t('resultSchedules', { names: scheduleNames.join(', ') }));
  for (const s of imported.schedules) {
    if (s.warning && s.name) lines.push(t('resultScheduleWarning', { name: s.name, warning: s.warning }));
  }
  if (imported.proactive) {
    if (imported.proactive.note) lines.push(t('resultProactiveNote', { note: imported.proactive.note }));
    else if (imported.proactive.applied) lines.push(t('resultProactive'));
  }
  if (warnings.length) lines.push(t('resultWarnings', { items: warnings.join('; ') }));
  const paused = imported.schedules.length > 0 || Boolean(imported.proactive?.applied);
  return (
    <div className="space-y-1" data-testid="pack-result-summary">
      {lines.map((line) => (
        <p key={line} className="text-[11.5px] leading-snug text-ink-2">{line}</p>
      ))}
      {paused && (
        <p className="text-[11.5px] leading-snug text-ink-3" data-testid="pack-result-paused">{t('resultPaused')}</p>
      )}
    </div>
  );
}

export function CuratedTemplatesGallery({
  query = '',
  onStarted,
  onClose,
}: {
  query?: string;
  onStarted: (started: StartedFromTemplate) => void;
  onClose: () => void;
}) {
  const t = useT('chatCapabilities');
  const [state, setState] = useState<'loading' | 'idle' | 'error'>('loading');
  const [templates, setTemplates] = useState<AgentTemplateSummary[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [result, setResult] = useState<{ agent: NamedAgent; template: AgentTemplateSummary; imported: AgentPackImportSummary } | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setState('loading');
    Promise.resolve()
      .then(() => namedAgentsApi.templates())
      .then((gallery) => {
        if (!alive) return;
        setTemplates(gallery?.templates ?? []);
        setState('idle');
      })
      .catch(() => {
        if (alive) setState('error');
      });
    return () => { alive = false; };
  }, [reloadTick]);

  const createFromTemplate = async (tpl: AgentTemplateSummary) => {
    if (busyId) return;
    setBusyId(tpl.id);
    try {
      const res = await namedAgentsApi.useTemplate(tpl.id);
      setResult(res);
      toast.success(t('resultTitle', { name: res.agent.name }));
    } catch (err) {
      toast.error(capabilityErrorMessage(err) ?? t('templateUseFailed'));
    } finally {
      setBusyId(null);
    }
  };

  if (state === 'loading') {
    return (
      <section className="space-y-1.5" data-testid="curated-templates">
        <h3 className="text-[12px] font-medium text-ink-3">{t('curatedTitle')}</h3>
        <p className="flex items-center gap-2 text-xs text-ink-3">
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />{t('loadingTemplates')}
        </p>
      </section>
    );
  }
  if (state === 'error') {
    return (
      <section className="space-y-1.5" data-testid="curated-templates-error" role="alert">
        <h3 className="text-[12px] font-medium text-ink-3">{t('curatedTitle')}</h3>
        <p className="text-xs text-destructive">
          {t('curatedLoadFailed')}{' '}
          <button type="button" className="underline underline-offset-2 hover:text-ink" onClick={() => setReloadTick((n) => n + 1)}>
            {t('retry')}
          </button>
        </p>
      </section>
    );
  }
  if (result) {
    return (
      <section className="space-y-2 rounded-xl border border-line bg-raised p-3" data-testid="curated-template-result">
        <p className="text-[13px] font-medium text-ink">{t('resultTitle', { name: result.agent.name })}</p>
        <PackResultSummary imported={result.imported} warnings={[]} t={t} />
        <button
          type="button"
          className={BUTTON}
          disabled={!result.agent.homeChatId}
          onClick={() => { if (startChatFor(result.agent, onStarted)) onClose(); }}
          data-testid="curated-template-open"
        >
          {t('resultOpenChat')}
        </button>
      </section>
    );
  }
  if (templates.length === 0) return null;

  const q = query.trim().toLowerCase();
  const visible = q
    ? templates.filter((tpl) =>
      tpl.name.toLowerCase().includes(q)
      || tpl.description.toLowerCase().includes(q)
      || tpl.category.toLowerCase().includes(q)
      || tpl.pinnedLibrarySkills.some((skill) => skill.toLowerCase().includes(q)))
    : templates;

  return (
    <section className="space-y-2" data-testid="curated-templates">
      <div>
        <h3 className="text-[12px] font-medium text-ink-3">{t('curatedTitle')}</h3>
        <p className="text-[11px] leading-snug text-muted-foreground/80">{t('curatedHint')}</p>
      </div>
      {visible.length === 0 ? (
        <p className="text-sm text-ink-3" data-testid="curated-templates-no-match">{t('noMatchingTemplates', { q: query.trim() })}</p>
      ) : (
        <ul className="space-y-1.5">
          {visible.map((tpl) => (
            <li key={tpl.id} className="rounded-xl border border-line bg-raised p-3" data-curated-template={tpl.id}>
              <div className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-[15px]">
                  {tpl.emoji}
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13.5px] font-medium text-ink">{tpl.name}</span>
                    <span className={BADGE} data-curated-category>{tpl.category}</span>
                    {tpl.schedule && <span className={BADGE} data-template-badge="weekly">{t('curatedBadgeWeekly')}</span>}
                    {tpl.proactive && <span className={BADGE} data-template-badge="watch">{t('curatedBadgeWatch')}</span>}
                  </div>
                  <p className="text-[12px] leading-snug text-ink-3">{tpl.description}</p>
                  {tpl.pinnedLibrarySkills.length > 0 && (
                    <div className="flex flex-wrap gap-1" data-template-skills>
                      {tpl.pinnedLibrarySkills.map((skill) => (
                        <span key={skill} className={CHIP}>{skill}</span>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className={`${BUTTON} shrink-0`}
                  disabled={Boolean(busyId)}
                  onClick={() => void createFromTemplate(tpl)}
                  data-use-template={tpl.id}
                  aria-label={t('useTemplate') + ': ' + tpl.name}
                >
                  {busyId === tpl.id ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  {busyId === tpl.id ? t('usingTemplate') : t('useTemplate')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function ImportAgentPackPanel({
  onStarted,
  onClose,
}: {
  onStarted: (started: StartedFromTemplate) => void;
  onClose: () => void;
}) {
  const t = useT('chatCapabilities');
  const ids = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ agent: NamedAgent; imported: AgentPackImportSummary; warnings: string[] } | null>(null);

  const onFile = (file: File | undefined) => {
    if (!file) return;
    setError(null);
    const reader = new FileReader();
    reader.onload = () => setText(String(reader.result ?? ''));
    reader.onerror = () => setError(t('importPackFileFailed'));
    reader.readAsText(file);
  };

  const submit = async () => {
    const raw = text.trim();
    if (!raw || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await namedAgentsApi.importPack(raw);
      setResult(res);
      toast.success(t('resultTitle', { name: res.agent.name }));
    } catch (err) {
      setError(capabilityErrorMessage(err) ?? t('importPackFailed'));
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <section className="space-y-2 rounded-xl border border-line bg-raised p-3" data-testid="pack-import-result">
        <p className="text-[13px] font-medium text-ink">{t('resultTitle', { name: result.agent.name })}</p>
        <PackResultSummary imported={result.imported} warnings={result.warnings} t={t} />
        <button
          type="button"
          className={BUTTON}
          disabled={!result.agent.homeChatId}
          onClick={() => { if (startChatFor(result.agent, onStarted)) onClose(); }}
          data-testid="pack-import-open"
        >
          {t('resultOpenChat')}
        </button>
      </section>
    );
  }

  return (
    <section className="space-y-2 border-t border-line pt-3" data-testid="pack-import">
      {!open ? (
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-xl border border-dashed border-line px-3 py-2 text-left text-[12.5px] text-ink-2 hover:border-line-2 hover:bg-hover transition-colors"
          onClick={() => setOpen(true)}
          data-testid="pack-import-open-form"
        >
          <FileUp className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
          <span className="min-w-0 flex-1">{t('importPackTitle')}</span>
        </button>
      ) : (
        <div className="space-y-1.5">
          <p className="text-[12px] font-medium text-ink-3">{t('importPackTitle')}</p>
          <p className="text-[11px] leading-snug text-muted-foreground/80">{t('importPackHint')}</p>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => onFile(e.target.files?.[0])}
            data-testid="pack-import-file"
          />
          <button type="button" className={BUTTON} disabled={busy} onClick={() => fileRef.current?.click()}>
            {t('importPackChooseFile')}
          </button>
          <label htmlFor={`${ids}-pack`} className="block text-[11px] text-muted-foreground">{t('importPackPasteLabel')}</label>
          <textarea
            id={`${ids}-pack`}
            rows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('importPackPastePlaceholder')}
            className={`${INPUT} resize-y font-mono`}
            disabled={busy}
            data-testid="pack-import-text"
          />
          {error && <p role="alert" className="text-[11px] text-destructive" data-testid="pack-import-error">{error}</p>}
          <div className="flex items-center gap-1.5">
            <button type="button" className={BUTTON} disabled={busy || !text.trim()} onClick={() => void submit()} data-testid="pack-import-submit">
              {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Plus className="size-3.5" aria-hidden="true" />}
              {busy ? t('importPackImporting') : t('importPackSubmit')}
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => { setOpen(false); setError(null); }}
            >
              {t('cancel')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
