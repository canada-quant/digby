'use client';

/**
 * Hermes-Plus (P1) — the chat Settings section for an identity chat (an agent's
 * home chat): its pinned SKILL.md definitions (list / pin / edit / unpin, with
 * the safety-scan verdict), the Agent Pack download and "Clone this chat".
 *
 * Lazy-loads on open: the agent is resolved from the owner's own list by this
 * chat's id (`homeChatId`), because the server never sends agent ids outside
 * admin Debug mode. Every string comes from the `chatCapabilities` catalog —
 * F1 says chats and templates, never the retired nouns.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown, Copy, Download, Loader2, Pencil, Plus, Puzzle, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { saveBlob } from '@/lib/api/chat-transfer';
import { chatSettingsHref } from '@/lib/chat-capabilities';
import { capabilityErrorMessage } from '@/lib/api/chat-capabilities';
import {
  namedAgentsApi,
  type AgentSkillDto,
  type AgentSkillPinInput,
  type AgentSkillScan,
  type NamedAgentSummary,
} from '@/lib/api/named-agents';
import { useT } from '@/lib/i18n/client';

const INPUT = 'w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50';
const BUTTON = 'inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent transition-colors';

type AddMode = 'library' | 'skillMd' | 'manual';

export default function AgentPackSection({ chatId }: { chatId: string }) {
  const t = useT('chatCapabilities');
  const router = useRouter();
  const ids = useId();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'unavailable' | 'error'>('idle');
  const [agent, setAgent] = useState<NamedAgentSummary | null>(null);
  const [skills, setSkills] = useState<AgentSkillDto[]>([]);
  const [limit, setLimit] = useState(20);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [mode, setMode] = useState<AddMode>('library');
  const [libraryName, setLibraryName] = useState('');
  const [skillMd, setSkillMd] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [editDescription, setEditDescription] = useState('');
  const [editBody, setEditBody] = useState('');
  const [confirmUnpin, setConfirmUnpin] = useState<string | null>(null);

  useEffect(() => {
    setOpen(false);
    setState('idle');
    setAgent(null);
    setSkills([]);
    setNotice(null);
    setFormError(null);
    setAdding(false);
    setEditing(null);
    setConfirmUnpin(null);
  }, [chatId]);

  const scanLine = (scan: AgentSkillScan | null | undefined): string | null =>
    scan && scan.verdict && scan.verdict !== 'clean' && scan.summary ? t('pinnedSkillsScanWarning', { summary: scan.summary }) : null;

  const load = useCallback(async () => {
    setState('loading');
    setNotice(null);
    try {
      const list = await namedAgentsApi.list();
      const match = (list.agents ?? []).find((a) => a.homeChatId === chatId) ?? null;
      if (!match) {
        setAgent(null);
        setState('unavailable');
        return;
      }
      setAgent(match);
      const res = await namedAgentsApi.skills(match.id);
      setSkills(res.skills ?? []);
      setLimit(res.limit ?? 20);
      setState('ready');
    } catch {
      setState('error');
    }
  }, [chatId]);

  const handleToggle = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    const nextOpen = e.currentTarget.open;
    setOpen(nextOpen);
    if (nextOpen && state === 'idle') void load();
  };

  const downloadPack = async () => {
    if (!agent || busy) return;
    setBusy('download');
    try {
      const file = await namedAgentsApi.downloadPack(agent.id, agent.name);
      saveBlob(new Blob([file.text], { type: 'application/json' }), file.filename);
      toast.success(t('packDownloaded'));
    } catch (err) {
      toast.error(capabilityErrorMessage(err) ?? t('packDownloadFailed'));
    } finally {
      setBusy(null);
    }
  };

  const cloneAgent = async () => {
    if (!agent || busy) return;
    setBusy('clone');
    try {
      const res = await namedAgentsApi.clone(agent.id);
      toast.success(t('cloneCreated', { name: res.agent.name }));
      const target = res.agent.homeChatId;
      if (target) router.push(chatSettingsHref(target));
    } catch (err) {
      toast.error(capabilityErrorMessage(err) ?? t('cloneFailed'));
    } finally {
      setBusy(null);
    }
  };

  const submitSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agent || busy) return;
    let input: AgentSkillPinInput;
    if (mode === 'library') {
      const value = libraryName.trim();
      if (!value) return;
      input = { librarySkill: value };
    } else if (mode === 'skillMd') {
      if (!skillMd.trim()) return;
      input = { skillMd };
    } else {
      if (!name.trim() || !description.trim() || !body.trim()) return;
      input = { name: name.trim(), description: description.trim(), body };
    }
    setBusy('add');
    setFormError(null);
    try {
      const res = await namedAgentsApi.pinSkill(agent.id, input);
      setSkills((prev) => [...prev.filter((s) => s.name !== res.skill.name), res.skill]);
      setNotice(scanLine(res.scan));
      setAdding(false);
      setLibraryName('');
      setSkillMd('');
      setName('');
      setDescription('');
      setBody('');
      toast.success(t('pinnedSkillsPinned'));
    } catch (err) {
      setFormError(capabilityErrorMessage(err) ?? t('pinnedSkillsPinFailed'));
    } finally {
      setBusy(null);
    }
  };

  const saveEdit = async (skill: AgentSkillDto) => {
    if (!agent || busy) return;
    setBusy(`edit:${skill.name}`);
    setFormError(null);
    try {
      const res = await namedAgentsApi.updateSkill(agent.id, skill.name, { description: editDescription.trim(), body: editBody });
      setSkills((prev) => prev.map((s) => (s.name === skill.name ? res.skill : s)));
      setNotice(scanLine(res.scan));
      setEditing(null);
      toast.success(t('pinnedSkillsUpdated'));
    } catch (err) {
      setFormError(capabilityErrorMessage(err) ?? t('pinnedSkillsUpdateFailed'));
    } finally {
      setBusy(null);
    }
  };

  const unpin = async (skill: AgentSkillDto) => {
    if (!agent || busy) return;
    setBusy(`unpin:${skill.name}`);
    setFormError(null);
    try {
      await namedAgentsApi.unpinSkill(agent.id, skill.name);
      setSkills((prev) => prev.filter((s) => s.name !== skill.name));
      setConfirmUnpin(null);
      toast.success(t('pinnedSkillsUnpinned'));
    } catch (err) {
      setFormError(capabilityErrorMessage(err) ?? t('pinnedSkillsUnpinFailed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="px-3 py-2.5 border-t border-border" data-testid="capability-pinned-skills">
      <details open={open} onToggle={handleToggle} className="group">
        <summary className="flex items-center justify-between gap-2 cursor-pointer list-none select-none py-0.5 text-[12px] font-medium text-ink-3 hover:text-foreground transition-colors">
          <span className="inline-flex items-center gap-1.5">
            <Puzzle className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
            <span>{t('pinnedSkillsTitle')}</span>
          </span>
          <ChevronDown className="size-3.5 text-muted-foreground shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>

        <div className="mt-2 space-y-2">
          {!open ? (
            <p className="px-1 text-[11px] leading-snug text-muted-foreground/90">{t('pinnedSkillsOpenHint')}</p>
          ) : state === 'loading' ? (
            <p className="px-1 text-xs text-muted-foreground" data-testid="pinned-skills-loading">{t('pinnedSkillsLoading')}</p>
          ) : state === 'error' ? (
            <p className="px-1 text-xs text-muted-foreground" role="alert" data-testid="pinned-skills-error">
              {t('pinnedSkillsLoadFailed')}{' '}
              <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => void load()}>
                {t('retry')}
              </button>
            </p>
          ) : state === 'unavailable' || !agent ? (
            <p className="px-1 text-xs text-muted-foreground" data-testid="pinned-skills-unavailable">{t('pinnedSkillsUnavailable')}</p>
          ) : (
            <>
              <p className="px-1 text-[11px] leading-snug text-muted-foreground/90">{t('pinnedSkillsHint')}</p>
              {notice && (
                <p className="px-1 text-[11px] leading-snug text-warn-ink" role="status" data-testid="pinned-skills-notice">{notice}</p>
              )}
              {formError && (
                <p className="px-1 text-[11px] leading-snug text-destructive" role="alert" data-testid="pinned-skills-form-error">{formError}</p>
              )}

              {skills.length === 0 ? (
                <p className="px-1 text-xs text-muted-foreground" data-testid="pinned-skills-empty">{t('pinnedSkillsEmpty')}</p>
              ) : (
                <>
                  <ul className="divide-y divide-border rounded-md border border-border" data-testid="pinned-skills-list">
                    {skills.map((skill) => {
                      const isEditing = editing === skill.name;
                      const isConfirming = confirmUnpin === skill.name;
                      return (
                        <li key={skill.name} className="px-2.5 py-2 space-y-1.5" data-pinned-skill={skill.name}>
                          {isEditing ? (
                            <div className="space-y-1.5">
                              <p className="font-mono text-xs text-foreground break-words">{skill.name}</p>
                              <label htmlFor={`${ids}-edit-desc-${skill.name}`} className="block text-[11px] text-muted-foreground">
                                {t('pinnedSkillsDescriptionLabel')}
                              </label>
                              <input
                                id={`${ids}-edit-desc-${skill.name}`}
                                value={editDescription}
                                maxLength={1024}
                                onChange={(e) => setEditDescription(e.target.value)}
                                className={INPUT}
                                disabled={Boolean(busy)}
                                data-testid="pinned-skill-edit-description"
                              />
                              <label htmlFor={`${ids}-edit-body-${skill.name}`} className="block text-[11px] text-muted-foreground">
                                {t('pinnedSkillsBodyLabel')}
                              </label>
                              <textarea
                                id={`${ids}-edit-body-${skill.name}`}
                                rows={5}
                                value={editBody}
                                onChange={(e) => setEditBody(e.target.value)}
                                className={`${INPUT} resize-y font-mono`}
                                disabled={Boolean(busy)}
                                data-testid="pinned-skill-edit-body"
                              />
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  className={BUTTON}
                                  disabled={Boolean(busy)}
                                  onClick={() => void saveEdit(skill)}
                                  data-testid="pinned-skill-save-edit"
                                >
                                  {busy === `edit:${skill.name}` ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                                  {busy === `edit:${skill.name}` ? t('pinnedSkillsSavingEdit') : t('pinnedSkillsSaveEdit')}
                                </button>
                                <button type="button" className={BUTTON} disabled={Boolean(busy)} onClick={() => setEditing(null)}>
                                  {t('cancel')}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-1">
                              <div className="flex items-start gap-1.5">
                                <div className="min-w-0 flex-1">
                                  <p className="font-mono text-xs text-foreground break-words">{skill.name}</p>
                                  <p className="mt-0.5 text-[11.5px] text-muted-foreground break-words">{skill.description}</p>
                                </div>
                                {!isConfirming && (
                                  <>
                                    <button
                                      type="button"
                                      className="p-1 rounded text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"
                                      disabled={Boolean(busy)}
                                      onClick={() => {
                                        setEditing(skill.name);
                                        setEditDescription(skill.description);
                                        setEditBody(skill.body);
                                        setFormError(null);
                                      }}
                                      aria-label={t('pinnedSkillsEdit') + ' ' + skill.name}
                                      data-testid="pinned-skill-edit"
                                    >
                                      <Pencil className="size-3.5" aria-hidden="true" />
                                    </button>
                                    <button
                                      type="button"
                                      className="p-1 rounded text-muted-foreground hover:bg-muted hover:text-destructive transition-colors disabled:opacity-50"
                                      disabled={Boolean(busy)}
                                      onClick={() => {
                                        setConfirmUnpin(skill.name);
                                        setFormError(null);
                                      }}
                                      aria-label={t('pinnedSkillsUnpin') + ' ' + skill.name}
                                      data-testid="pinned-skill-unpin"
                                    >
                                      <Trash2 className="size-3.5" aria-hidden="true" />
                                    </button>
                                  </>
                                )}
                              </div>
                              {isConfirming && (
                                <div className="flex flex-wrap items-center gap-1.5" data-testid="pinned-skill-unpin-confirm">
                                  <span className="text-[11.5px] text-ink-2">{t('pinnedSkillsUnpinConfirm', { name: skill.name })}</span>
                                  <button
                                    type="button"
                                    className={BUTTON}
                                    disabled={Boolean(busy)}
                                    onClick={() => void unpin(skill)}
                                    data-testid="pinned-skill-confirm-unpin"
                                  >
                                    {busy === `unpin:${skill.name}` ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                                    {t('pinnedSkillsConfirm')}
                                  </button>
                                  <button type="button" className={BUTTON} disabled={Boolean(busy)} onClick={() => setConfirmUnpin(null)}>
                                    {t('cancel')}
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  <p className="px-1 text-[10.5px] tabular-nums text-muted-foreground">
                    {t('pinnedSkillsCount', { count: skills.length, limit })}
                  </p>
                </>
              )}

              {adding ? (
                <form onSubmit={(e) => void submitSkill(e)} noValidate className="space-y-1.5 rounded-md border border-border p-2" data-testid="pinned-skill-form">
                  <div role="radiogroup" aria-label={t('pinnedSkillsAdd')} className="flex flex-wrap gap-1">
                    {(['library', 'skillMd', 'manual'] as AddMode[]).map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="radio"
                        aria-checked={mode === m}
                        disabled={Boolean(busy)}
                        onClick={() => setMode(m)}
                        className={`${BUTTON} ${mode === m ? 'bg-muted text-foreground' : ''}`}
                        data-pinned-skill-mode={m}
                      >
                        {m === 'library' ? t('pinnedSkillsModeLibrary') : m === 'skillMd' ? t('pinnedSkillsModeSkillMd') : t('pinnedSkillsModeManual')}
                      </button>
                    ))}
                  </div>
                  {mode === 'library' && (
                    <div>
                      <label htmlFor={`${ids}-lib`} className="block text-[11px] text-muted-foreground">{t('pinnedSkillsLibraryLabel')}</label>
                      <input
                        id={`${ids}-lib`}
                        value={libraryName}
                        maxLength={64}
                        onChange={(e) => setLibraryName(e.target.value)}
                        placeholder={t('pinnedSkillsLibraryPlaceholder')}
                        className={INPUT}
                        disabled={Boolean(busy)}
                        data-testid="pinned-skill-library-input"
                      />
                    </div>
                  )}
                  {mode === 'skillMd' && (
                    <div>
                      <label htmlFor={`${ids}-md`} className="block text-[11px] text-muted-foreground">{t('pinnedSkillsSkillMdLabel')}</label>
                      <textarea
                        id={`${ids}-md`}
                        rows={5}
                        value={skillMd}
                        onChange={(e) => setSkillMd(e.target.value)}
                        placeholder={t('pinnedSkillsSkillMdPlaceholder')}
                        className={`${INPUT} resize-y font-mono`}
                        disabled={Boolean(busy)}
                        data-testid="pinned-skill-md-input"
                      />
                    </div>
                  )}
                  {mode === 'manual' && (
                    <div className="space-y-1.5">
                      <div>
                        <label htmlFor={`${ids}-name`} className="block text-[11px] text-muted-foreground">{t('pinnedSkillsNameLabel')}</label>
                        <input
                          id={`${ids}-name`}
                          value={name}
                          maxLength={64}
                          onChange={(e) => setName(e.target.value)}
                          placeholder={t('pinnedSkillsNamePlaceholder')}
                          className={`${INPUT} font-mono`}
                          disabled={Boolean(busy)}
                          data-testid="pinned-skill-name-input"
                        />
                      </div>
                      <div>
                        <label htmlFor={`${ids}-desc`} className="block text-[11px] text-muted-foreground">{t('pinnedSkillsDescriptionLabel')}</label>
                        <input
                          id={`${ids}-desc`}
                          value={description}
                          maxLength={1024}
                          onChange={(e) => setDescription(e.target.value)}
                          placeholder={t('pinnedSkillsDescriptionPlaceholder')}
                          className={INPUT}
                          disabled={Boolean(busy)}
                          data-testid="pinned-skill-description-input"
                        />
                      </div>
                      <div>
                        <label htmlFor={`${ids}-body`} className="block text-[11px] text-muted-foreground">{t('pinnedSkillsBodyLabel')}</label>
                        <textarea
                          id={`${ids}-body`}
                          rows={4}
                          value={body}
                          onChange={(e) => setBody(e.target.value)}
                          className={`${INPUT} resize-y font-mono`}
                          disabled={Boolean(busy)}
                          data-testid="pinned-skill-body-input"
                        />
                      </div>
                    </div>
                  )}
                  <div className="flex items-center gap-1.5">
                    <button type="submit" disabled={Boolean(busy)} className={BUTTON} data-testid="pinned-skill-submit">
                      {busy === 'add' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                      {busy === 'add' ? t('pinnedSkillsSaving') : t('pinnedSkillsSubmit')}
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(busy)}
                      className={BUTTON}
                      onClick={() => { setAdding(false); setFormError(null); }}
                    >
                      {t('cancel')}
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  type="button"
                  className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
                  onClick={() => { setAdding(true); setFormError(null); }}
                  data-testid="pinned-skill-add"
                >
                  <Plus className="size-4 text-muted-foreground shrink-0" aria-hidden="true" />
                  <span>{t('pinnedSkillsAdd')}</span>
                </button>
              )}

              <div className="flex flex-wrap items-center gap-1.5 px-1 pt-1">
                <button type="button" className={BUTTON} disabled={Boolean(busy)} onClick={() => void downloadPack()} data-testid="pack-download">
                  {busy === 'download' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Download className="size-3.5" aria-hidden="true" />}
                  {busy === 'download' ? t('packDownloading') : t('packDownload')}
                </button>
                <button type="button" className={BUTTON} disabled={Boolean(busy)} onClick={() => void cloneAgent()} data-testid="agent-clone">
                  {busy === 'clone' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                  {busy === 'clone' ? t('cloning') : t('cloneChat')}
                </button>
              </div>
            </>
          )}
        </div>
      </details>
    </section>
  );
}
