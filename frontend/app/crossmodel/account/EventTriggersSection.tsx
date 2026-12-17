'use client';

/**
 * Account → Routines → Real-time Event Triggers (`EventTriggersSection.tsx`).
 *
 * Manages Gmail Pub/Sub, Google Calendar, and Microsoft Graph real-time push
 * watch channels backed by `/api/crossmodel/event-watches` (`eventWatchesApi`):
 *  - Lists active watches with provider badge, friendly label, target resource,
 *    expiry & last-fired timestamps, debounce window, and renewal health.
 *  - "+ New Event Trigger" dialog: provider picker, friendly label, provider-
 *    specific target (Gmail labels / Calendar ID / Microsoft Graph resource),
 *    burst debounce, and target chat picker.
 *  - Renew (`POST /event-watches/:provider/:channelId/renew`) and Remove
 *    (`DELETE /event-watches/:provider/:channelId`) actions.
 *
 * Exports both pure `EventTriggersSectionView` / `EventTriggerCard` (SSR +
 * i18n testable) and connected `EventTriggersSection` (named + default).
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  Calendar,
  Check,
  Copy,
  Loader2,
  Mail,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useLocale, useT } from '@/lib/i18n/client';
import { formatLocalRunTime } from '@/lib/api/routines';
import { crossModelApi } from '@/lib/api/crossmodel';
import {
  eventWatchApiErrorMessage,
  eventWatchesApi,
  type EventWatch,
  type EventWatchProvider,
  type RegisterEventWatchInput,
} from '@/lib/api/event-watches';

export interface TargetChatOption {
  id: string;
  title: string;
}

const PROVIDERS: readonly EventWatchProvider[] = ['gmail', 'google_calendar', 'microsoft_graph'];
const DEBOUNCE_OPTIONS_SEC = [15, 30, 60, 120, 300] as const;

export function eventWatchKey(w: Pick<EventWatch, 'provider' | 'channelId'>): string {
  return `${w.provider}:${w.channelId}`;
}

export function isWatchExpiringSoon(
  w: Pick<EventWatch, 'provider' | 'expiresAt'>,
  nowMs = Date.now(),
): boolean {
  if (!w.expiresAt) return false;
  const exp = Date.parse(w.expiresAt);
  if (!Number.isFinite(exp)) return false;
  const windowMs = w.provider === 'microsoft_graph' ? 12 * 3600_000 : 24 * 3600_000;
  return exp - nowMs <= windowMs;
}

function providerLabelKey(provider: EventWatchProvider) {
  if (provider === 'gmail') return 'triggersProviderGmail' as const;
  if (provider === 'google_calendar') return 'triggersProviderCalendar' as const;
  return 'triggersProviderMicrosoft' as const;
}

function ProviderIcon({ provider, className }: { provider: EventWatchProvider; className?: string }) {
  if (provider === 'google_calendar') return <Calendar className={className} aria-hidden="true" />;
  if (provider === 'gmail') return <Mail className={className} aria-hidden="true" />;
  return <BellRing className={className} aria-hidden="true" />;
}

export interface EventTriggerCardProps {
  watch: EventWatch;
  chatTitle?: string | null;
  busy: boolean;
  nowMs?: number;
  onRenew: (watch: EventWatch) => void;
  onRemove: (watch: EventWatch) => void;
}

export function EventTriggerCard({
  watch,
  chatTitle,
  busy,
  nowMs,
  onRenew,
  onRemove,
}: EventTriggerCardProps) {
  const t = useT('routines');
  const { locale } = useLocale();
  const key = eventWatchKey(watch);
  const providerLabel = t(providerLabelKey(watch.provider));
  const title = watch.name?.trim() || watch.label?.trim() || `${providerLabel} · ${watch.resource}`;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const expiringSoon = isWatchExpiringSoon(watch, nowMs);
  const debounceSec = Math.max(1, Math.round((watch.debounceMs || 30_000) / 1000));

  return (
    <article
      data-testid="event-watch-row"
      data-event-watch={key}
      className="rounded-xl border border-border bg-background p-4 space-y-2.5 transition-colors"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProviderIcon provider={watch.provider} className="size-3.5 text-brand-accent shrink-0" />
            <h4 className="text-sm font-semibold text-foreground truncate">{title}</h4>
            <Badge variant="outline" className="text-[10px]">
              {providerLabel}
            </Badge>
            {watch.renewalError ? (
              <Badge variant="destructive" className="gap-1 text-[10px]" data-testid="event-watch-status-error">
                <AlertTriangle className="size-3" aria-hidden="true" />
                {t('triggersStatusError')}
              </Badge>
            ) : expiringSoon ? (
              <Badge variant="warning" className="text-[10px]" data-testid="event-watch-status-expiring">
                {t('triggersStatusExpiring')}
              </Badge>
            ) : (
              <Badge variant="success" className="text-[10px]" data-testid="event-watch-status-active">
                {t('triggersStatusActive')}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="font-mono text-[11px] text-foreground/90">{watch.resource}</span>
            {watch.accountEmail && (
              <>
                <span aria-hidden="true">·</span>
                <span>{watch.accountEmail}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>{t('triggersTargetChat', { chat: chatTitle?.trim() || t('triggersUnnamedChat') })}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onRenew(watch)}
            aria-label={t('triggersRenewAria')}
            data-testid="event-watch-renew"
            className="h-7 gap-1 px-2.5 text-xs"
          >
            {busy ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3" aria-hidden="true" />}
            {t('triggersRenewButton')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onRemove(watch)}
            aria-label={t('triggersRemoveAria')}
            data-testid="event-watch-remove"
            className="h-7 gap-1 px-2.5 text-xs text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 className="size-3" aria-hidden="true" />
            {t('triggersRemoveButton')}
          </Button>
        </div>
      </div>

      {watch.renewalError && (
        <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive break-words">
          {watch.renewalError}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
        <span data-testid="event-watch-expires">
          {watch.expiresAt
            ? t('triggersExpiresAt', { time: formatLocalRunTime(watch.expiresAt, tz, locale) })
            : t('triggersNoExpiry')}
        </span>
        <span aria-hidden="true">·</span>
        <span data-testid="event-watch-last-fired">
          {watch.lastFiredAt
            ? t('triggersLastFired', { time: formatLocalRunTime(watch.lastFiredAt, tz, locale) })
            : t('triggersNeverFired')}
        </span>
        <span aria-hidden="true">·</span>
        <span>{t('triggersDebounceValue', { seconds: debounceSec })}</span>
        {watch.suppressedCount > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span>{t('triggersCoalescedCount', { count: watch.suppressedCount })}</span>
          </>
        )}
      </div>
    </article>
  );
}

export interface EventTriggersSectionViewProps {
  watches: EventWatch[] | null;
  chatTitles?: ReadonlyMap<string, string>;
  loadError: boolean;
  refreshing: boolean;
  busyKey: string | null;
  nowMs?: number;
  onNewTrigger: () => void;
  onRefresh: () => void;
  onRetry: () => void;
  onRenew: (watch: EventWatch) => void;
  onRemove: (watch: EventWatch) => void;
}

export function EventTriggersSectionView({
  watches,
  chatTitles,
  loadError,
  refreshing,
  busyKey,
  nowMs,
  onNewTrigger,
  onRefresh,
  onRetry,
  onRenew,
  onRemove,
}: EventTriggersSectionViewProps) {
  const t = useT('routines');

  return (
    <section className="space-y-4 max-w-3xl" data-testid="event-triggers-section" aria-label={t('triggersTitle')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 max-w-xl">
          <h3 className="text-base font-semibold text-foreground flex items-center gap-2">
            <BellRing className="size-4 text-brand-accent shrink-0" aria-hidden="true" />
            {t('triggersTitle')}
          </h3>
          <p className="text-xs text-muted-foreground leading-relaxed">{t('triggersSubtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label={t('triggersRefreshAria')}
            className="h-8 gap-1.5 text-xs"
          >
            <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} aria-hidden="true" />
            {t('refreshButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={onNewTrigger}
            data-testid="new-event-trigger-btn"
            className="h-8 gap-1.5 text-xs bg-brand text-brand-foreground hover:bg-brand-hover"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t('triggersNewButton')}
          </Button>
        </div>
      </div>

      {loadError && watches && watches.length > 0 && (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center justify-between gap-2">
          <span>{t('triggersLoadErrorStale')}</span>
          <button type="button" onClick={onRetry} className="underline underline-offset-2 font-medium">
            {t('retryButton')}
          </button>
        </div>
      )}

      {loadError && (!watches || watches.length === 0) ? (
        <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 p-6 text-center space-y-2">
          <p className="text-sm text-destructive font-medium">{t('triggersLoadError')}</p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t('retryButton')}
          </Button>
        </div>
      ) : watches === null ? (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : watches.length === 0 ? (
        <div data-testid="event-triggers-empty" className="rounded-xl border border-dashed border-border p-6 text-center space-y-3">
          <BellRing className="size-6 text-muted-foreground/60 mx-auto" aria-hidden="true" />
          <div className="space-y-1">
            <h4 className="text-sm font-semibold text-foreground">{t('triggersEmptyTitle')}</h4>
            <p className="text-xs text-muted-foreground max-w-md mx-auto leading-relaxed">
              {t('triggersEmptyDescription')}
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            onClick={onNewTrigger}
            className="gap-1.5 bg-brand text-brand-foreground hover:bg-brand-hover"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t('triggersNewButton')}
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          {watches.map((w) => (
            <EventTriggerCard
              key={eventWatchKey(w)}
              watch={w}
              chatTitle={chatTitles?.get(w.targetChatId) ?? null}
              busy={busyKey === eventWatchKey(w)}
              nowMs={nowMs}
              onRenew={onRenew}
              onRemove={onRemove}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export interface EventTriggerCreateDialogProps {
  open: boolean;
  chats: TargetChatOption[];
  loadingChats: boolean;
  onClose: () => void;
  onCreated: (watch: EventWatch) => void;
}

export function EventTriggerCreateDialog({
  open,
  chats,
  loadingChats,
  onClose,
  onCreated,
}: EventTriggerCreateDialogProps) {
  const t = useT('routines');
  const ids = useId();
  const [provider, setProvider] = useState<EventWatchProvider>('google_calendar');
  const [name, setName] = useState('');
  const [targetChatId, setTargetChatId] = useState('');
  const [gmailLabels, setGmailLabels] = useState('INBOX');
  const [gmailEmail, setGmailEmail] = useState('');
  const [gmailTopic, setGmailTopic] = useState('');
  const [calendarId, setCalendarId] = useState('primary');
  const [graphResource, setGraphResource] = useState<'mail' | 'calendar'>('mail');
  const [debounceSec, setDebounceSec] = useState<number>(30);
  const [promptTemplate, setPromptTemplate] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  useEffect(() => {
    if (!open) return;
    setProvider('google_calendar');
    setName('');
    setGmailLabels('INBOX');
    setGmailEmail('');
    setGmailTopic('');
    setCalendarId('primary');
    setGraphResource('mail');
    setDebounceSec(30);
    setPromptTemplate('');
    setSubmitting(false);
    setCreatedToken(null);
    setCopiedToken(false);
  }, [open]);

  useEffect(() => {
    if (!targetChatId && chats.length > 0) {
      setTargetChatId(chats[0].id);
    }
  }, [chats, targetChatId]);

  const handleCopyToken = () => {
    if (!createdToken) return;
    navigator.clipboard.writeText(createdToken).then(() => {
      setCopiedToken(true);
      toast.success(t('triggersTokenCopied'));
    }).catch(() => { /* clipboard unavailable */ });
  };

  const handleSubmit = async () => {
    if (!targetChatId) {
      toast.error(t('triggersErrChatRequired'));
      return;
    }
    const payload: RegisterEventWatchInput = {
      provider,
      targetChatId,
      ...(name.trim() ? { name: name.trim() } : {}),
      debounceMs: debounceSec * 1000,
      ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
    };
    if (provider === 'gmail') {
      const labels = gmailLabels
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (labels.length > 0) payload.labelIds = labels;
      if (gmailEmail.trim()) payload.accountEmail = gmailEmail.trim();
      if (gmailTopic.trim()) payload.topicName = gmailTopic.trim();
    } else if (provider === 'google_calendar') {
      payload.calendarId = calendarId.trim() || 'primary';
    } else {
      payload.resource = graphResource;
    }

    setSubmitting(true);
    try {
      const res = await eventWatchesApi.register(payload);
      onCreated(res.watch);
      toast.success(t('triggersCreatedToast'));
      if (provider === 'gmail' && res.verificationToken) {
        setCreatedToken(res.verificationToken);
      } else {
        onClose();
      }
    } catch (err) {
      toast.error(eventWatchApiErrorMessage(err, t('triggersCreateFailed')));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto" data-testid="event-trigger-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <BellRing className="size-4 text-brand-accent shrink-0" aria-hidden="true" />
            {t('triggersDialogTitle')}
          </DialogTitle>
          <DialogDescription>{t('triggersDialogSubtitle')}</DialogDescription>
        </DialogHeader>

        {createdToken ? (
          <div className="space-y-3 py-1" data-testid="event-trigger-token-once">
            <p className="text-xs font-semibold text-foreground">{t('triggersTokenHeading')}</p>
            <p className="text-[11px] text-muted-foreground leading-relaxed">{t('triggersTokenDescription')}</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-[11px] font-mono break-all">
                {createdToken}
              </code>
              <Button type="button" size="sm" variant="outline" className="h-8 gap-1.5 shrink-0" onClick={handleCopyToken}>
                {copiedToken ? <Check className="size-3.5 text-success" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                {t('triggersCopyToken')}
              </Button>
            </div>
            <div className="flex justify-end pt-1">
              <Button type="button" size="sm" onClick={onClose}>
                {t('done')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3 py-1">
            <div className="space-y-1">
              <p id={`${ids}-provider`} className="text-[11px] font-medium text-foreground">
                {t('triggersFieldProvider')}
              </p>
              <div role="radiogroup" aria-labelledby={`${ids}-provider`} className="flex flex-wrap gap-1.5">
                {PROVIDERS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    role="radio"
                    aria-checked={provider === p}
                    data-trigger-provider={p}
                    onClick={() => setProvider(p)}
                    className={cn(
                      'h-7 px-2.5 rounded-md border text-[11px] transition-colors',
                      provider === p
                        ? 'bg-primary text-primary-foreground border-primary'
                        : 'bg-muted/40 border-border hover:bg-muted',
                    )}
                  >
                    {t(providerLabelKey(p))}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor={`${ids}-name`} className="text-[11px] font-medium text-foreground">
                {t('triggersFieldName')}
              </label>
              <Input
                id={`${ids}-name`}
                data-testid="event-trigger-name"
                className="h-8 text-xs"
                value={name}
                placeholder={t('triggersFieldNamePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            {provider === 'gmail' && (
              <div className="space-y-2.5">
                <div className="space-y-1">
                  <label htmlFor={`${ids}-labels`} className="text-[11px] font-medium text-foreground">
                    {t('triggersFieldGmailLabels')}
                  </label>
                  <Input
                    id={`${ids}-labels`}
                    data-testid="event-trigger-gmail-labels"
                    className="h-8 text-xs font-mono"
                    value={gmailLabels}
                    placeholder={t('triggersFieldGmailLabelsPlaceholder')}
                    onChange={(e) => setGmailLabels(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor={`${ids}-email`} className="text-[11px] font-medium text-foreground">
                    {t('triggersFieldGmailEmail')}
                  </label>
                  <Input
                    id={`${ids}-email`}
                    type="email"
                    className="h-8 text-xs"
                    value={gmailEmail}
                    placeholder={t('triggersFieldGmailEmailPlaceholder')}
                    onChange={(e) => setGmailEmail(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor={`${ids}-topic`} className="text-[11px] font-medium text-foreground">
                    {t('triggersFieldGmailTopic')}
                  </label>
                  <Input
                    id={`${ids}-topic`}
                    data-testid="event-trigger-gmail-topic"
                    className="h-8 text-xs font-mono"
                    value={gmailTopic}
                    placeholder={t('triggersFieldGmailTopicPlaceholder')}
                    onChange={(e) => setGmailTopic(e.target.value)}
                  />
                </div>
              </div>
            )}

            {provider === 'google_calendar' && (
              <div className="space-y-1">
                <label htmlFor={`${ids}-calendar`} className="text-[11px] font-medium text-foreground">
                  {t('triggersFieldCalendarId')}
                </label>
                <Input
                  id={`${ids}-calendar`}
                  data-testid="event-trigger-calendar-id"
                  className="h-8 text-xs font-mono"
                  value={calendarId}
                  placeholder={t('triggersFieldCalendarIdPlaceholder')}
                  onChange={(e) => setCalendarId(e.target.value)}
                />
              </div>
            )}

            {provider === 'microsoft_graph' && (
              <div className="space-y-1">
                <p id={`${ids}-graph-resource`} className="text-[11px] font-medium text-foreground">
                  {t('triggersFieldGraphResource')}
                </p>
                <div role="radiogroup" aria-labelledby={`${ids}-graph-resource`} className="flex flex-wrap gap-1.5">
                  {(['mail', 'calendar'] as const).map((r) => (
                    <button
                      key={r}
                      type="button"
                      role="radio"
                      aria-checked={graphResource === r}
                      data-trigger-graph-resource={r}
                      onClick={() => setGraphResource(r)}
                      className={cn(
                        'h-7 px-2.5 rounded-md border text-[11px] transition-colors',
                        graphResource === r
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'bg-muted/40 border-border hover:bg-muted',
                      )}
                    >
                      {r === 'mail' ? t('triggersGraphMail') : t('triggersGraphCalendar')}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label htmlFor={`${ids}-chat`} className="text-[11px] font-medium text-foreground">
                  {t('triggersFieldTargetChat')}
                </label>
                {loadingChats ? (
                  <p className="text-[11px] text-muted-foreground flex items-center gap-1 h-8">
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    {t('triggersLoadingChats')}
                  </p>
                ) : chats.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground">{t('triggersNoChatsHint')}</p>
                ) : (
                  <select
                    id={`${ids}-chat`}
                    data-testid="event-trigger-chat"
                    value={targetChatId}
                    onChange={(e) => setTargetChatId(e.target.value)}
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                  >
                    {chats.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="space-y-1">
                <label htmlFor={`${ids}-debounce`} className="text-[11px] font-medium text-foreground">
                  {t('triggersFieldDebounce')}
                </label>
                <select
                  id={`${ids}-debounce`}
                  data-testid="event-trigger-debounce"
                  value={String(debounceSec)}
                  onChange={(e) => setDebounceSec(Number(e.target.value))}
                  className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  {DEBOUNCE_OPTIONS_SEC.map((sec) => (
                    <option key={sec} value={String(sec)}>
                      {t('triggersDebounceOption', { seconds: sec })}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor={`${ids}-prompt`} className="text-[11px] font-medium text-foreground">
                {t('triggersFieldPrompt')}
              </label>
              <textarea
                id={`${ids}-prompt`}
                data-testid="event-trigger-prompt"
                rows={2}
                value={promptTemplate}
                placeholder={t('triggersFieldPromptPlaceholder')}
                onChange={(e) => setPromptTemplate(e.target.value)}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>

            <div className="flex flex-col-reverse sm:flex-row gap-2 pt-1">
              <Button type="button" variant="outline" className="sm:flex-1" onClick={onClose} disabled={submitting}>
                {t('triggersCancel')}
              </Button>
              <Button
                type="button"
                data-testid="event-trigger-submit"
                className="sm:flex-1 gap-1.5 bg-brand text-brand-foreground hover:bg-brand-hover"
                onClick={() => void handleSubmit()}
                disabled={submitting || !targetChatId}
              >
                {submitting ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <BellRing className="size-3.5" aria-hidden="true" />
                )}
                {submitting ? t('triggersSubmitting') : t('triggersSubmitButton')}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function EventTriggersSection() {
  const t = useT('routines');
  const [watches, setWatches] = useState<EventWatch[] | null>(null);
  const [chats, setChats] = useState<TargetChatOption[]>([]);
  const [loadingChats, setLoadingChats] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const mountedRef = useRef(true);

  const loadWatches = useCallback(async () => {
    setRefreshing(true);
    try {
      const list = await eventWatchesApi.list();
      if (!mountedRef.current) return;
      setWatches(list);
      setLoadError(false);
    } catch (err: any) {
      if (!mountedRef.current) return;
      if (err?.response?.status === 403 || err?.response?.status === 404) {
        setHidden(true);
        return;
      }
      setLoadError(true);
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, []);

  const loadChats = useCallback(async () => {
    setLoadingChats(true);
    try {
      const data = await crossModelApi.listChats({ limit: 50 });
      if (!mountedRef.current) return;
      const raw = Array.isArray(data) ? data : Array.isArray(data?.chats) ? data.chats : [];
      const opts: TargetChatOption[] = raw
        .filter((c: any) => c && typeof c.id === 'string')
        .map((c: any) => ({
          id: c.id,
          title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : t('triggersUnnamedChat'),
        }));
      setChats(opts);
    } catch {
      if (mountedRef.current) setChats([]);
    } finally {
      if (mountedRef.current) setLoadingChats(false);
    }
  }, [t]);

  useEffect(() => {
    mountedRef.current = true;
    void loadWatches();
    void loadChats();
    return () => { mountedRef.current = false; };
  }, [loadWatches, loadChats]);

  const chatTitles = new Map(chats.map((c) => [c.id, c.title]));

  const handleRenew = useCallback(async (w: EventWatch) => {
    const key = eventWatchKey(w);
    setBusyKey(key);
    try {
      const updated = await eventWatchesApi.renew(w.provider, w.channelId);
      if (!mountedRef.current) return;
      setWatches((prev) =>
        (prev ?? []).map((item) => (eventWatchKey(item) === key ? updated : item)),
      );
      toast.success(t('triggersRenewedToast'));
    } catch (err) {
      if (mountedRef.current) toast.error(eventWatchApiErrorMessage(err, t('triggersRenewFailed')));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  }, [t]);

  const handleRemove = useCallback(async (w: EventWatch) => {
    const key = eventWatchKey(w);
    setBusyKey(key);
    try {
      await eventWatchesApi.remove(w.provider, w.channelId);
      if (!mountedRef.current) return;
      setWatches((prev) => (prev ?? []).filter((item) => eventWatchKey(item) !== key));
      toast.success(t('triggersRemovedToast'));
    } catch (err) {
      if (mountedRef.current) toast.error(eventWatchApiErrorMessage(err, t('triggersRemoveFailed')));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  }, [t]);

  if (hidden) return null;

  return (
    <>
      <Separator className="my-6 max-w-3xl" />
      <EventTriggersSectionView
        watches={watches}
        chatTitles={chatTitles}
        loadError={loadError}
        refreshing={refreshing}
        busyKey={busyKey}
        onNewTrigger={() => {
          if (chats.length === 0) void loadChats();
          setDialogOpen(true);
        }}
        onRefresh={() => void loadWatches()}
        onRetry={() => void loadWatches()}
        onRenew={(w) => void handleRenew(w)}
        onRemove={(w) => void handleRemove(w)}
      />
      <EventTriggerCreateDialog
        open={dialogOpen}
        chats={chats}
        loadingChats={loadingChats}
        onClose={() => setDialogOpen(false)}
        onCreated={(watch) => {
          setWatches((prev) => [watch, ...(prev ?? [])]);
        }}
      />
    </>
  );
}

export default EventTriggersSection;
