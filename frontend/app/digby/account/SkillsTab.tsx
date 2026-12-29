'use client';

/**
 * Account → Skills (ENG-6) — the user's own SKILL.md skills: add, import,
 * edit, rename and delete.
 *
 * A skill is a name, a one-line description and Markdown instructions. Digby
 * sees only the name and description of each skill up front and loads the
 * instructions when a task matches, so many skills cost little. In a coding
 * session the repository's own skills (.digby/skills, .claude/skills) are
 * offered too, and a repository skill wins over one of these with the same
 * name.
 *
 * Instructions are shown as React text — never rendered as HTML. Child
 * accounts never reach this tab (the account page bounces them, and the API
 * refuses them).
 *
 * ENG-20: sections — My skills (each with its scan badge; a save the scan
 * blocks shows the findings in the form, warnings save and are shown),
 * Built-in (Digby's built-in skill library — browse, hide, "Make it mine"),
 * Discover (Public Skills Hub & remote URL preview/import), Suggested (skills
 * Digby proposed, skills/SkillSuggestions.tsx) and Registry (the signed
 * instance registry, skills/SkillRegistryBrowser.tsx). Deep link:
 * ?tab=skills&section=builtin|discover|suggested|registry.
 *
 * Styled with Frontier tokens (brand-* mapped in globals.css — no raw palette
 * classes). Every string comes from the `skills` i18n catalog.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Archive, Check, ChevronDown, ChevronRight, FileText, FileUp, GitMerge, History, Loader2, Pencil, Pin, PinOff, Plus, Puzzle, RotateCcw, Sparkles, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useFormat, useT } from '@/lib/i18n/client';
import { createTranslator, type Translator } from '@/lib/i18n/translate';
import {
  SKILL_LIMITS,
  SKILL_NAME_RE,
  scanErrorOf,
  skillApiErrorMessage,
  skillRoiApi,
  skillSuggestionsApi,
  skillsApi,
  utf8Bytes,
  type CuratedSkillItem,
  type LearnSkillInput,
  type LearnSkillResult,
  type ScanSummary,
  type SkillCurationReport,
  type SkillCuratorDecision,
  type SkillOverlapProposal,
  type SkillReferenceFile,
  type SkillRevisionRecord,
  type SkillRevisionSource,
  type SkillRoiScore,
  type SkillRoiTier,
  type UserSkill,
  type UserSkillInput,
  type UserSkillSummary,
} from '@/lib/api/skills';
import { ScanBadge, ScanFindings } from './skills/SkillScan';
import { SkillSuggestions } from './skills/SkillSuggestions';
import { SkillRegistryBrowser } from './skills/SkillRegistryBrowser';
import { SkillLibraryBrowser } from './skills/SkillLibraryBrowser';
import { SkillHubBrowser } from './skills/SkillHubBrowser';

const INPUT =
  'w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-brand-ring ' +
  'aria-[invalid=true]:border-destructive';
const BTN_PRIMARY =
  'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs text-brand-foreground disabled:opacity-40';
const BTN_GHOST =
  'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-40';
const ICON_BTN = 'rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground';
const KB = Math.round(SKILL_LIMITS.bodyMaxBytes / 1024);

/** Paths and front-matter keys are code, not copy: they read the same in every language. */
const DIGBY_SKILLS_DIR = '.digby/skills';
const CLAUDE_SKILLS_DIR = '.claude/skills';
const FM_NAME = 'name';
const FM_DESCRIPTION = 'description';
const FM_ALLOWED_TOOLS = 'allowed-tools';
const code = (text: string) => <code className="font-mono">{text}</code>;

type SkillsT = Translator<'skills'>;
/** The en-CA source, for validateSkillDraft called outside React (the pure tests). */
const SOURCE_T: SkillsT = createTranslator('skills');
/** English keeps the exact grouping it always had ("2,000"); French goes through Intl. */
const enNumber = (n: number) => n.toLocaleString('en-US');

const httpStatus = (err: unknown) => (err as { response?: { status?: number } })?.response?.status;

type DraftErrors = Partial<Record<keyof UserSkillInput, string>>;

/** Client-side bounds (the server re-checks every one). Pure; English unless given the active translator and number format. */
export function validateSkillDraft(d: UserSkillInput, t: SkillsT = SOURCE_T, formatNumber: (n: number) => string = enNumber): DraftErrors {
  const errs: DraftErrors = {};
  if (!SKILL_NAME_RE.test(d.name)) errs.name = t('nameInvalid');
  if (!d.description.trim()) errs.description = t('descriptionMissing');
  else if (/[\r\n]/.test(d.description)) errs.description = t('descriptionOneLine');
  else if (d.description.length > SKILL_LIMITS.descriptionMax) errs.description = t('descriptionTooLong', { max: formatNumber(SKILL_LIMITS.descriptionMax) });
  if (!d.body.trim()) errs.body = t('bodyMissing');
  else if (utf8Bytes(d.body) > SKILL_LIMITS.bodyMaxBytes) errs.body = t('bodyTooLarge', { kb: KB });
  return errs;
}

export interface SkillFormProps {
  /** The skill being edited (with its body); omitted for a new one. */
  initial?: UserSkill;
  /** Names the user already has (excluding `initial`'s own) — refused before a round trip. */
  takenNames: ReadonlySet<string>;
  onSave: (draft: UserSkillInput) => Promise<void>;
  onCancel: () => void;
}

/** The add / edit form. Errors sit under their field and are announced. */
export function SkillForm({ initial, takenNames, onSave, onCancel }: SkillFormProps) {
  const ids = useId();
  const t = useT('skills');
  const fmt = useFormat();
  const [blockedScan, setBlockedScan] = useState<ScanSummary | null>(null);
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [body, setBody] = useState(initial?.body ?? '');
  const [errors, setErrors] = useState<DraftErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { nameRef.current?.focus(); }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const draft: UserSkillInput = { name: name.trim().toLowerCase(), description: description.trim(), body };
    const errs = validateSkillDraft(draft, t, (n) => (fmt.intl ? fmt.number(n) : enNumber(n)));
    if (!errs.name && takenNames.has(draft.name)) errs.name = t('nameTaken', { name: draft.name });
    setErrors(errs);
    setFormError(null);
    if (errs.name) { nameRef.current?.focus(); return; }
    if (errs.description) { descriptionRef.current?.focus(); return; }
    if (errs.body) { bodyRef.current?.focus(); return; }
    setSaving(true);
    setBlockedScan(null);
    try {
      await onSave(draft);
    } catch (err) {
      const blocked = scanErrorOf(err);
      const message = skillApiErrorMessage(err, t('saveFailed'));
      if (blocked) { setBlockedScan(blocked.scan); setFormError(blocked.message); }
      else if (httpStatus(err) === 409) { setErrors({ name: message }); nameRef.current?.focus(); }
      else setFormError(message);
    } finally {
      setSaving(false);
    }
  };

  const fieldError = (key: keyof UserSkillInput) => errors[key]
    ? <p id={`${ids}-${key}-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{errors[key]}</p>
    : null;
  const bytes = utf8Bytes(body);

  return (
    <form
      data-skill-form={initial ? 'edit' : 'new'}
      onSubmit={submit}
      noValidate
      className="space-y-3 rounded-xl border border-border p-3"
      aria-label={initial ? t('editAria', { name: initial.name }) : t('newSkill')}
    >
      <div>
        <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium">{t('fieldName')}</label>
        <input
          ref={nameRef}
          id={`${ids}-name`}
          value={name}
          maxLength={SKILL_LIMITS.nameMax}
          placeholder={t('namePlaceholder')}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, '-'))}
          aria-invalid={!!errors.name}
          aria-describedby={errors.name ? `${ids}-name-error` : undefined}
          className={cn(INPUT, 'font-mono')}
        />
        {fieldError('name')}
      </div>

      <div>
        <label htmlFor={`${ids}-description`} className="mb-1 block text-xs font-medium">{t('fieldDescription')}</label>
        <input
          ref={descriptionRef}
          id={`${ids}-description`}
          value={description}
          maxLength={SKILL_LIMITS.descriptionMax}
          placeholder={t('descriptionPlaceholder')}
          onChange={(e) => setDescription(e.target.value)}
          aria-invalid={!!errors.description}
          aria-describedby={`${ids}-description-help${errors.description ? ` ${ids}-description-error` : ''}`}
          className={INPUT}
        />
        <p id={`${ids}-description-help`} className="mt-1 text-[11.5px] text-muted-foreground">{t('descriptionHelp')}</p>
        {fieldError('description')}
      </div>

      <div>
        <label htmlFor={`${ids}-body`} className="mb-1 block text-xs font-medium">{t('fieldBody')}</label>
        <textarea
          ref={bodyRef}
          id={`${ids}-body`}
          value={body}
          rows={10}
          placeholder={t('bodyPlaceholder')}
          onChange={(e) => setBody(e.target.value)}
          aria-invalid={!!errors.body}
          aria-describedby={`${ids}-body-help${errors.body ? ` ${ids}-body-error` : ''}`}
          className={cn(INPUT, 'resize-y font-mono text-[12.5px] leading-relaxed')}
        />
        <p id={`${ids}-body-help`} className="mt-1 flex justify-between gap-3 text-[11.5px] text-muted-foreground">
          <span>{t('bodyHelp')}</span>
          <span className="shrink-0 tabular-nums">
            {t('bodySize', { used: fmt.intl ? fmt.number(bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : (bytes / 1024).toFixed(1), max: KB })}
          </span>
        </p>
        {fieldError('body')}
      </div>

      {formError && <p role="alert" className="text-[12px] text-destructive">{formError}</p>}
      <ScanFindings scan={blockedScan} title={t('scanBlockedTitle')} />
      {!blockedScan && initial?.scan && initial.scan.verdict !== 'clean' && <ScanFindings scan={initial.scan as ScanSummary} />}

      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving} className={BTN_PRIMARY}>
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          {initial ? t('saveChanges') : t('saveSkill')}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className={BTN_GHOST}>{t('cancel')}</button>
      </div>
    </form>
  );
}

/** Paste a SKILL.md or choose the file; the server parses it (one parser for repo and user skills). */
export function SkillImportForm({ onImport, onCancel }: { onImport: (content: string) => Promise<void>; onCancel: () => void }) {
  const ids = useId();
  const t = useT('skills');
  const [blockedScan, setBlockedScan] = useState<ScanSummary | null>(null);
  const [content, setContent] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > SKILL_LIMITS.bodyMaxBytes) { setError(t('importFileTooLarge', { kb: KB })); return; }
    setError(null);
    setContent(await file.text());
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!content.trim()) { setError(t('importEmpty')); return; }
    if (utf8Bytes(content) > SKILL_LIMITS.bodyMaxBytes) { setError(t('importTooLarge', { kb: KB })); return; }
    setBusy(true);
    setError(null);
    setBlockedScan(null);
    try {
      await onImport(content);
    } catch (err) {
      const blocked = scanErrorOf(err);
      if (blocked) setBlockedScan(blocked.scan);
      setError(blocked ? blocked.message : skillApiErrorMessage(err, t('importFailed')));
    } finally {
      setBusy(false);
    }
  };

  // The front-matter skeleton is syntax; only the example's words are translated.
  const placeholder = `---\n${FM_NAME}: ${t('namePlaceholder')}\n${FM_DESCRIPTION}: ${t('importPlaceholderDescription')}\n---\n\n# ${t('importPlaceholderHeading')}\n…`;

  return (
    <form data-skill-import onSubmit={submit} noValidate className="space-y-3 rounded-xl border border-border p-3" aria-label={t('importAria')}>
      <div>
        <label htmlFor={`${ids}-content`} className="mb-1 block text-xs font-medium">{t('skillMdLabel')}</label>
        <textarea
          id={`${ids}-content`}
          value={content}
          rows={10}
          placeholder={placeholder}
          onChange={(e) => setContent(e.target.value)}
          aria-invalid={!!error}
          aria-describedby={`${ids}-help${error ? ` ${ids}-error` : ''}`}
          className={cn(INPUT, 'resize-y font-mono text-[12.5px] leading-relaxed')}
        />
        <p id={`${ids}-help`} className="mt-1 text-[11.5px] text-muted-foreground">
          {t.rich('importHelp', { name: code(FM_NAME), description: code(FM_DESCRIPTION), allowedTools: code(FM_ALLOWED_TOOLS) })}
        </p>
        {error && <p id={`${ids}-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{error}</p>}
      </div>
      <ScanFindings scan={blockedScan} title={t('scanBlockedTitle')} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={busy} className={BTN_PRIMARY}>
          {busy && <Loader2 className="size-3.5 animate-spin" />} {t('importSubmit')}
        </button>
        <button type="button" onClick={() => fileRef.current?.click()} disabled={busy} className={BTN_GHOST}>
          <FileUp className="size-3.5" /> {t('chooseFile')}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".md,text/markdown,text/plain"
          className="hidden"
          aria-label={t('importFileAria')}
          onChange={(e) => { void readFile(e.target.files?.[0]); e.target.value = ''; }}
        />
        <button type="button" onClick={onCancel} disabled={busy} className={BTN_GHOST}>{t('cancel')}</button>
      </div>
    </form>
  );
}

const ROI_TIER_CLASSES: Record<SkillRoiTier, string> = {
  high: 'border-success-border bg-success-soft text-success',
  neutral: 'border-border bg-muted text-muted-foreground',
  needs_review: 'border-border bg-muted text-warning',
  stale: 'border-destructive/30 bg-destructive/10 text-destructive',
};

const ROI_TIER_KEYS: Record<SkillRoiTier, 'roiTier_high' | 'roiTier_neutral' | 'roiTier_needs_review' | 'roiTier_stale'> = {
  high: 'roiTier_high',
  neutral: 'roiTier_neutral',
  needs_review: 'roiTier_needs_review',
  stale: 'roiTier_stale',
};

/** Compact ROI score & tier pill rendered on skill rows and curator items. */
export function RoiBadge({ roi }: { roi: SkillRoiScore }) {
  const t = useT('skills');
  const tierLabel = t(ROI_TIER_KEYS[roi.tier]);
  return (
    <span
      data-roi-badge={roi.tier}
      aria-label={t('roiBadgeAria', { score: roi.score, tier: tierLabel })}
      className={cn(
        'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10.5px] font-medium tabular-nums',
        ROI_TIER_CLASSES[roi.tier],
      )}
    >
      {t('roiBadge', { score: roi.score, tier: tierLabel })}
    </span>
  );
}

/** Quick-capture "Teach / Capture skill" form backed by POST /api/digby/skills/learn. */
export function SkillLearnForm({
  onLearn,
  onCancel,
}: {
  onLearn: (input: LearnSkillInput) => Promise<void>;
  onCancel: () => void;
}) {
  const ids = useId();
  const t = useT('skills');
  const [title, setTitle] = useState('');
  const [triggerHint, setTriggerHint] = useState('');
  const [instruction, setInstruction] = useState('');
  const [titleError, setTitleError] = useState<string | null>(null);
  const [instructionError, setInstructionError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [blockedScan, setBlockedScan] = useState<ScanSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const instructionRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { titleRef.current?.focus(); }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    const cleanInstruction = instruction.trim();
    const cleanTrigger = triggerHint.trim();
    const tErr = !cleanTitle ? t('teachTitleRequired') : null;
    const iErr = cleanInstruction.length < 8 ? t('teachInstructionTooShort') : null;
    setTitleError(tErr);
    setInstructionError(iErr);
    setFormError(null);
    if (tErr) { titleRef.current?.focus(); return; }
    if (iErr) { instructionRef.current?.focus(); return; }
    setBusy(true);
    setBlockedScan(null);
    try {
      await onLearn({
        title: cleanTitle,
        instruction: cleanInstruction,
        ...(cleanTrigger ? { triggerHint: cleanTrigger } : {}),
      });
    } catch (err) {
      const blocked = scanErrorOf(err);
      if (blocked) setBlockedScan(blocked.scan);
      setFormError(blocked ? blocked.message : skillApiErrorMessage(err, t('teachFailed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      data-skill-learn
      onSubmit={submit}
      noValidate
      className="space-y-3 rounded-xl border border-border p-3"
      aria-label={t('teachAria')}
    >
      <p className="text-[11.5px] text-muted-foreground">{t('teachHelp')}</p>
      <div>
        <label htmlFor={`${ids}-title`} className="mb-1 block text-xs font-medium">{t('teachFieldTitle')}</label>
        <input
          ref={titleRef}
          id={`${ids}-title`}
          value={title}
          maxLength={120}
          placeholder={t('teachTitlePlaceholder')}
          onChange={(e) => setTitle(e.target.value)}
          aria-invalid={!!titleError}
          aria-describedby={titleError ? `${ids}-title-error` : undefined}
          className={INPUT}
        />
        {titleError && <p id={`${ids}-title-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{titleError}</p>}
      </div>
      <div>
        <label htmlFor={`${ids}-trigger`} className="mb-1 block text-xs font-medium">{t('teachFieldTrigger')}</label>
        <input
          id={`${ids}-trigger`}
          value={triggerHint}
          maxLength={120}
          placeholder={t('teachTriggerPlaceholder')}
          onChange={(e) => setTriggerHint(e.target.value)}
          className={INPUT}
        />
      </div>
      <div>
        <label htmlFor={`${ids}-instruction`} className="mb-1 block text-xs font-medium">{t('teachFieldInstruction')}</label>
        <textarea
          ref={instructionRef}
          id={`${ids}-instruction`}
          value={instruction}
          rows={4}
          placeholder={t('teachInstructionPlaceholder')}
          onChange={(e) => setInstruction(e.target.value)}
          aria-invalid={!!instructionError}
          aria-describedby={instructionError ? `${ids}-instruction-error` : undefined}
          className={cn(INPUT, 'resize-y text-[12.5px] leading-relaxed')}
        />
        {instructionError && <p id={`${ids}-instruction-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{instructionError}</p>}
      </div>
      {formError && <p role="alert" className="text-[12px] text-destructive">{formError}</p>}
      <ScanFindings scan={blockedScan} title={t('scanBlockedTitle')} />
      <div className="flex items-center gap-2">
        <button type="submit" disabled={busy} className={BTN_PRIMARY}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t('teachSubmit')}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className={BTN_GHOST}>{t('cancel')}</button>
      </div>
    </form>
  );
}

/** Progressive-disclosure 90-Day Skill Curator card (collapsed by default). */
export function SkillCuratorCard({
  report,
  loading,
  error,
  open,
  busyKey,
  onToggle,
  onRetry,
  onAction,
  onMergeOverlap,
  onDismissOverlap,
}: {
  report: SkillCurationReport | null;
  loading: boolean;
  error: boolean;
  open: boolean;
  busyKey: string | null;
  onToggle: () => void;
  onRetry: () => void;
  onAction: (item: CuratedSkillItem, action: SkillCuratorDecision) => Promise<void>;
  onMergeOverlap?: (pair: SkillOverlapProposal) => Promise<void>;
  onDismissOverlap?: (pair: SkillOverlapProposal) => Promise<void>;
}) {
  const t = useT('skills');
  const [confirmArchiveKey, setConfirmArchiveKey] = useState<string | null>(null);
  const mergeProposals = report?.proposeMerge ?? [];
  const actionableCount = (report?.proposeRetire.length ?? 0) + (report?.proposeEdit.length ?? 0) + mergeProposals.length;
  const highRoiCount = report?.summary.highRoiCount ?? 0;

  const renderGroup = (heading: string, items: CuratedSkillItem[], groupKey: string) => {
    if (!items.length) return null;
    return (
      <div key={groupKey} className="space-y-1.5">
        <h3 className="text-[11.5px] font-medium text-muted-foreground">{heading}</h3>
        <ul className="space-y-1.5">
          {items.map((item) => {
            const busy = busyKey === item.skillKey;
            const confirming = confirmArchiveKey === item.skillKey;
            return (
              <li
                key={item.skillKey}
                data-curator-row={item.skillKey}
                className="min-w-0 rounded-lg border border-border bg-background/60 px-3 py-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate text-xs font-medium text-foreground">{item.title}</span>
                  <RoiBadge roi={item.roi} />
                  {item.roi.totalOutcomes > 0 && (
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      {t('roiRunsCount', { count: item.roi.totalOutcomes })}
                    </span>
                  )}
                  <span className="flex-1" />
                  <button
                    type="button"
                    data-curator-keep={item.skillKey}
                    aria-label={t('curatorKeepAria', { name: item.title })}
                    disabled={busy}
                    onClick={() => { setConfirmArchiveKey(null); void onAction(item, 'keep'); }}
                    className={BTN_GHOST}
                  >
                    {busy ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <Check className="size-3" aria-hidden="true" />}
                    {t('curatorKeep')}
                  </button>
                  <button
                    type="button"
                    data-curator-archive={item.skillKey}
                    aria-label={t('curatorArchiveAria', { name: item.title })}
                    aria-expanded={confirming}
                    disabled={busy}
                    onClick={() => setConfirmArchiveKey(confirming ? null : item.skillKey)}
                    className={cn(BTN_GHOST, 'hover:border-destructive/40 hover:text-destructive')}
                  >
                    <Archive className="size-3" aria-hidden="true" />
                    {t('curatorArchive')}
                  </button>
                </div>
                <p className="mt-1 break-words text-[11.5px] text-muted-foreground">{item.recommendation}</p>
                {confirming && (
                  <div
                    role="group"
                    aria-label={t('curatorArchiveAria', { name: item.title })}
                    className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-xs"
                  >
                    <span className="min-w-0 break-words">{t('curatorArchiveConfirmPrompt', { name: item.title })}</span>
                    <span className="flex-1" />
                    <button
                      type="button"
                      data-curator-archive-confirm={item.skillKey}
                      disabled={busy}
                      onClick={() => { setConfirmArchiveKey(null); void onAction(item, 'archive'); }}
                      className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-2.5 py-1 text-xs text-destructive-foreground disabled:opacity-40"
                    >
                      {busy && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
                      {t('curatorArchiveConfirmBtn')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmArchiveKey(null)}
                      className={BTN_GHOST}
                    >
                      {t('cancel')}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  return (
    <section data-skill-curator className="rounded-xl border border-border bg-muted/20">
      <button
        type="button"
        data-curator-toggle
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full flex-wrap items-center gap-2 px-3 py-2.5 text-left hover:bg-muted/40"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <span className="text-xs font-semibold text-foreground">{t('curatorTitle')}</span>
        <span className="text-[11.5px] text-muted-foreground">
          {actionableCount > 0
            ? t('curatorSummaryActionable', { count: actionableCount })
            : t('curatorSummaryHealthy')}
        </span>
        {highRoiCount > 0 && (
          <span className="ml-auto inline-flex items-center rounded-full border border-success-border bg-success-soft px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-success">
            {t('curatorSummaryHighRoi', { count: highRoiCount })}
          </span>
        )}
      </button>
      {open && (
        <div data-curator-panel className="space-y-3 border-t border-border px-3 py-3">
          <p className="text-[11.5px] text-muted-foreground">{t('curatorIntro')}</p>
          {loading && !report ? (
            <div className="flex items-center justify-center py-4 text-muted-foreground" role="status" aria-label={t('curatorLoading')}>
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            </div>
          ) : error && !report ? (
            <LoadErrorState message={t('curatorLoadError')} onRetry={onRetry} retrying={loading} className="py-3" />
          ) : actionableCount === 0 ? (
            <p data-curator-empty className="text-xs text-muted-foreground">{t('curatorEmpty')}</p>
          ) : (
            <div className="space-y-3">
              {mergeProposals.length > 0 && (
                <div className="space-y-1.5">
                  <h3 className="text-[11.5px] font-medium text-muted-foreground">{t('curatorMergeHeading')}</h3>
                  <ul className="space-y-1.5">
                    {mergeProposals.map((pair) => {
                      const busy = busyKey === pair.pairKey;
                      return (
                        <li
                          key={pair.pairKey}
                          data-curator-merge-row={pair.pairKey}
                          className="min-w-0 rounded-lg border border-border bg-background/60 px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="font-mono text-xs font-medium text-foreground">{pair.primaryName}</code>
                            <span className="text-[11px] text-muted-foreground">+</span>
                            <code className="font-mono text-xs font-medium text-foreground">{pair.secondaryName}</code>
                            <span className="flex-1" />
                            {onMergeOverlap && (
                              <button
                                type="button"
                                data-curator-merge={pair.pairKey}
                                aria-label={t('curatorMergeAria', { primary: pair.primaryName, secondary: pair.secondaryName })}
                                disabled={busy}
                                onClick={() => void onMergeOverlap(pair)}
                                className={BTN_PRIMARY}
                              >
                                {busy ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <GitMerge className="size-3" aria-hidden="true" />}
                                {t('curatorMergeBtn', { name: pair.primaryName })}
                              </button>
                            )}
                            {onDismissOverlap && (
                              <button
                                type="button"
                                data-curator-keep-both={pair.pairKey}
                                aria-label={t('curatorKeepBothAria', { primary: pair.primaryName, secondary: pair.secondaryName })}
                                disabled={busy}
                                onClick={() => void onDismissOverlap(pair)}
                                className={BTN_GHOST}
                              >
                                {t('curatorKeepBothBtn')}
                              </button>
                            )}
                          </div>
                          <p className="mt-1 break-words text-[11.5px] text-muted-foreground">{pair.reason}</p>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
              {renderGroup(t('curatorRetireHeading'), report?.proposeRetire ?? [], 'retire')}
              {renderGroup(t('curatorEditHeading'), report?.proposeEdit ?? [], 'edit')}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

type SkillsSection = 'mine' | 'builtin' | 'hub' | 'suggested' | 'registry';
const SECTIONS: readonly SkillsSection[] = ['mine', 'builtin', 'hub', 'suggested', 'registry'];

function initialSection(): SkillsSection {
  if (typeof window === 'undefined') return 'mine';
  const s = new URLSearchParams(window.location.search).get('section');
  return s === 'builtin' || s === 'hub' || s === 'suggested' || s === 'registry' ? s : 'mine';
}

/** ENG-20 + Skills Hub — My skills / Built-in / Discover / Suggested / Registry. */
function SectionTabs({ section, onChange, pending }: { section: SkillsSection; onChange: (s: SkillsSection) => void; pending: number }) {
  const t = useT('skills');
  const label: Record<SkillsSection, string> = {
    mine: t('sectionMine'),
    builtin: t('sectionBuiltin'),
    hub: t('sectionHub'),
    suggested: t('sectionSuggested'),
    registry: t('sectionRegistry'),
  };
  return (
    <div role="tablist" aria-label={t('sectionsAria')} className="flex flex-wrap gap-1 border-b border-border">
      {SECTIONS.map((s) => (
        <button
          key={s}
          type="button"
          role="tab"
          id={`skills-tab-${s}`}
          aria-selected={section === s}
          aria-controls={`skills-panel-${s}`}
          data-skills-section={s}
          onClick={() => onChange(s)}
          className={cn(
            '-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs',
            section === s ? 'border-brand-accent font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground',
          )}
        >
          {label[s]}
          {s === 'suggested' && pending > 0 && (
            <span className="rounded-full bg-brand-accent/15 px-1.5 text-[10.5px] tabular-nums text-brand-accent" data-pending-count>{pending}</span>
          )}
        </button>
      ))}
    </div>
  );
}

type FocusTarget = 'new' | 'import' | 'teach' | `history:${string}` | `edit:${string}` | `delete:${string}`;

function revSourceBadgeKey(source: SkillRevisionSource):
  | 'revSource_background_review'
  | 'revSource_user_edit'
  | 'revSource_user_create'
  | 'revSource_patch_accept'
  | 'revSource_suggestion_accept'
  | 'revSource_rollback'
  | 'revSource_pre_rollback'
  | 'revSource_other' {
  switch (source) {
    case 'background_review': return 'revSource_background_review';
    case 'user_edit': return 'revSource_user_edit';
    case 'user_create': return 'revSource_user_create';
    case 'patch_accept': return 'revSource_patch_accept';
    case 'suggestion_accept': return 'revSource_suggestion_accept';
    case 'rollback': return 'revSource_rollback';
    case 'pre_rollback': return 'revSource_pre_rollback';
    default: return 'revSource_other';
  }
}

function revSourceBadgeClass(source: SkillRevisionSource): string {
  if (source === 'background_review') return 'border-border bg-muted text-warning';
  if (source === 'rollback') return 'border-success-border bg-success-soft text-success';
  if (source === 'patch_accept') return 'border-border bg-muted text-foreground';
  return 'border-border bg-muted text-muted-foreground';
}

function SkillHistoryPanel({
  skillName,
  loading,
  error,
  revisions,
  references,
  selectedRefPath,
  restoringRevId,
  onSelectRef,
  onRetry,
  onRestore,
}: {
  skillName: string;
  loading: boolean;
  error: boolean;
  revisions: SkillRevisionRecord[];
  references: SkillReferenceFile[];
  selectedRefPath: string | null;
  restoringRevId: string | null;
  onSelectRef: (path: string | null) => void;
  onRetry: () => void;
  onRestore: (rev: SkillRevisionRecord) => void;
}) {
  const t = useT('skills');
  const fmt = useFormat();
  const selectedRef = selectedRefPath
    ? references.find((r) => r.path === selectedRefPath) ?? null
    : null;

  const formatTimestamp = (iso: string): string => {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return '';
    try {
      return fmt.dateTime(ms, { dateStyle: 'medium', timeStyle: 'short' });
    } catch {
      return '';
    }
  };

  return (
    <div
      data-skill-history-panel={skillName}
      className="mt-2.5 space-y-3 border-t border-border pt-2.5"
    >
      {loading && revisions.length === 0 && references.length === 0 ? (
        <div
          className="flex items-center justify-center py-3 text-muted-foreground"
          role="status"
          aria-label={t('historyLoading')}
        >
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        </div>
      ) : error && revisions.length === 0 && references.length === 0 ? (
        <LoadErrorState
          message={t('historyLoadError')}
          onRetry={onRetry}
          retrying={loading}
          className="py-2"
        />
      ) : (
        <>
          {references.length > 0 && (
            <div className="space-y-1.5">
              <h3 className="text-[11px] font-medium text-muted-foreground">
                {t('historyReferencesHeading')}
              </h3>
              <div className="flex flex-wrap gap-1.5" data-skill-references>
                {references.map((ref) => {
                  const active = selectedRefPath === ref.path;
                  return (
                    <button
                      key={ref.path}
                      type="button"
                      data-skill-reference-chip={ref.path}
                      aria-pressed={active}
                      onClick={() => onSelectRef(active ? null : ref.path)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors',
                        active
                          ? 'border-brand-ring bg-muted text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                      )}
                    >
                      <FileText className="size-3 shrink-0" aria-hidden="true" />
                      {ref.path}
                    </button>
                  );
                })}
              </div>
              {selectedRef && (
                <div
                  data-skill-reference-preview={selectedRef.path}
                  className="space-y-1 rounded-lg border border-border bg-background/80 p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <code className="truncate font-mono text-[11px] font-medium text-foreground">
                      {selectedRef.path}
                    </code>
                    <button
                      type="button"
                      onClick={() => onSelectRef(null)}
                      className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      {t('historyPreviewClose')}
                    </button>
                  </div>
                  <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-foreground">
                    {selectedRef.content}
                  </pre>
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <h3 className="text-[11px] font-medium text-muted-foreground">
              {t('historyRevisionsHeading')}
            </h3>
            {revisions.length === 0 ? (
              <p data-skill-history-empty className="text-[11.5px] text-muted-foreground">
                {t('historyEmpty')}
              </p>
            ) : (
              <ul className="space-y-1.5" data-skill-revisions>
                {revisions.map((rev) => {
                  const isRestoring = restoringRevId === rev.revId;
                  const stamp = formatTimestamp(rev.createdAt);
                  return (
                    <li
                      key={rev.revId}
                      data-skill-revision-row
                      className="rounded-md border border-border/80 bg-muted/20 px-2.5 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          data-revision-source={rev.source}
                          className={cn(
                            'inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-medium',
                            revSourceBadgeClass(rev.source),
                          )}
                        >
                          {t(revSourceBadgeKey(rev.source))}
                        </span>
                        {stamp && (
                          <span className="text-[11px] text-muted-foreground tabular-nums">
                            {stamp}
                          </span>
                        )}
                        <span className="flex-1" />
                        <button
                          type="button"
                          data-skill-restore
                          disabled={restoringRevId !== null}
                          aria-label={t('historyRestoreAria', { name: skillName })}
                          onClick={() => onRestore(rev)}
                          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
                        >
                          {isRestoring ? (
                            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                          ) : (
                            <RotateCcw className="size-3" aria-hidden="true" />
                          )}
                          {isRestoring ? t('historyRestoring') : t('historyRestore')}
                        </button>
                      </div>
                      {rev.reason && (
                        <p className="mt-1 break-words text-[11.5px] text-muted-foreground">
                          {rev.reason}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function SkillsTab() {
  const t = useT('skills');
  const [section, setSection] = useState<SkillsSection>(initialSection);
  const [pendingCount, setPendingCount] = useState(0);
  const [skills, setSkills] = useState<UserSkillSummary[] | null>(null);
  const [limit, setLimit] = useState(50);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  /** 'new', 'import', 'teach', a skill id being edited, or null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [editingSkill, setEditingSkill] = useState<UserSkill | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [roiReport, setRoiReport] = useState<SkillCurationReport | null>(null);
  const [curatorOpen, setCuratorOpen] = useState(false);
  const [curatorLoading, setCuratorLoading] = useState(false);
  const [curatorError, setCuratorError] = useState(false);
  const [curatorBusyKey, setCuratorBusyKey] = useState<string | null>(null);
  const [pinBusyId, setPinBusyId] = useState<string | null>(null);
  const [historyOpenId, setHistoryOpenId] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [historyRevisions, setHistoryRevisions] = useState<SkillRevisionRecord[]>([]);
  const [historyReferences, setHistoryReferences] = useState<SkillReferenceFile[]>([]);
  const [selectedRefPath, setSelectedRefPath] = useState<string | null>(null);
  const [restoringRevId, setRestoringRevId] = useState<string | null>(null);
  const [allRevisions, setAllRevisions] = useState<SkillRevisionRecord[]>([]);
  const [restoringRemovedRevId, setRestoringRemovedRevId] = useState<string | null>(null);
  const historyReqRef = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const focusAfterRender = useRef<FocusTarget | null>(null);

  const loadRoi = useCallback(() => {
    skillRoiApi.getRoi()
      .then((r) => setRoiReport(r))
      .catch(() => undefined);
  }, []);

  const loadAllRevisions = useCallback(() => {
    if (typeof skillsApi.listAllRevisions !== 'function') return;
    const req = skillsApi.listAllRevisions({ limit: 50 });
    if (req && typeof req.then === 'function') {
      req.then((r) => setAllRevisions(Array.isArray(r?.revisions) ? r.revisions : [])).catch(() => undefined);
    }
  }, []);

  const loadCurator = useCallback(() => {
    setCuratorLoading(true);
    setCuratorError(false);
    skillRoiApi.getCurator()
      .then((r) => setRoiReport(r))
      .catch(() => setCuratorError(true))
      .finally(() => setCuratorLoading(false));
    loadAllRevisions();
  }, [loadAllRevisions]);

  const loadHistory = useCallback((skillId: string) => {
    const seq = ++historyReqRef.current;
    setHistoryLoading(true);
    setHistoryError(false);
    Promise.all([
      skillsApi.listRevisions(skillId),
      skillsApi.listReferences(skillId),
    ])
      .then(([revRes, refRes]) => {
        if (historyReqRef.current !== seq) return;
        setHistoryRevisions(Array.isArray(revRes?.revisions) ? revRes.revisions : []);
        setHistoryReferences(Array.isArray(refRes?.references) ? refRes.references : []);
      })
      .catch(() => {
        if (historyReqRef.current !== seq) return;
        setHistoryError(true);
      })
      .finally(() => {
        if (historyReqRef.current === seq) setHistoryLoading(false);
      });
  }, []);

  const toggleHistory = (s: UserSkillSummary) => {
    if (historyOpenId === s.id) {
      historyReqRef.current += 1;
      setHistoryOpenId(null);
      setSelectedRefPath(null);
      setHistoryLoading(false);
      return;
    }
    setConfirmingDelete(null);
    setHistoryOpenId(s.id);
    setSelectedRefPath(null);
    setHistoryRevisions([]);
    setHistoryReferences([]);
    loadHistory(s.id);
  };

  const restoreRevision = async (s: UserSkillSummary, rev: SkillRevisionRecord) => {
    setRestoringRevId(rev.revId);
    try {
      await skillsApi.rollbackRevision(rev.revId);
      toast.success(t('historyRestoredToast', { name: s.name }));
      try {
        const refreshed = await skillsApi.list();
        setSkills(refreshed.skills);
        setLimit(refreshed.limit);
      } catch {
        // best-effort list refresh
      }
      loadRoi();
      loadHistory(s.id);
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('historyRestoreFailed')));
    } finally {
      setRestoringRevId(null);
    }
  };

  const load = () => {
    setLoading(true);
    setLoadError(false);
    skillsApi.list()
      .then((r) => { setSkills(r.skills); setLimit(r.limit); })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
    loadRoi();
    loadAllRevisions();
  };
  useEffect(() => { load(); }, []);
  // The Suggested badge: one light read at mount (a failure just hides the count).
  useEffect(() => { skillSuggestionsApi.list().then((r) => setPendingCount(r.pending.length)).catch(() => undefined); }, []);
  const onPendingCount = useCallback((n: number) => setPendingCount(n), []);

  const roiByKey = useMemo(() => {
    const map = new Map<string, CuratedSkillItem>();
    for (const item of roiReport?.skills ?? []) {
      map.set(item.skillKey, item);
      if (item.skillId) map.set(item.skillId, item);
    }
    return map;
  }, [roiReport]);

  // Focus order: a delete confirm takes focus on its safe choice (Cancel), like an alert dialog…
  useEffect(() => { if (confirmingDelete) confirmCancelRef.current?.focus(); }, [confirmingDelete]);
  // …and closing a form or a confirm returns focus to the control that opened it (or the heading when it is gone).
  useEffect(() => {
    const target = focusAfterRender.current;
    if (!target) return;
    focusAfterRender.current = null;
    const el = rootRef.current?.querySelector<HTMLButtonElement>(`[data-focus-target="${target}"]`);
    if (el && !el.disabled) el.focus();
    else headingRef.current?.focus();
  });
  const returnFocusTo = (target: FocusTarget) => { focusAfterRender.current = target; };

  const changeSection = (next: SkillsSection) => {
    setSection(next);
    try {
      const url = new URL(window.location.href);
      if (next === 'mine') url.searchParams.delete('section'); else url.searchParams.set('section', next);
      window.history.replaceState(window.history.state, '', url.toString());
    } catch { /* deep link is a convenience */ }
  };

  const pinnedSet = useMemo(() => new Set(roiReport?.pinnedNames ?? []), [roiReport]);
  const ownedNames = useMemo(() => new Set((skills ?? []).map((s) => s.name)), [skills]);
  const list = skills ?? [];
  const atCap = list.length >= limit;
  const takenExcept = (id?: string) => new Set(list.filter((s) => s.id !== id).map((s) => s.name));
  const sortByName = (xs: UserSkillSummary[]) => [...xs].sort((a, b) => a.name.localeCompare(b.name));
  const summary = (s: UserSkill): UserSkillSummary => ({
    id: s.id, name: s.name, description: s.description, createdAt: s.createdAt, updatedAt: s.updatedAt,
    scan: s.scan ? { verdict: s.scan.verdict, counts: s.scan.counts } : null,
  });
  /** A save that carried scan warnings is announced as such (they are listed on the skill). */
  const announceSaved = (saved: UserSkill, fallback: string) => {
    const warn = saved.scan?.verdict === 'warn' ? saved.scan.counts.warn : 0;
    if (warn) toast.warning(t('savedWithWarnings', { name: saved.name, count: warn }));
    else toast.success(fallback);
  };
  const close = () => { setEditing(null); setEditingSkill(null); };
  /** Close the open form and put focus back on what opened it. */
  const closeForm = () => {
    if (editing) returnFocusTo(editing === 'new' || editing === 'import' || editing === 'teach' ? editing : `edit:${editing}`);
    close();
  };
  const openForm = (which: 'new' | 'import' | 'teach') => { close(); setEditing(which); setConfirmingDelete(null); };

  const openEdit = async (s: UserSkillSummary) => {
    setConfirmingDelete(null);
    if (historyOpenId === s.id) setHistoryOpenId(null);
    setOpening(s.id);
    try {
      const full = await skillsApi.get(s.id);
      setEditingSkill(full);
      setEditing(s.id);
    } catch (err) {
      if (httpStatus(err) === 404) { setSkills((cur) => (cur ?? []).filter((x) => x.id !== s.id)); returnFocusTo('new'); }
      toast.error(skillApiErrorMessage(err, t('openFailed')));
    } finally {
      setOpening(null);
    }
  };

  const save = async (draft: UserSkillInput, id?: string) => {
    const saved = id ? await skillsApi.update(id, draft) : await skillsApi.create(draft);
    setSkills((cur) => sortByName(id ? (cur ?? []).map((s) => (s.id === id ? summary(saved) : s)) : [...(cur ?? []), summary(saved)]));
    closeForm();
    announceSaved(saved, id ? t('savedToast', { name: saved.name }) : t('addedToast', { name: saved.name }));
    loadRoi();
  };

  const importSkill = async (content: string) => {
    const saved = await skillsApi.importSkillMd(content);
    setSkills((cur) => sortByName([...(cur ?? []), summary(saved)]));
    closeForm();
    announceSaved(saved, saved.ignoredKeys?.length
      ? t('importedIgnoredToast', { name: saved.name, keys: saved.ignoredKeys.join(', ') })
      : t('importedToast', { name: saved.name }));
    loadRoi();
  };

  const learnSkill = async (input: LearnSkillInput) => {
    const captured: LearnSkillResult = await skillRoiApi.learn(input);
    closeForm();
    toast.success(
      captured.secretsRedacted
        ? t('teachSavedRedactedToast', { title: captured.title })
        : t('teachSavedToast', { title: captured.title }),
    );
    loadRoi();
  };

  const toggleCurator = () => {
    const next = !curatorOpen;
    setCuratorOpen(next);
    if (next) loadCurator();
  };

  const handleRestoreRemovedSkill = async (rev: SkillRevisionRecord) => {
    setRestoringRemovedRevId(rev.revId);
    try {
      const res = await skillsApi.rollbackRevision(rev.revId, 'restore_next');
      const restored = res.skill;
      if (restored) {
        setSkills((cur) => sortByName([...(cur ?? []).filter((x) => x.id !== restored.id), summary(restored)]));
      }
      toast.success(t('removedBackupRestoredToast', { name: restored?.name ?? rev.skillName }));
      loadRoi();
      loadAllRevisions();
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('historyRestoreFailed')));
    } finally {
      setRestoringRemovedRevId(null);
    }
  };

  const removedBackups = useMemo(() => {
    const activeNames = new Set((skills ?? []).map((s) => s.name));
    const seen = new Set<string>();
    const out: SkillRevisionRecord[] = [];
    for (const rev of allRevisions) {
      if (!rev.skillName || activeNames.has(rev.skillName) || seen.has(rev.skillName)) continue;
      seen.add(rev.skillName);
      out.push(rev);
    }
    return out.slice(0, 10);
  }, [allRevisions, skills]);

  const handleCuratorAction = async (item: CuratedSkillItem, action: SkillCuratorDecision) => {
    setCuratorBusyKey(item.skillKey);
    try {
      const res = await skillRoiApi.curatorAction(item.skillKey, action);
      if (res.deletedSkillId) {
        setSkills((cur) => (cur ?? []).filter((s) => s.id !== res.deletedSkillId));
      }
      toast.success(
        action === 'keep'
          ? t('curatorKeptToast', { name: item.title })
          : t('curatorArchivedToast', { name: item.title }),
      );
      loadCurator();
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('curatorActionFailed')));
    } finally {
      setCuratorBusyKey(null);
    }
  };

  const handleTogglePin = async (s: UserSkillSummary) => {
    const nextPinned = !pinnedSet.has(s.name);
    setPinBusyId(s.id);
    try {
      await skillsApi.setPinned(s.id, nextPinned);
      const applyPin = (prev: SkillCurationReport | null): SkillCurationReport | null => {
        if (!prev) return prev;
        const set = new Set(prev.pinnedNames ?? []);
        if (nextPinned) set.add(s.name);
        else set.delete(s.name);
        return { ...prev, pinnedNames: Array.from(set).sort() };
      };
      setRoiReport(applyPin);
      toast.success(nextPinned ? t('pinnedToast', { name: s.name }) : t('unpinnedToast', { name: s.name }));
      loadRoi();
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('pinFailed')));
    } finally {
      setPinBusyId(null);
    }
  };

  const handleMergeOverlap = async (pair: SkillOverlapProposal) => {
    setCuratorBusyKey(pair.pairKey);
    try {
      const res = await skillRoiApi.mergeOverlap(pair.primaryId, pair.secondaryId);
      setSkills((cur) =>
        sortByName(
          (cur ?? [])
            .filter((x) => x.id !== res.removedSkillId)
            .map((x) => (x.id === res.mergedSkill.id ? summary(res.mergedSkill) : x)),
        ),
      );
      toast.success(t('curatorMergedToast', { primary: pair.primaryName, secondary: pair.secondaryName }));
      loadCurator();
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('curatorMergeFailed')));
    } finally {
      setCuratorBusyKey(null);
    }
  };

  const handleDismissOverlap = async (pair: SkillOverlapProposal) => {
    setCuratorBusyKey(pair.pairKey);
    try {
      await skillRoiApi.dismissOverlap(pair.primaryId, pair.secondaryId);
      toast.success(t('curatorDismissedToast', { primary: pair.primaryName, secondary: pair.secondaryName }));
      loadCurator();
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('curatorActionFailed')));
    } finally {
      setCuratorBusyKey(null);
    }
  };

  const cancelDelete = (s: UserSkillSummary) => { setConfirmingDelete(null); returnFocusTo(`delete:${s.id}`); };

  const remove = async (s: UserSkillSummary) => {
    setDeleting(s.id);
    try {
      await skillsApi.remove(s.id);
      if (historyOpenId === s.id) setHistoryOpenId(null);
      setSkills((cur) => (cur ?? []).filter((x) => x.id !== s.id));
      toast.message(t('deletedToast', { name: s.name }));
      returnFocusTo('new');
      loadRoi();
    } catch (err) {
      if (httpStatus(err) === 404) { setSkills((cur) => (cur ?? []).filter((x) => x.id !== s.id)); returnFocusTo('new'); }
      else { toast.error(skillApiErrorMessage(err, t('deleteFailed'))); returnFocusTo(`delete:${s.id}`); }
    } finally {
      setDeleting(null);
      setConfirmingDelete(null);
    }
  };

  const formOpen = editing === 'new' || editing === 'import' || editing === 'teach';

  return (
    <div ref={rootRef} className="max-w-2xl min-w-0 space-y-6" data-skills-tab>
      <div>
        <div className="mb-1 flex items-center gap-2">
          <Puzzle className="size-4 text-brand-accent" aria-hidden="true" />
          <h2 ref={headingRef} tabIndex={-1} className="text-sm font-semibold outline-none">{t('tabTitle')}</h2>
        </div>
        <p className="text-xs text-muted-foreground">
          {t.rich('tabIntro', { digbyDir: code(DIGBY_SKILLS_DIR), claudeDir: code(CLAUDE_SKILLS_DIR) })}
        </p>
      </div>

      <SectionTabs section={section} onChange={changeSection} pending={pendingCount} />

      {section === 'builtin' && (
        <div role="tabpanel" id="skills-panel-builtin" aria-labelledby="skills-tab-builtin">
          <SkillLibraryBrowser onCustomized={(skill) => setSkills((cur) => sortByName([...(cur ?? []).filter((x) => x.id !== skill.id), summary(skill)]))} />
        </div>
      )}
      {section === 'hub' && (
        <div role="tabpanel" id="skills-panel-hub" aria-labelledby="skills-tab-hub">
          <SkillHubBrowser
            ownedNames={ownedNames}
            atCap={atCap}
            onInstalled={(skill) => {
              setSkills((cur) => sortByName([...(cur ?? []).filter((x) => x.id !== skill.id), summary(skill)]));
              loadRoi();
            }}
          />
        </div>
      )}
      {section === 'suggested' && (
        <div role="tabpanel" id="skills-panel-suggested" aria-labelledby="skills-tab-suggested">
          <SkillSuggestions onPendingCount={onPendingCount} onAccepted={(skill) => setSkills((cur) => sortByName([...(cur ?? []).filter((x) => x.id !== skill.id), summary(skill)]))} />
        </div>
      )}
      {section === 'registry' && (
        <div role="tabpanel" id="skills-panel-registry" aria-labelledby="skills-tab-registry">
          <SkillRegistryBrowser />
        </div>
      )}

      {section === 'mine' && (
        <div role="tabpanel" id="skills-panel-mine" aria-labelledby="skills-tab-mine" aria-busy={loading && !skills} className="space-y-6">
          {loading && !skills ? (
            <div className="flex items-center justify-center py-12 text-muted-foreground" role="status" aria-label={t('mineLoading')}>
              <Loader2 className="size-5 animate-spin" aria-hidden="true" />
            </div>
          ) : loadError && !skills ? (
            <LoadErrorState message={t('mineLoadError')} onRetry={load} retrying={loading} className="py-6" />
          ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            {!formOpen && (
              <>
                <button type="button" data-focus-target="new" onClick={() => openForm('new')} disabled={atCap} className={BTN_PRIMARY}>
                  <Plus className="size-3.5" aria-hidden="true" /> {t('newSkill')}
                </button>
                <button type="button" data-focus-target="import" onClick={() => openForm('import')} disabled={atCap} className={BTN_GHOST}>
                  <FileUp className="size-3.5" aria-hidden="true" /> {t('importSkillMd')}
                </button>
                <button type="button" data-focus-target="teach" onClick={() => openForm('teach')} className={BTN_GHOST}>
                  <Sparkles className="size-3.5" aria-hidden="true" /> {t('teachSkill')}
                </button>
              </>
            )}
            <span className="text-[11.5px] text-muted-foreground tabular-nums">{t('skillCount', { count: list.length, limit })}</span>
          </div>
          {atCap && !formOpen && (
            <p className="text-[11.5px] text-muted-foreground">{t('atCap', { limit })}</p>
          )}

          {editing === 'new' && <SkillForm takenNames={takenExcept()} onSave={(d) => save(d)} onCancel={closeForm} />}
          {editing === 'import' && <SkillImportForm onImport={importSkill} onCancel={closeForm} />}
          {editing === 'teach' && <SkillLearnForm onLearn={learnSkill} onCancel={closeForm} />}

          {list.length === 0 ? (
            !formOpen && (
              <p className="text-xs text-muted-foreground" data-skills-empty>{t('mineEmpty')}</p>
            )
          ) : (
            <ul className="space-y-1.5" aria-label={t('mineListAria')}>
              {list.map((s) => {
                if (editing === s.id && editingSkill) {
                  return (
                    <li key={s.id}>
                      <SkillForm initial={editingSkill} takenNames={takenExcept(s.id)} onSave={(d) => save(d, s.id)} onCancel={closeForm} />
                    </li>
                  );
                }
                const roiItem = roiByKey.get(s.id) ?? roiByKey.get(s.name.toLowerCase());
                const isPinned = pinnedSet.has(s.name);
                return (
                  <li key={s.id} data-skill-row={s.name} className="min-w-0 rounded-lg border border-border px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="min-w-0 truncate font-mono text-xs font-medium">{s.name}</code>
                      <ScanBadge scan={s.scan} />
                      {isPinned && (
                        <span
                          data-skill-pinned={s.name}
                          className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground"
                        >
                          <Pin className="size-2.5" aria-hidden="true" />
                          {t('pinnedBadge')}
                        </span>
                      )}
                      {roiItem && <RoiBadge roi={roiItem.roi} />}
                      <span className="flex-1" />
                      <button
                        type="button"
                        data-skill-pin={s.name}
                        disabled={pinBusyId === s.id}
                        onClick={() => void handleTogglePin(s)}
                        aria-label={isPinned ? t('unpinAria', { name: s.name }) : t('pinAria', { name: s.name })}
                        aria-pressed={isPinned}
                        title={isPinned ? t('unpinSkill') : t('pinSkill')}
                        className={cn(ICON_BTN, isPinned && 'bg-muted text-foreground')}
                      >
                        {pinBusyId === s.id ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : isPinned ? (
                          <PinOff className="size-3.5" aria-hidden="true" />
                        ) : (
                          <Pin className="size-3.5" aria-hidden="true" />
                        )}
                      </button>
                      <button
                        type="button"
                        data-focus-target={`history:${s.id}`}
                        data-skill-history-toggle={s.name}
                        onClick={() => toggleHistory(s)}
                        aria-label={t('historyAria', { name: s.name })}
                        aria-expanded={historyOpenId === s.id}
                        title={t('history')}
                        className={cn(ICON_BTN, historyOpenId === s.id && 'bg-muted text-foreground')}
                      >
                        <History className="size-3.5" aria-hidden="true" />
                      </button>
                      <button type="button" data-focus-target={`edit:${s.id}`} onClick={() => void openEdit(s)} disabled={opening === s.id} aria-label={t('editAria', { name: s.name })} title={t('edit')} className={ICON_BTN}>
                        {opening === s.id ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Pencil className="size-3.5" aria-hidden="true" />}
                      </button>
                      <button type="button" data-focus-target={`delete:${s.id}`} onClick={() => setConfirmingDelete(s.id)} aria-label={t('deleteAria', { name: s.name })} aria-expanded={confirmingDelete === s.id} title={t('delete')} className={cn(ICON_BTN, 'hover:text-destructive')}>
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                    <p className="mt-1 line-clamp-2 break-words text-[11.5px] text-muted-foreground">{s.description}</p>
                    {historyOpenId === s.id && (
                      <SkillHistoryPanel
                        skillName={s.name}
                        loading={historyLoading}
                        error={historyError}
                        revisions={historyRevisions}
                        references={historyReferences}
                        selectedRefPath={selectedRefPath}
                        restoringRevId={restoringRevId}
                        onSelectRef={setSelectedRefPath}
                        onRetry={() => loadHistory(s.id)}
                        onRestore={(rev) => void restoreRevision(s, rev)}
                      />
                    )}
                    {confirmingDelete === s.id && (
                      <div
                        role="group"
                        aria-label={t('confirmDeleteAria', { name: s.name })}
                        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); cancelDelete(s); } }}
                        className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-xs"
                      >
                        <span className="min-w-0 break-words">{t('confirmDelete', { name: s.name })}</span>
                        <span className="flex-1" />
                        <button
                          type="button"
                          onClick={() => void remove(s)}
                          disabled={deleting === s.id}
                          className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-2.5 py-1 text-xs text-destructive-foreground disabled:opacity-40"
                        >
                          {deleting === s.id && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('delete')}
                        </button>
                        <button type="button" ref={confirmCancelRef} onClick={() => cancelDelete(s)} className={BTN_GHOST}>{t('cancel')}</button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          <SkillCuratorCard
            report={roiReport}
            loading={curatorLoading}
            error={curatorError}
            open={curatorOpen}
            busyKey={curatorBusyKey}
            onToggle={toggleCurator}
            onRetry={loadCurator}
            onAction={handleCuratorAction}
            onMergeOverlap={handleMergeOverlap}
            onDismissOverlap={handleDismissOverlap}
          />

          {removedBackups.length > 0 && (
            <section data-removed-skill-backups className="rounded-xl border border-border bg-muted/20 px-3 py-2.5 space-y-2">
              <div>
                <h3 className="text-xs font-semibold text-foreground">{t('removedBackupsHeading')}</h3>
                <p className="text-[11.5px] text-muted-foreground">{t('removedBackupsHelp')}</p>
              </div>
              <ul className="space-y-1.5">
                {removedBackups.map((rev) => {
                  const busy = restoringRemovedRevId === rev.revId;
                  return (
                    <li
                      key={rev.revId}
                      data-removed-backup-row={rev.skillName}
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/60 px-3 py-2"
                    >
                      <code className="font-mono text-xs font-medium text-foreground">{rev.skillName}</code>
                      {rev.reason && (
                        <span className="min-w-0 truncate text-[11px] text-muted-foreground">{rev.reason}</span>
                      )}
                      <span className="flex-1" />
                      <button
                        type="button"
                        data-restore-removed-skill={rev.skillName}
                        disabled={busy}
                        onClick={() => void handleRestoreRemovedSkill(rev)}
                        className={BTN_GHOST}
                      >
                        {busy ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <RotateCcw className="size-3" aria-hidden="true" />}
                        {busy ? t('historyRestoring') : t('removedBackupRestore')}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          </>
          )}
        </div>
      )}
    </div>
  );
}
