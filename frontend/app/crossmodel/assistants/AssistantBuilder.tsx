'use client';

/**
 * The assistant BUILDER (CHAT-11): name, avatar, description, instructions,
 * up to four conversation starters, knowledge from the owner's own knowledge
 * base, an optional narrowing of the tools, who can use it — and, for an
 * ADMIN only, the model (owner decision 2026-11-19: model choice is admin-only
 * in every view). A live preview shows the new chat exactly as a user will
 * first see it.
 *
 * Instructions and starters are shown as React text — never rendered as HTML.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, FileText, Loader2, Lock, Search, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  assistantApiErrorMessage,
  assistantsApi,
  type Assistant,
  type AssistantBuilderMeta,
  type AssistantVisibility,
} from '@/lib/api/assistants';
import {
  ASSISTANT_LIMITS,
  EMOJI_CHOICES,
  VISIBILITY_LABELS,
  cleanStarters,
  draftFromAssistant,
  draftToInput,
  emptyDraft,
  toolsSummary,
  validateAssistantDraft,
  type AssistantDraft,
  type AssistantDraftErrors,
} from '@/lib/assistants';
import { AssistantAvatar, BTN_GHOST, BTN_PRIMARY } from './AssistantCard';

const INPUT =
  'w-full rounded-md border border-line bg-transparent px-2.5 py-1.5 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand-ring ' +
  'aria-[invalid=true]:border-destructive';
const LEGEND = 'mb-1 text-[13px] font-semibold text-ink';
const HELP = 'mt-1 text-[11.5px] text-ink-3';

export interface AssistantBuilderProps {
  meta: AssistantBuilderMeta;
  /** The assistant being edited; omitted for a new one. */
  initial?: Assistant;
  onSaved: (a: Assistant, created: boolean) => void;
  onCancel: () => void;
}

/** The live preview: the empty chat as a user first sees it. */
export function AssistantPreview({ draft, toolLabels, knowledgeCount }: { draft: AssistantDraft; toolLabels: ReadonlyMap<string, string>; knowledgeCount: number }) {
  const starters = cleanStarters(draft.starters);
  const name = draft.name.trim() || 'Your assistant';
  return (
    <section aria-label="Preview of a new chat with this assistant" data-assistant-preview className="rounded-xl border border-line bg-background p-5">
      <p className="mb-4 text-[11px] font-medium uppercase tracking-[0.06em] text-ink-3">Preview</p>
      <div className="flex flex-col items-center gap-3 text-center">
        <AssistantAvatar emoji={draft.emoji.trim() || null} name={name} size="lg" />
        <p className="text-[19px] font-semibold leading-tight text-ink" data-preview-name>{name}</p>
        {draft.description.trim() && (
          <p className="max-w-sm whitespace-pre-wrap break-words text-[13px] text-ink-2" data-preview-description>{draft.description.trim()}</p>
        )}
      </div>
      {starters.length > 0 ? (
        <ul className="mt-5 grid gap-2 sm:grid-cols-2" aria-label="Conversation starters">
          {starters.map((s) => (
            <li key={s} data-preview-starter className="rounded-lg border border-line bg-raised px-3 py-2 text-left text-[12.5px] leading-snug text-ink">
              {s}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-5 text-center text-[12px] text-ink-3">Add conversation starters to give people a quick way in.</p>
      )}
      <dl className="mt-5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-line pt-3 text-[11.5px]">
        <dt className="text-ink-3">Tools</dt>
        <dd className="text-ink-2" data-preview-tools>{toolsSummary(draft.toolGroups, toolLabels)}</dd>
        <dt className="text-ink-3">Knowledge</dt>
        <dd className="text-ink-2">{knowledgeCount === 0 ? 'None' : `${knowledgeCount} document${knowledgeCount === 1 ? '' : 's'}`}</dd>
        <dt className="text-ink-3">Who can use it</dt>
        <dd className="text-ink-2">{VISIBILITY_LABELS[draft.visibility].label}</dd>
      </dl>
    </section>
  );
}

export function AssistantBuilder({ meta, initial, onSaved, onCancel }: AssistantBuilderProps) {
  const ids = useId();
  const isAdmin = meta.isAdmin === true;
  const isOwner = !initial || initial.isOwner;
  const [draft, setDraft] = useState<AssistantDraft>(() => (initial ? draftFromAssistant(initial) : emptyDraft()));
  const [errors, setErrors] = useState<AssistantDraftErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [docQuery, setDocQuery] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  const instructionsRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { nameRef.current?.focus(); }, []);

  const set = <K extends keyof AssistantDraft>(key: K, value: AssistantDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const toolLabels = useMemo(() => new Map(meta.toolGroups.map((g) => [g.id, g.label])), [meta.toolGroups]);
  const docs = useMemo(() => meta.documents ?? [], [meta.documents]);
  const filteredDocs = useMemo(() => {
    const q = docQuery.trim().toLowerCase();
    return q ? docs.filter((d) => d.name.toLowerCase().includes(q)) : docs;
  }, [docs, docQuery]);
  const knowledgeCount = isOwner ? draft.knowledgeDocumentIds.length : (initial?.knowledgeCount ?? 0);
  const workspaces = meta.workspaces ?? [];

  const toggleDoc = (id: string) => setDraft((d) => {
    const has = d.knowledgeDocumentIds.includes(id);
    if (!has && d.knowledgeDocumentIds.length >= ASSISTANT_LIMITS.knowledgeMax) return d;
    return { ...d, knowledgeDocumentIds: has ? d.knowledgeDocumentIds.filter((x) => x !== id) : [...d.knowledgeDocumentIds, id] };
  });
  const toggleGroup = (id: string) => setDraft((d) => {
    const cur = d.toolGroups ?? [];
    return { ...d, toolGroups: cur.includes(id) ? cur.filter((g) => g !== id) : [...cur, id] };
  });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const errs = validateAssistantDraft(draft);
    setErrors(errs);
    setFormError(null);
    if (errs.name) { nameRef.current?.focus(); return; }
    if (errs.instructions) { instructionsRef.current?.focus(); return; }
    if (Object.keys(errs).length) return;
    setSaving(true);
    try {
      const body = draftToInput(draft, { isAdmin, isOwner });
      const saved = initial ? await assistantsApi.update(initial.id, body) : await assistantsApi.create(body);
      onSaved(saved, !initial);
    } catch (err) {
      setFormError(assistantApiErrorMessage(err, 'Could not save the assistant. Try again.'));
    } finally {
      setSaving(false);
    }
  };

  const fieldError = (key: keyof AssistantDraftErrors) => errors[key]
    ? <p id={`${ids}-${key}-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{errors[key]}</p>
    : null;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,380px)]" data-assistant-builder={initial ? 'edit' : 'new'}>
      <form onSubmit={submit} noValidate aria-label={initial ? `Edit ${initial.name}` : 'New assistant'} className="min-w-0 space-y-7">
        {/* Identity */}
        <fieldset className="space-y-3">
          <legend className={LEGEND}>Basics</legend>
          <div>
            <span id={`${ids}-emoji-label`} className="mb-1 block text-xs font-medium text-ink">Avatar</span>
            <div role="radiogroup" aria-labelledby={`${ids}-emoji-label`} className="flex flex-wrap items-center gap-1.5">
              {EMOJI_CHOICES.map((e) => (
                <button
                  key={e}
                  type="button"
                  role="radio"
                  aria-checked={draft.emoji === e}
                  aria-label={`Avatar ${e}`}
                  onClick={() => set('emoji', e)}
                  className={cn(
                    'flex size-9 items-center justify-center rounded-lg border text-[18px] transition-colors [@media(pointer:coarse)]:size-11',
                    draft.emoji === e ? 'border-brand bg-brand-soft' : 'border-line hover:bg-hover',
                  )}
                >
                  {e}
                </button>
              ))}
              <label htmlFor={`${ids}-emoji`} className="sr-only">Custom avatar emoji</label>
              <input
                id={`${ids}-emoji`}
                value={EMOJI_CHOICES.includes(draft.emoji as (typeof EMOJI_CHOICES)[number]) ? '' : draft.emoji}
                maxLength={ASSISTANT_LIMITS.emojiMax}
                placeholder="Other"
                onChange={(e) => set('emoji', e.target.value)}
                aria-invalid={!!errors.emoji}
                className={cn(INPUT, 'w-20 text-center')}
              />
            </div>
            {fieldError('emoji')}
          </div>
          <div>
            <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium text-ink">Name</label>
            <input
              ref={nameRef}
              id={`${ids}-name`}
              value={draft.name}
              maxLength={ASSISTANT_LIMITS.nameMax}
              placeholder="e.g. Brand writer"
              onChange={(e) => set('name', e.target.value)}
              aria-invalid={!!errors.name}
              aria-describedby={errors.name ? `${ids}-name-error` : undefined}
              className={INPUT}
            />
            {fieldError('name')}
          </div>
          <div>
            <label htmlFor={`${ids}-description`} className="mb-1 block text-xs font-medium text-ink">Description</label>
            <textarea
              id={`${ids}-description`}
              value={draft.description}
              rows={2}
              maxLength={ASSISTANT_LIMITS.descriptionMax}
              placeholder="What it helps with, in a sentence."
              onChange={(e) => set('description', e.target.value)}
              aria-invalid={!!errors.description}
              aria-describedby={`${ids}-description-help${errors.description ? ` ${ids}-description-error` : ''}`}
              className={cn(INPUT, 'resize-y')}
            />
            <p id={`${ids}-description-help`} className={cn(HELP, 'text-right tabular-nums')}>{draft.description.length} / {ASSISTANT_LIMITS.descriptionMax}</p>
            {fieldError('description')}
          </div>
        </fieldset>

        {/* Instructions */}
        <fieldset>
          <legend className={LEGEND}>Instructions</legend>
          <label htmlFor={`${ids}-instructions`} className="sr-only">Instructions</label>
          <textarea
            ref={instructionsRef}
            id={`${ids}-instructions`}
            value={draft.instructions}
            rows={8}
            maxLength={ASSISTANT_LIMITS.instructionsMax}
            placeholder={'e.g. You write in our brand voice: warm, plain, no jargon. Use British spelling. Keep posts under 120 words.'}
            onChange={(e) => set('instructions', e.target.value)}
            aria-invalid={!!errors.instructions}
            aria-describedby={`${ids}-instructions-help${errors.instructions ? ` ${ids}-instructions-error` : ''}`}
            className={cn(INPUT, 'resize-y leading-relaxed')}
          />
          <p id={`${ids}-instructions-help`} className={cn(HELP, 'flex justify-between gap-3')}>
            <span>Standing instructions for every chat with this assistant. A person&apos;s own chat instructions still come first for them.</span>
            <span className="shrink-0 tabular-nums">{draft.instructions.length.toLocaleString('en-US')} / {ASSISTANT_LIMITS.instructionsMax.toLocaleString('en-US')}</span>
          </p>
          {fieldError('instructions')}
        </fieldset>

        {/* Starters */}
        <fieldset aria-describedby={`${ids}-starters-help`}>
          <legend className={LEGEND}>Conversation starters</legend>
          <p id={`${ids}-starters-help`} className="mb-2 text-[11.5px] text-ink-3">Up to {ASSISTANT_LIMITS.startersMax}. They appear in a new chat; one click sends it.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {draft.starters.map((s, i) => (
              <div key={i}>
                <label htmlFor={`${ids}-starter-${i}`} className="sr-only">Starter {i + 1}</label>
                <input
                  id={`${ids}-starter-${i}`}
                  value={s}
                  maxLength={ASSISTANT_LIMITS.starterMax}
                  placeholder={i === 0 ? 'e.g. Draft a launch post' : `Starter ${i + 1}`}
                  onChange={(e) => set('starters', draft.starters.map((x, j) => (j === i ? e.target.value : x)))}
                  className={INPUT}
                />
              </div>
            ))}
          </div>
          {fieldError('starters')}
        </fieldset>

        {/* Knowledge */}
        <fieldset>
          <legend className={LEGEND}>Knowledge</legend>
          {isOwner ? (
            <>
              <p className="mb-2 text-[11.5px] text-ink-3">
                Pick documents from your knowledge base. Chats with this assistant search only these. People you share it with get answers from them, but can&apos;t open or download them.
              </p>
              {docs.length === 0 ? (
                <p className="rounded-lg border border-dashed border-line px-3 py-3 text-[12px] text-ink-3">
                  Your knowledge base is empty. Add documents to a project (or from Files), then pick them here.
                </p>
              ) : (
                <>
                  {docs.length > 8 && (
                    <div className="relative mb-2">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" aria-hidden="true" />
                      <label htmlFor={`${ids}-doc-search`} className="sr-only">Search your documents</label>
                      <input id={`${ids}-doc-search`} value={docQuery} onChange={(e) => setDocQuery(e.target.value)} placeholder="Search your documents" className={cn(INPUT, 'pl-8')} />
                    </div>
                  )}
                  <ul className="max-h-56 space-y-0.5 overflow-y-auto rounded-lg border border-line p-1" aria-label="Your knowledge-base documents">
                    {filteredDocs.map((d) => {
                      const checked = draft.knowledgeDocumentIds.includes(d.id);
                      const full = !checked && draft.knowledgeDocumentIds.length >= ASSISTANT_LIMITS.knowledgeMax;
                      return (
                        <li key={d.id}>
                          <label className={cn('flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[12.5px] hover:bg-hover', full && 'cursor-not-allowed opacity-50')}>
                            <input type="checkbox" checked={checked} disabled={full} onChange={() => toggleDoc(d.id)} className="size-3.5 accent-(--color-brand)" />
                            <FileText className="size-3.5 flex-shrink-0 text-ink-3" aria-hidden="true" />
                            <span className="min-w-0 flex-1 truncate text-ink">{d.name}</span>
                            {d.status !== 'ready' && <span className="text-[10.5px] text-ink-3">{d.status}</span>}
                          </label>
                        </li>
                      );
                    })}
                    {filteredDocs.length === 0 && <li className="px-2 py-2 text-[12px] text-ink-3">No documents match.</li>}
                  </ul>
                  <p className={cn(HELP, 'tabular-nums')}>{draft.knowledgeDocumentIds.length} of {ASSISTANT_LIMITS.knowledgeMax} selected</p>
                </>
              )}
              {fieldError('knowledge')}
            </>
          ) : (
            <p className="flex items-center gap-2 text-[12px] text-ink-3">
              <Lock className="size-3.5" aria-hidden="true" />
              {knowledgeCount} document{knowledgeCount === 1 ? '' : 's'} from the owner&apos;s knowledge base. Only the owner can change them.
            </p>
          )}
        </fieldset>

        {/* Tools */}
        <fieldset>
          <legend className={LEGEND}>Tools</legend>
          <div role="radiogroup" aria-label="Which tools this assistant can use" className="space-y-1.5">
            <label className="flex items-start gap-2 text-[12.5px] text-ink">
              <input type="radio" name={`${ids}-tools`} checked={draft.toolGroups === null} onChange={() => set('toolGroups', null)} className="mt-0.5 accent-(--color-brand)" />
              <span><span className="font-medium">All tools</span> <span className="text-ink-3">— everything a normal chat can use on this Digby.</span></span>
            </label>
            <label className="flex items-start gap-2 text-[12.5px] text-ink">
              <input type="radio" name={`${ids}-tools`} checked={draft.toolGroups !== null} onChange={() => set('toolGroups', draft.toolGroups ?? [])} className="mt-0.5 accent-(--color-brand)" />
              <span><span className="font-medium">Only the tools I pick</span> <span className="text-ink-3">— basics like documents always stay on.</span></span>
            </label>
          </div>
          {draft.toolGroups !== null && (
            <ul className="mt-2 grid gap-1 sm:grid-cols-2" aria-label="Tool groups">
              {meta.toolGroups.map((g) => (
                <li key={g.id}>
                  <label className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 hover:bg-hover">
                    <input type="checkbox" checked={draft.toolGroups!.includes(g.id)} onChange={() => toggleGroup(g.id)} className="mt-0.5 size-3.5 accent-(--color-brand)" />
                    <span className="min-w-0">
                      <span className="block text-[12.5px] text-ink">{g.label}</span>
                      <span className="block text-[11px] leading-snug text-ink-3">{g.description}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <p className={HELP}>An assistant can only turn tools off. It never adds a tool this Digby or your account doesn&apos;t already allow, and approval rules still apply.</p>
        </fieldset>

        {/* Model — ADMIN ONLY (owner decision 2026-11-19). Never rendered for anyone else. */}
        {isAdmin && (
          <fieldset data-admin-model-field>
            <legend className={LEGEND}>Model <span className="ml-1 rounded-full border border-line px-1.5 py-0.5 align-middle text-[10px] font-medium text-ink-3">Admin</span></legend>
            <label htmlFor={`${ids}-model`} className="sr-only">Model</label>
            <select
              id={`${ids}-model`}
              value={draft.model}
              onChange={(e) => set('model', e.target.value)}
              className={cn(INPUT, 'bg-background')}
            >
              <option value="">Instance default</option>
              {draft.model && !(meta.models ?? []).some((m) => m.spec === draft.model) && <option value={draft.model}>{draft.model} (not currently offered)</option>}
              {(meta.models ?? []).map((m) => <option key={m.spec} value={m.spec}>{m.name}</option>)}
            </select>
            <p className={HELP}>Used only when the instance&apos;s model policy allows it. Ghost chats and sovereign instances never route to a model they don&apos;t allow. Hidden from everyone who isn&apos;t an admin.</p>
          </fieldset>
        )}

        {/* Visibility */}
        <fieldset>
          <legend className={LEGEND}>Who can use it</legend>
          <div role="radiogroup" aria-label="Who can use this assistant" className="space-y-1.5">
            {(Object.keys(VISIBILITY_LABELS) as AssistantVisibility[]).map((v) => (
              <label key={v} className="flex items-start gap-2 text-[12.5px] text-ink">
                <input type="radio" name={`${ids}-visibility`} checked={draft.visibility === v} onChange={() => set('visibility', v)} className="mt-0.5 accent-(--color-brand)" />
                <span>
                  <span className="font-medium">{VISIBILITY_LABELS[v].label}</span>{' '}
                  <span className="text-ink-3">— {v === 'org' && workspaces.length === 1 ? `everyone in ${workspaces[0].name} can find it in the gallery and use it.` : VISIBILITY_LABELS[v].hint}</span>
                </span>
              </label>
            ))}
          </div>
          {draft.visibility === 'org' && workspaces.length > 1 && (
            <div className="mt-2">
              <label htmlFor={`${ids}-workspace`} className="mb-1 block text-xs font-medium text-ink">Workspace</label>
              <select id={`${ids}-workspace`} value={draft.organizationId ?? workspaces[0].id} onChange={(e) => set('organizationId', e.target.value)} className={cn(INPUT, 'bg-background')}>
                {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}{w.personal ? ' (personal)' : ''}</option>)}
              </select>
            </div>
          )}
        </fieldset>

        {formError && <p role="alert" className="text-[12px] text-destructive">{formError}</p>}

        <div className="flex items-center gap-2 border-t border-line pt-4">
          <button type="submit" disabled={saving} className={BTN_PRIMARY}>
            {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : initial ? <Check className="size-3.5" aria-hidden="true" /> : <Sparkles className="size-3.5" aria-hidden="true" />}
            {initial ? 'Save changes' : 'Create assistant'}
          </button>
          <button type="button" onClick={onCancel} disabled={saving} className={BTN_GHOST}>Cancel</button>
        </div>
      </form>

      <div className="lg:sticky lg:top-4 lg:self-start">
        <AssistantPreview draft={draft} toolLabels={toolLabels} knowledgeCount={knowledgeCount} />
      </div>
    </div>
  );
}
