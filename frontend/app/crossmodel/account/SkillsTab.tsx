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
 * refuses them). Same shape as the Prompts tab (CHAT-9).
 *
 * ENG-20: three sections — My skills (each with its scan badge; a save the
 * scan blocks shows the findings in the form, warnings save and are shown),
 * Suggested (skills Digby proposed, skills/SkillSuggestions.tsx) and Registry
 * (the signed instance registry, skills/SkillRegistryBrowser.tsx). Deep link:
 * ?tab=skills&section=suggested|registry. New copy goes through useT('skills').
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { FileUp, Loader2, Pencil, Plus, Puzzle, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import {
  SKILL_LIMITS,
  SKILL_NAME_RE,
  scanErrorOf,
  skillApiErrorMessage,
  skillSuggestionsApi,
  skillsApi,
  utf8Bytes,
  type ScanSummary,
  type UserSkill,
  type UserSkillInput,
  type UserSkillSummary,
} from '@/lib/api/skills';
import { ScanBadge, ScanFindings } from './skills/SkillScan';
import { SkillSuggestions } from './skills/SkillSuggestions';
import { SkillRegistryBrowser } from './skills/SkillRegistryBrowser';

const INPUT =
  'w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-brand-ring ' +
  'aria-[invalid=true]:border-destructive';
const BTN_PRIMARY =
  'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs text-brand-foreground disabled:opacity-40';
const BTN_GHOST =
  'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-40';
const ICON_BTN = 'rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground';
const KB = Math.round(SKILL_LIMITS.bodyMaxBytes / 1024);

const httpStatus = (err: unknown) => (err as { response?: { status?: number } })?.response?.status;

type DraftErrors = Partial<Record<keyof UserSkillInput, string>>;

/** Client-side bounds (the server re-checks every one). Pure. */
export function validateSkillDraft(d: UserSkillInput): DraftErrors {
  const errs: DraftErrors = {};
  if (!SKILL_NAME_RE.test(d.name)) errs.name = 'Use 1–64 lowercase letters, digits and hyphens, starting with a letter or digit.';
  if (!d.description.trim()) errs.description = 'Add a one-line description — it is what Digby reads to decide when to use the skill.';
  else if (/[\r\n]/.test(d.description)) errs.description = 'Keep the description on one line.';
  else if (d.description.length > SKILL_LIMITS.descriptionMax) errs.description = `Keep the description under ${SKILL_LIMITS.descriptionMax.toLocaleString('en-US')} characters.`;
  if (!d.body.trim()) errs.body = 'Add the instructions Digby should follow.';
  else if (utf8Bytes(d.body) > SKILL_LIMITS.bodyMaxBytes) errs.body = `Instructions must be at most ${KB} KB.`;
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
    const errs = validateSkillDraft(draft);
    if (!errs.name && takenNames.has(draft.name)) errs.name = `You already have a skill named ${draft.name}.`;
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
      const message = skillApiErrorMessage(err, 'Could not save the skill. Try again.');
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
      aria-label={initial ? `Edit ${initial.name}` : 'New skill'}
    >
      <div>
        <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium">Name</label>
        <input
          ref={nameRef}
          id={`${ids}-name`}
          value={name}
          maxLength={SKILL_LIMITS.nameMax}
          placeholder="release-notes"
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
        <label htmlFor={`${ids}-description`} className="mb-1 block text-xs font-medium">Description</label>
        <input
          ref={descriptionRef}
          id={`${ids}-description`}
          value={description}
          maxLength={SKILL_LIMITS.descriptionMax}
          placeholder="e.g. Write release notes from the merged pull requests, grouped by area."
          onChange={(e) => setDescription(e.target.value)}
          aria-invalid={!!errors.description}
          aria-describedby={`${ids}-description-help${errors.description ? ` ${ids}-description-error` : ''}`}
          className={INPUT}
        />
        <p id={`${ids}-description-help`} className="mt-1 text-[11.5px] text-muted-foreground">
          One line saying what the skill does and when to use it. Digby reads only this until a task matches.
        </p>
        {fieldError('description')}
      </div>

      <div>
        <label htmlFor={`${ids}-body`} className="mb-1 block text-xs font-medium">Instructions</label>
        <textarea
          ref={bodyRef}
          id={`${ids}-body`}
          value={body}
          rows={10}
          placeholder={'# Release notes\n\n1. List the pull requests merged since the last tag.\n2. Group them by area.\n3. …'}
          onChange={(e) => setBody(e.target.value)}
          aria-invalid={!!errors.body}
          aria-describedby={`${ids}-body-help${errors.body ? ` ${ids}-body-error` : ''}`}
          className={cn(INPUT, 'resize-y font-mono text-[12.5px] leading-relaxed')}
        />
        <p id={`${ids}-body-help`} className="mt-1 flex justify-between gap-3 text-[11.5px] text-muted-foreground">
          <span>Markdown. Digby loads these when a task matches the description.</span>
          <span className="shrink-0 tabular-nums">{(bytes / 1024).toFixed(1)} / {KB} KB</span>
        </p>
        {fieldError('body')}
      </div>

      {formError && <p role="alert" className="text-[12px] text-destructive">{formError}</p>}
      <ScanFindings scan={blockedScan} title={t('scanBlockedTitle')} />
      {!blockedScan && initial?.scan && initial.scan.verdict !== 'clean' && <ScanFindings scan={initial.scan as ScanSummary} />}

      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving} className={BTN_PRIMARY}>
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          {initial ? 'Save changes' : 'Save skill'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className={BTN_GHOST}>Cancel</button>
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
    if (file.size > SKILL_LIMITS.bodyMaxBytes) { setError(`That file is over ${KB} KB — a SKILL.md can be at most ${KB} KB.`); return; }
    setError(null);
    setContent(await file.text());
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!content.trim()) { setError('Paste the contents of a SKILL.md, or choose the file.'); return; }
    if (utf8Bytes(content) > SKILL_LIMITS.bodyMaxBytes) { setError(`A SKILL.md can be at most ${KB} KB.`); return; }
    setBusy(true);
    setError(null);
    setBlockedScan(null);
    try {
      await onImport(content);
    } catch (err) {
      const blocked = scanErrorOf(err);
      if (blocked) setBlockedScan(blocked.scan);
      setError(blocked ? blocked.message : skillApiErrorMessage(err, 'Could not import that SKILL.md. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form data-skill-import onSubmit={submit} noValidate className="space-y-3 rounded-xl border border-border p-3" aria-label="Import a SKILL.md">
      <div>
        <label htmlFor={`${ids}-content`} className="mb-1 block text-xs font-medium">SKILL.md</label>
        <textarea
          id={`${ids}-content`}
          value={content}
          rows={10}
          placeholder={'---\nname: release-notes\ndescription: Write release notes from merged pull requests.\n---\n\n# Release notes\n…'}
          onChange={(e) => setContent(e.target.value)}
          aria-invalid={!!error}
          aria-describedby={`${ids}-help${error ? ` ${ids}-error` : ''}`}
          className={cn(INPUT, 'resize-y font-mono text-[12.5px] leading-relaxed')}
        />
        <p id={`${ids}-help`} className="mt-1 text-[11.5px] text-muted-foreground">
          The file must start with front-matter holding a <code className="font-mono">name</code> and a{' '}
          <code className="font-mono">description</code>. Other keys, such as <code className="font-mono">allowed-tools</code>, are ignored.
        </p>
        {error && <p id={`${ids}-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{error}</p>}
      </div>
      <ScanFindings scan={blockedScan} title={t('scanBlockedTitle')} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={busy} className={BTN_PRIMARY}>
          {busy && <Loader2 className="size-3.5 animate-spin" />} Import
        </button>
        <button type="button" onClick={() => fileRef.current?.click()} disabled={busy} className={BTN_GHOST}>
          <FileUp className="size-3.5" /> Choose file
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".md,text/markdown,text/plain"
          className="hidden"
          aria-label="SKILL.md file"
          onChange={(e) => { void readFile(e.target.files?.[0]); e.target.value = ''; }}
        />
        <button type="button" onClick={onCancel} disabled={busy} className={BTN_GHOST}>Cancel</button>
      </div>
    </form>
  );
}

type SkillsSection = 'mine' | 'suggested' | 'registry';
const SECTIONS: readonly SkillsSection[] = ['mine', 'suggested', 'registry'];

function initialSection(): SkillsSection {
  if (typeof window === 'undefined') return 'mine';
  const s = new URLSearchParams(window.location.search).get('section');
  return s === 'suggested' || s === 'registry' ? s : 'mine';
}

/** ENG-20 — the section switcher: My skills / Suggested (with the pending count) / Registry. */
function SectionTabs({ section, onChange, pending }: { section: SkillsSection; onChange: (s: SkillsSection) => void; pending: number }) {
  const t = useT('skills');
  const label: Record<SkillsSection, string> = { mine: t('sectionMine'), suggested: t('sectionSuggested'), registry: t('sectionRegistry') };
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

export function SkillsTab() {
  const t = useT('skills');
  const [section, setSection] = useState<SkillsSection>(initialSection);
  const [pendingCount, setPendingCount] = useState(0);
  const [skills, setSkills] = useState<UserSkillSummary[] | null>(null);
  const [limit, setLimit] = useState(50);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  /** 'new', 'import', a skill id being edited, or null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [editingSkill, setEditingSkill] = useState<UserSkill | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setLoadError(false);
    skillsApi.list()
      .then((r) => { setSkills(r.skills); setLimit(r.limit); })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);
  // The Suggested badge: one light read at mount (a failure just hides the count).
  useEffect(() => { skillSuggestionsApi.list().then((r) => setPendingCount(r.pending.length)).catch(() => undefined); }, []);
  const onPendingCount = useCallback((n: number) => setPendingCount(n), []);
  const changeSection = (next: SkillsSection) => {
    setSection(next);
    try {
      const url = new URL(window.location.href);
      if (next === 'mine') url.searchParams.delete('section'); else url.searchParams.set('section', next);
      window.history.replaceState(window.history.state, '', url.toString());
    } catch { /* deep link is a convenience */ }
  };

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

  const openEdit = async (s: UserSkillSummary) => {
    setConfirmingDelete(null);
    setOpening(s.id);
    try {
      const full = await skillsApi.get(s.id);
      setEditingSkill(full);
      setEditing(s.id);
    } catch (err) {
      if (httpStatus(err) === 404) setSkills((cur) => (cur ?? []).filter((x) => x.id !== s.id));
      toast.error(skillApiErrorMessage(err, 'Could not open the skill.'));
    } finally {
      setOpening(null);
    }
  };

  const save = async (draft: UserSkillInput, id?: string) => {
    const saved = id ? await skillsApi.update(id, draft) : await skillsApi.create(draft);
    setSkills((cur) => sortByName(id ? (cur ?? []).map((s) => (s.id === id ? summary(saved) : s)) : [...(cur ?? []), summary(saved)]));
    close();
    announceSaved(saved, id ? `Saved ${saved.name}` : `Added ${saved.name}`);
  };

  const importSkill = async (content: string) => {
    const saved = await skillsApi.importSkillMd(content);
    setSkills((cur) => sortByName([...(cur ?? []), summary(saved)]));
    close();
    const ignored = saved.ignoredKeys?.length ? ` (ignored: ${saved.ignoredKeys.join(', ')})` : '';
    announceSaved(saved, `Imported ${saved.name}${ignored}`);
  };

  const remove = async (s: UserSkillSummary) => {
    setDeleting(s.id);
    try {
      await skillsApi.remove(s.id);
      setSkills((cur) => (cur ?? []).filter((x) => x.id !== s.id));
      toast.message(`Deleted ${s.name}`);
    } catch (err) {
      if (httpStatus(err) === 404) setSkills((cur) => (cur ?? []).filter((x) => x.id !== s.id));
      else toast.error(skillApiErrorMessage(err, 'Could not delete the skill.'));
    } finally {
      setDeleting(null);
      setConfirmingDelete(null);
    }
  };

  if (loading && !skills) {
    return <div className="flex items-center justify-center py-16 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>;
  }

  return (
    <div className="max-w-2xl space-y-6" data-skills-tab>
      <div>
        <div className="mb-1 flex items-center gap-2">
          <Puzzle className="size-4 text-brand-accent" aria-hidden="true" />
          <h2 className="text-sm font-semibold">Skills</h2>
        </div>
        <p className="text-xs text-muted-foreground">
          A skill teaches Digby how you want a kind of task done — your release notes, your report format, your review
          checklist. Digby sees each skill&apos;s name and description, and loads the instructions only when a task matches,
          in chats and coding sessions. A coding session also uses the repository&apos;s own skills
          (<code className="font-mono">.digby/skills</code> or <code className="font-mono">.claude/skills</code>); when one has
          the same name as yours, the repository&apos;s wins there. Skills never change what Digby is allowed to do.
        </p>
      </div>

      <SectionTabs section={section} onChange={changeSection} pending={pendingCount} />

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

      {section === 'mine' && (<div role="tabpanel" id="skills-panel-mine" aria-labelledby="skills-tab-mine" className="space-y-6">{loadError && !skills ? (
        <LoadErrorState message="Couldn't load your skills." onRetry={load} retrying={loading} className="py-6" />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            {editing !== 'new' && editing !== 'import' && (
              <>
                <button type="button" onClick={() => { close(); setEditing('new'); setConfirmingDelete(null); }} disabled={atCap} className={BTN_PRIMARY}>
                  <Plus className="size-3.5" /> New skill
                </button>
                <button type="button" onClick={() => { close(); setEditing('import'); setConfirmingDelete(null); }} disabled={atCap} className={BTN_GHOST}>
                  <FileUp className="size-3.5" /> Import SKILL.md
                </button>
              </>
            )}
            <span className="text-[11.5px] text-muted-foreground tabular-nums">{list.length} of {limit} skills</span>
          </div>
          {atCap && editing !== 'new' && editing !== 'import' && (
            <p className="text-[11.5px] text-muted-foreground">You have {limit} skills, the most you can keep. Delete one to add another.</p>
          )}

          {editing === 'new' && <SkillForm takenNames={takenExcept()} onSave={(d) => save(d)} onCancel={close} />}
          {editing === 'import' && <SkillImportForm onImport={importSkill} onCancel={close} />}

          {list.length === 0 ? (
            editing !== 'new' && editing !== 'import' && (
              <p className="text-xs text-muted-foreground">No skills yet. Create one, or import a SKILL.md.</p>
            )
          ) : (
            <ul className="space-y-1.5" aria-label="Your skills">
              {list.map((s) => {
                if (editing === s.id && editingSkill) {
                  return (
                    <li key={s.id}>
                      <SkillForm initial={editingSkill} takenNames={takenExcept(s.id)} onSave={(d) => save(d, s.id)} onCancel={close} />
                    </li>
                  );
                }
                return (
                  <li key={s.id} data-skill-row={s.name} className="rounded-lg border border-border px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="min-w-0 truncate font-mono text-xs font-medium">{s.name}</code>
                      <ScanBadge scan={s.scan} />
                      <span className="flex-1" />
                      <button type="button" onClick={() => void openEdit(s)} disabled={opening === s.id} aria-label={`Edit ${s.name}`} title="Edit" className={ICON_BTN}>
                        {opening === s.id ? <Loader2 className="size-3.5 animate-spin" /> : <Pencil className="size-3.5" />}
                      </button>
                      <button type="button" onClick={() => setConfirmingDelete(s.id)} aria-label={`Delete ${s.name}`} title="Delete" className={cn(ICON_BTN, 'hover:text-destructive')}>
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                    <p className="mt-1 line-clamp-2 break-words text-[11.5px] text-muted-foreground">{s.description}</p>
                    {confirmingDelete === s.id && (
                      <div role="group" aria-label={`Confirm deleting ${s.name}`} className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-xs">
                        <span>Delete {s.name}? This can&apos;t be undone.</span>
                        <span className="flex-1" />
                        <button
                          type="button"
                          onClick={() => void remove(s)}
                          disabled={deleting === s.id}
                          className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-2.5 py-1 text-xs text-destructive-foreground disabled:opacity-40"
                        >
                          {deleting === s.id && <Loader2 className="size-3.5 animate-spin" />} Delete
                        </button>
                        <button type="button" onClick={() => setConfirmingDelete(null)} className={BTN_GHOST}>Cancel</button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}</div>)}
    </div>
  );
}
