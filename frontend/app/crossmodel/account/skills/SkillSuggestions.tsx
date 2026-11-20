'use client';

/**
 * Account → Skills → Suggested (ENG-20). Skills Digby proposed from its own
 * runs (the propose_skill tool) wait here. A suggestion is NEVER live: it does
 * nothing until the owner reviews it — edit the name, description or
 * instructions, see the scan result and the chat it came from — and accepts
 * it (it becomes one of their skills) or rejects it.
 *
 * Instructions are shown as React text, never HTML. States: loading, error
 * with retry, empty, the list, the review panel; recently reviewed below.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Bot, ExternalLink, Loader2, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import {
  SKILL_LIMITS, SKILL_NAME_RE, scanErrorOf, skillApiErrorMessage, skillSuggestionsApi, suggestionChatHref,
  type ScanSummary, type SkillSuggestion, type SkillSuggestionSummary, type UserSkill,
} from '@/lib/api/skills';
import { ScanBadge, ScanFindings } from './SkillScan';

const INPUT =
  'w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-brand-ring aria-[invalid=true]:border-destructive';
const BTN_PRIMARY = 'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs text-brand-foreground disabled:opacity-40';
const BTN_GHOST = 'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-40';

function Provenance({ s }: { s: Pick<SkillSuggestionSummary, 'agent' | 'trigger' | 'sourceChatId'> }) {
  const t = useT('skills');
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
      <Badge variant="info" data-suggested-by={s.agent ? 'agent' : 'digby'}>
        {s.agent ? <Bot aria-hidden="true" /> : <Sparkles aria-hidden="true" />}
        {s.agent ? t('suggestedByAgent', { agent: s.agent.name }) : t('suggestedBy')}
      </Badge>
      <span>{s.trigger === 'user_request' ? t('triggerUserRequest') : t('triggerReusable')}</span>
      {s.sourceChatId && (
        <a href={suggestionChatHref(s.sourceChatId)} className="inline-flex items-center gap-1 text-brand-accent hover:underline">
          <ExternalLink className="size-3" aria-hidden="true" /> {t('openSourceChat')}
        </a>
      )}
    </div>
  );
}

interface ReviewProps {
  suggestion: SkillSuggestion;
  onDone: (outcome: { accepted?: UserSkill; rejected?: boolean; updated?: SkillSuggestion }) => void;
  onCancel: () => void;
}

/** The review panel: edit, see the scan, accept / save draft / reject. */
export function SuggestionReview({ suggestion, onDone, onCancel }: ReviewProps) {
  const t = useT('skills');
  const ids = useId();
  const [name, setName] = useState(suggestion.name);
  const [description, setDescription] = useState(suggestion.description);
  const [body, setBody] = useState(suggestion.body);
  const [scan, setScan] = useState<ScanSummary | null>(suggestion.scan);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'accept' | 'save' | 'reject' | null>(null);

  const draft = () => ({ name: name.trim().toLowerCase(), description: description.trim(), body });
  const validate = (): string | null => {
    const d = draft();
    if (!SKILL_NAME_RE.test(d.name)) return t('nameInvalid');
    if (!d.description || /[\r\n]/.test(d.description) || d.description.length > SKILL_LIMITS.descriptionMax) return t('descriptionRequired');
    if (!d.body.trim()) return t('instructionsRequired');
    return null;
  };
  const changes = () => {
    const d = draft();
    return {
      ...(d.name !== suggestion.name ? { name: d.name } : {}),
      ...(d.description !== suggestion.description ? { description: d.description } : {}),
      ...(d.body !== suggestion.body ? { body: d.body } : {}),
    };
  };
  const fail = (err: unknown) => {
    const blocked = scanErrorOf(err);
    if (blocked) { setScan(blocked.scan); setError(t('scanBlockedTitle')); return; }
    setError(skillApiErrorMessage(err, t('actionFailed')));
  };

  const accept = async () => {
    const invalid = validate();
    if (invalid) { setError(invalid); return; }
    setBusy('accept'); setError(null);
    try {
      const { skill } = await skillSuggestionsApi.accept(suggestion.id, changes());
      onDone({ accepted: skill });
    } catch (err) { fail(err); } finally { setBusy(null); }
  };
  const save = async () => {
    const invalid = validate();
    if (invalid) { setError(invalid); return; }
    const patch = changes();
    if (!Object.keys(patch).length) { onCancel(); return; }
    setBusy('save'); setError(null);
    try {
      const updated = await skillSuggestionsApi.update(suggestion.id, patch);
      setScan(updated.scan);
      onDone({ updated });
    } catch (err) { fail(err); } finally { setBusy(null); }
  };
  const reject = async () => {
    setBusy('reject'); setError(null);
    try {
      await skillSuggestionsApi.reject(suggestion.id);
      onDone({ rejected: true });
    } catch (err) { fail(err); } finally { setBusy(null); }
  };

  return (
    <div data-suggestion-review={suggestion.id} role="group" aria-label={t('reviewAria', { name: suggestion.name })} className="space-y-3 rounded-xl border border-border p-3">
      <Provenance s={suggestion} />
      {suggestion.rationale && (
        <div>
          <p className="text-xs font-medium">{t('whyLabel')}</p>
          <p className="mt-0.5 text-[12px] text-muted-foreground">{suggestion.rationale}</p>
        </div>
      )}
      <div>
        <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium">{t('nameLabel')}</label>
        <input id={`${ids}-name`} value={name} maxLength={SKILL_LIMITS.nameMax} spellCheck={false} autoCapitalize="none"
          onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, '-'))} className={cn(INPUT, 'font-mono')} />
      </div>
      <div>
        <label htmlFor={`${ids}-description`} className="mb-1 block text-xs font-medium">{t('descriptionLabel')}</label>
        <input id={`${ids}-description`} value={description} maxLength={SKILL_LIMITS.descriptionMax} onChange={(e) => setDescription(e.target.value)} className={INPUT} />
      </div>
      <div>
        <label htmlFor={`${ids}-body`} className="mb-1 block text-xs font-medium">{t('instructionsLabel')}</label>
        <textarea id={`${ids}-body`} value={body} rows={10} onChange={(e) => setBody(e.target.value)}
          className={cn(INPUT, 'resize-y font-mono text-[12.5px] leading-relaxed')} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <ScanBadge scan={scan} />
      </div>
      <ScanFindings scan={scan} />
      {error && <p role="alert" className="text-[12px] text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void accept()} disabled={!!busy} className={BTN_PRIMARY}>
          {busy === 'accept' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('accept')}
        </button>
        <button type="button" onClick={() => void save()} disabled={!!busy} className={BTN_GHOST}>
          {busy === 'save' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('saveDraft')}
        </button>
        <button type="button" onClick={() => void reject()} disabled={!!busy} className={cn(BTN_GHOST, 'hover:text-destructive')}>
          {busy === 'reject' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('reject')}
        </button>
        <button type="button" onClick={onCancel} disabled={!!busy} className={BTN_GHOST}>{t('cancel')}</button>
      </div>
    </div>
  );
}

export interface SkillSuggestionsProps {
  /** An accepted suggestion became this skill (the parent refreshes My skills). */
  onAccepted?: (skill: UserSkill) => void;
  /** The pending count changed (the section badge). */
  onPendingCount?: (n: number) => void;
}

export function SkillSuggestions({ onAccepted, onPendingCount }: SkillSuggestionsProps) {
  const t = useT('skills');
  const [pending, setPending] = useState<SkillSuggestionSummary[] | null>(null);
  const [recent, setRecent] = useState<SkillSuggestionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reviewing, setReviewing] = useState<SkillSuggestion | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    skillSuggestionsApi.list()
      .then((r) => { setPending(r.pending); setRecent(r.recent); onPendingCount?.(r.pending.length); })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }, [onPendingCount]);
  useEffect(() => { load(); }, [load]);

  const open = async (s: SkillSuggestionSummary) => {
    setOpening(s.id);
    try { setReviewing(await skillSuggestionsApi.get(s.id)); } catch (err) { toast.error(skillApiErrorMessage(err, t('actionFailed'))); } finally { setOpening(null); }
  };

  const done = (s: SkillSuggestion, outcome: { accepted?: UserSkill; rejected?: boolean; updated?: SkillSuggestion }) => {
    if (outcome.updated) {
      const u = outcome.updated;
      setPending((cur) => (cur ?? []).map((x) => (x.id === u.id ? { ...x, name: u.name, description: u.description, scan: u.scan ? { verdict: u.scan.verdict, counts: u.scan.counts } : null } : x)));
      setReviewing(u);
      toast.success(t('draftSaved'));
      return;
    }
    setReviewing(null);
    if (outcome.accepted) {
      toast.success(t('acceptedToast', { name: outcome.accepted.name }));
      onAccepted?.(outcome.accepted);
    } else if (outcome.rejected) {
      toast.message(t('rejectedToast', { name: s.name }));
    }
    load();
  };

  const removeRecent = async (s: SkillSuggestionSummary) => {
    try {
      await skillSuggestionsApi.remove(s.id);
      setRecent((cur) => cur.filter((x) => x.id !== s.id));
    } catch (err) { toast.error(skillApiErrorMessage(err, t('actionFailed'))); }
  };

  if (loading && !pending) {
    return (
      <div className="flex items-center justify-center py-12 text-muted-foreground" role="status" aria-label={t('suggestedLoading')}>
        <Loader2 className="size-5 animate-spin" aria-hidden="true" />
      </div>
    );
  }
  if (loadError && !pending) return <LoadErrorState message={t('suggestedLoadError')} onRetry={load} retrying={loading} className="py-6" />;

  const list = pending ?? [];
  return (
    <div className="space-y-4" data-skill-suggestions>
      <p className="text-xs text-muted-foreground">{t('suggestedIntro')}</p>
      {list.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-suggestions-empty>{t('suggestedEmpty')}</p>
      ) : (
        <ul className="space-y-1.5" aria-label={t('sectionSuggested')}>
          {list.map((s) => (
            <li key={s.id} data-suggestion-row={s.name}>
              {reviewing?.id === s.id ? (
                <SuggestionReview suggestion={reviewing} onDone={(o) => done(reviewing, o)} onCancel={() => setReviewing(null)} />
              ) : (
                <div className="rounded-lg border border-border px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="min-w-0 truncate font-mono text-xs font-medium">{s.name}</code>
                    <ScanBadge scan={s.scan} />
                    <span className="flex-1" />
                    <button type="button" onClick={() => void open(s)} disabled={opening === s.id} className={BTN_GHOST} aria-label={t('reviewAria', { name: s.name })}>
                      {opening === s.id && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('review')}
                    </button>
                  </div>
                  <p className="mt-1 line-clamp-2 break-words text-[11.5px] text-muted-foreground">{s.description}</p>
                  <div className="mt-1.5"><Provenance s={s} /></div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {recent.length > 0 && (
        <section aria-label={t('recentTitle')}>
          <p className="mb-1.5 text-xs font-medium">{t('recentTitle')}</p>
          <ul className="space-y-1">
            {recent.map((s) => (
              <li key={s.id} data-recent-suggestion={s.name} className="flex flex-wrap items-center gap-2 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs">
                <code className="font-mono">{s.name}</code>
                <Badge variant={s.status === 'accepted' ? 'success' : 'outline'}>{s.status === 'accepted' ? t('statusAccepted') : t('statusRejected')}</Badge>
                <span className="flex-1" />
                <button type="button" onClick={() => void removeRecent(s)} className="text-muted-foreground hover:text-foreground">{t('remove')}</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
