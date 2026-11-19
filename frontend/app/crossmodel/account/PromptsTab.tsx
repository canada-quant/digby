'use client';

/**
 * Account → Prompts (CHAT-9) — the personal prompt library behind the chat
 * composer's "/" picker: add, edit, rename and delete saved prompts.
 *
 * Each prompt is a name, a `/command` and the text the composer inserts.
 * `{{placeholder}}` spans in the text are filled in when the prompt is used
 * (the composer selects the first one; Tab moves to the next).
 *
 * The list is the shared in-memory library (lib/saved-prompts-store): this tab
 * force-refreshes it on mount and writes every save / delete straight back, so
 * the picker sees changes on the next "/" without another fetch. Prompt text
 * is shown as React text — never rendered as HTML.
 *
 * Child accounts never reach this tab (the account page bounces them, and the
 * API refuses them).
 */

import { useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Pencil, Plus, SquareSlash, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { promptApiErrorMessage, promptsApi, type SavedPrompt } from '@/lib/api/prompts';
import { getSavedPromptsState, loadSavedPrompts, setSavedPrompts, useSavedPrompts } from '@/lib/saved-prompts-store';
import {
  BUILTIN_SLASH_COMMANDS,
  PROMPT_LIMITS,
  builtinClash,
  placeholderNames,
  sanitizeCommandInput,
  suggestCommand,
  validatePromptDraft,
  type BuiltinSlashCommand,
  type PromptDraft,
  type PromptDraftErrors,
} from '@/lib/saved-prompts';

const INPUT =
  'w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-brand-ring ' +
  'aria-[invalid=true]:border-destructive';
const BTN_PRIMARY =
  'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs text-brand-foreground disabled:opacity-40';
const BTN_GHOST =
  'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-40';
const ICON_BTN = 'rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground';

const httpStatus = (err: unknown) => (err as { response?: { status?: number } })?.response?.status;

export interface PromptFormProps {
  /** The prompt being edited; omitted for a new one. */
  initial?: SavedPrompt;
  /** Commands the user already has (excluding `initial`'s own) — refused before a round trip. */
  takenCommands: ReadonlySet<string>;
  builtins: readonly BuiltinSlashCommand[];
  /** Persist the draft; throw (an API error) to keep the form open with the server's message. */
  onSave: (draft: PromptDraft) => Promise<void>;
  onCancel: () => void;
}

/** The add / edit form. Errors sit under their field and are announced. */
export function PromptForm({ initial, takenCommands, builtins, onSave, onCancel }: PromptFormProps) {
  const ids = useId();
  const [name, setName] = useState(initial?.name ?? '');
  const [command, setCommand] = useState(initial?.command ?? '');
  // A new prompt's command follows its name until the user edits the command.
  const [commandEdited, setCommandEdited] = useState(!!initial);
  const [body, setBody] = useState(initial?.body ?? '');
  const [errors, setErrors] = useState<PromptDraftErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const commandRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { nameRef.current?.focus(); }, []);

  const clash = command ? builtinClash(command, builtins) : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const draft: PromptDraft = { name: name.trim(), command: command.trim(), body };
    const errs = validatePromptDraft(draft);
    if (!errs.command && takenCommands.has(draft.command)) {
      errs.command = `You already have a prompt with the command /${draft.command}.`;
    }
    setErrors(errs);
    setFormError(null);
    if (errs.name) { nameRef.current?.focus(); return; }
    if (errs.command) { commandRef.current?.focus(); return; }
    if (errs.body) { bodyRef.current?.focus(); return; }
    setSaving(true);
    try {
      await onSave(draft);
    } catch (err) {
      const message = promptApiErrorMessage(err, 'Could not save the prompt. Try again.');
      if (httpStatus(err) === 409) { setErrors({ command: message }); commandRef.current?.focus(); }
      else setFormError(message);
    } finally {
      setSaving(false);
    }
  };

  const fieldError = (key: keyof PromptDraft) => errors[key]
    ? <p id={`${ids}-${key}-error`} role="alert" className="mt-1 text-[11.5px] text-destructive">{errors[key]}</p>
    : null;

  return (
    <form
      data-prompt-form={initial ? 'edit' : 'new'}
      onSubmit={submit}
      noValidate
      className="space-y-3 rounded-xl border border-border p-3"
      aria-label={initial ? `Edit /${initial.command}` : 'New prompt'}
    >
      <div>
        <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium">Name</label>
        <input
          ref={nameRef}
          id={`${ids}-name`}
          value={name}
          maxLength={PROMPT_LIMITS.nameMax}
          placeholder="e.g. Daily standup"
          onChange={(e) => {
            setName(e.target.value);
            if (!commandEdited) setCommand(suggestCommand(e.target.value));
          }}
          aria-invalid={!!errors.name}
          aria-describedby={errors.name ? `${ids}-name-error` : undefined}
          className={INPUT}
        />
        {fieldError('name')}
      </div>

      <div>
        <label htmlFor={`${ids}-command`} className="mb-1 block text-xs font-medium">Command</label>
        <div className="flex items-center gap-1">
          <span aria-hidden="true" className="font-mono text-sm text-muted-foreground">/</span>
          <input
            ref={commandRef}
            id={`${ids}-command`}
            value={command}
            maxLength={PROMPT_LIMITS.commandMax}
            placeholder="standup"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => { setCommandEdited(true); setCommand(sanitizeCommandInput(e.target.value)); }}
            aria-invalid={!!errors.command}
            aria-describedby={`${ids}-command-help${errors.command ? ` ${ids}-command-error` : ''}`}
            className={cn(INPUT, 'font-mono')}
          />
        </div>
        <p id={`${ids}-command-help`} className="mt-1 text-[11.5px] text-muted-foreground">
          Type /{command || 'command'} at the start of a message to insert this prompt. Lowercase letters, digits and hyphens.
        </p>
        {clash && (
          <p data-builtin-clash className="mt-1 text-[11.5px] text-warn-ink">
            /{command} is a built-in command, and the built-in wins — this prompt would be hidden in the picker. Pick another command.
          </p>
        )}
        {fieldError('command')}
      </div>

      <div>
        <label htmlFor={`${ids}-body`} className="mb-1 block text-xs font-medium">Prompt</label>
        <textarea
          ref={bodyRef}
          id={`${ids}-body`}
          value={body}
          rows={6}
          maxLength={PROMPT_LIMITS.bodyMax}
          placeholder={'e.g. Summarize what changed in {{project}} since yesterday, as three bullets.'}
          onChange={(e) => setBody(e.target.value)}
          aria-invalid={!!errors.body}
          aria-describedby={`${ids}-body-help${errors.body ? ` ${ids}-body-error` : ''}`}
          className={cn(INPUT, 'resize-y leading-relaxed')}
        />
        <p id={`${ids}-body-help`} className="mt-1 flex justify-between gap-3 text-[11.5px] text-muted-foreground">
          <span>Put <code className="font-mono">{'{{name}}'}</code> where you want to fill something in each time.</span>
          <span className="shrink-0 tabular-nums">{body.length.toLocaleString('en-US')} / {PROMPT_LIMITS.bodyMax.toLocaleString('en-US')}</span>
        </p>
        {fieldError('body')}
      </div>

      {formError && <p role="alert" className="text-[12px] text-destructive">{formError}</p>}

      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving} className={BTN_PRIMARY}>
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          {initial ? 'Save changes' : 'Save prompt'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className={BTN_GHOST}>Cancel</button>
      </div>
    </form>
  );
}

export function PromptsTab({ builtins = BUILTIN_SLASH_COMMANDS }: { builtins?: readonly BuiltinSlashCommand[] }) {
  const library = useSavedPrompts(false);
  const [loading, setLoading] = useState(true);
  /** 'new', a prompt id being edited, or null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    void loadSavedPrompts({ force: true }).finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  const prompts = library.prompts ?? [];
  const atCap = prompts.length >= library.limit;

  const takenExcept = (id?: string) => new Set(prompts.filter((p) => p.id !== id).map((p) => p.command));

  const save = async (draft: PromptDraft, id?: string) => {
    const saved = id ? await promptsApi.update(id, draft) : await promptsApi.create(draft);
    const current = getSavedPromptsState().prompts ?? [];
    setSavedPrompts(id ? current.map((p) => (p.id === id ? saved : p)) : [...current, saved]);
    setEditing(null);
    toast.success(id ? `Saved /${saved.command}` : `Added /${saved.command}`);
  };

  const remove = async (p: SavedPrompt) => {
    setDeleting(p.id);
    try {
      await promptsApi.remove(p.id);
      setSavedPrompts((getSavedPromptsState().prompts ?? []).filter((x) => x.id !== p.id));
      toast.message(`Deleted /${p.command}`);
    } catch (err) {
      // Already gone (deleted in another tab): drop it here too.
      if (httpStatus(err) === 404) setSavedPrompts((getSavedPromptsState().prompts ?? []).filter((x) => x.id !== p.id));
      else toast.error(promptApiErrorMessage(err, 'Could not delete the prompt.'));
    } finally {
      setDeleting(null);
      setConfirmingDelete(null);
    }
  };

  if (loading && !library.prompts) {
    return <div className="flex items-center justify-center py-16 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>;
  }

  return (
    <div className="max-w-2xl space-y-6" data-prompts-tab>
      <div>
        <div className="mb-1 flex items-center gap-2">
          <SquareSlash className="size-4 text-brand-accent" aria-hidden="true" />
          <h2 className="text-sm font-semibold">Saved prompts</h2>
        </div>
        <p className="text-xs text-muted-foreground">
          Save prompts you use often, then type <code className="font-mono">/</code> at the start of any message to insert
          one. It goes into the message box, not straight to Digby, so you can edit it before you send.
          Add <code className="font-mono">{'{{placeholders}}'}</code> for the parts that change: the first one is selected
          when you insert the prompt, and Tab jumps to the next.
        </p>
      </div>

      {library.error && !library.prompts ? (
        <LoadErrorState message="Couldn't load your saved prompts." onRetry={load} retrying={loading} className="py-6" />
      ) : (
        <>
          <div className="flex items-center gap-3">
            {editing !== 'new' && (
              <button
                type="button"
                onClick={() => { setEditing('new'); setConfirmingDelete(null); }}
                disabled={atCap}
                className={BTN_PRIMARY}
              >
                <Plus className="size-3.5" /> New prompt
              </button>
            )}
            <span className="text-[11.5px] text-muted-foreground tabular-nums">
              {prompts.length} of {library.limit} saved
            </span>
          </div>
          {atCap && editing !== 'new' && (
            <p className="text-[11.5px] text-muted-foreground">
              You have {library.limit} saved prompts, the most you can keep. Delete one to add another.
            </p>
          )}

          {editing === 'new' && (
            <PromptForm
              takenCommands={takenExcept()}
              builtins={builtins}
              onSave={(draft) => save(draft)}
              onCancel={() => setEditing(null)}
            />
          )}

          {prompts.length === 0 ? (
            editing !== 'new' && (
              <p className="text-xs text-muted-foreground">No saved prompts yet. Create one to use it with / in any chat.</p>
            )
          ) : (
            <ul className="space-y-1.5" aria-label="Your saved prompts">
              {prompts.map((p) => {
                if (editing === p.id) {
                  return (
                    <li key={p.id}>
                      <PromptForm
                        initial={p}
                        takenCommands={takenExcept(p.id)}
                        builtins={builtins}
                        onSave={(draft) => save(draft, p.id)}
                        onCancel={() => setEditing(null)}
                      />
                    </li>
                  );
                }
                const names = placeholderNames(p.body);
                const shadowedBy = builtinClash(p.command, builtins);
                return (
                  <li key={p.id} data-prompt-row={p.command} className="rounded-lg border border-border px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <code className="shrink-0 font-mono text-xs font-medium">/{p.command}</code>
                      <span className="min-w-0 truncate text-xs">{p.name}</span>
                      <span className="flex-1" />
                      <button
                        type="button"
                        onClick={() => { setEditing(p.id); setConfirmingDelete(null); }}
                        aria-label={`Edit /${p.command}`}
                        title="Edit"
                        className={ICON_BTN}
                      >
                        <Pencil className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingDelete(p.id)}
                        aria-label={`Delete /${p.command}`}
                        title="Delete"
                        className={cn(ICON_BTN, 'hover:text-destructive')}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                    <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-[11.5px] text-muted-foreground">{p.body}</p>
                    {names.length > 0 && (
                      <p className="mt-1 flex flex-wrap gap-1 text-[11px] text-muted-foreground">
                        Fills in:
                        {names.map((n) => <code key={n} className="rounded bg-muted px-1 font-mono">{`{{${n}}}`}</code>)}
                      </p>
                    )}
                    {shadowedBy && (
                      <p className="mt-1 text-[11px] text-warn-ink">
                        Hidden in the picker: the built-in /{p.command} uses this command. Rename it to use it.
                      </p>
                    )}
                    {confirmingDelete === p.id && (
                      <div role="group" aria-label={`Confirm deleting /${p.command}`} className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-xs">
                        <span>Delete /{p.command}? This can&apos;t be undone.</span>
                        <span className="flex-1" />
                        <button
                          type="button"
                          onClick={() => void remove(p)}
                          disabled={deleting === p.id}
                          className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-2.5 py-1 text-xs text-destructive-foreground disabled:opacity-40"
                        >
                          {deleting === p.id && <Loader2 className="size-3.5 animate-spin" />} Delete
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
      )}
    </div>
  );
}
