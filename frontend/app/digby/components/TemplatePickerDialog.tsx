'use client';

/**
 * "Start from a template" (F1, owner 2026-11-22: "everything is a chat") — the
 * new-chat flow's picker (the home composer's button and the sidebar's account
 * menu). Lists the caller's templates, the ones shared with them, the
 * workspace gallery and the chats teammates shared with their team (GET
 * /templates); picking one starts a new chat seeded from it — or, for a team
 * chat, opens the caller's own conversation with it — and hands the chat id to
 * the host (POST /chats/from-template/:id). A Digby Kids account sees only
 * what its parent or an admin shared (the server narrows it).
 */

import { useEffect, useState } from 'react';
import { Loader2, MessageSquarePlus, Users } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useT } from '@/lib/i18n/client';
import { capabilityErrorMessage, chatCapabilitiesApi, type StartedFromTemplate, type TemplateItem, type TemplateLists } from '@/lib/api/chat-capabilities';
import { CuratedTemplatesGallery, ImportAgentPackPanel } from './AgentPackGallery';

export interface TemplatePickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The started chat (its id, and the template's starters to show). */
  onStarted: (started: StartedFromTemplate) => void;
}

type GroupKey = 'mine' | 'shared' | 'gallery' | 'team';
const GROUP_TITLE: Record<GroupKey, 'yourTemplates' | 'sharedWithYou' | 'gallery' | 'sharedWithTeam'> = {
  mine: 'yourTemplates',
  shared: 'sharedWithYou',
  gallery: 'gallery',
  team: 'sharedWithTeam',
};

export default function TemplatePickerDialog({ open, onOpenChange, onStarted }: TemplatePickerDialogProps) {
  const t = useT('chatCapabilities');
  const [lists, setLists] = useState<TemplateLists | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [starting, setStarting] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setState('loading');
    chatCapabilitiesApi.templates()
      .then((l) => { if (alive) { setLists(l); setState('idle'); } })
      .catch(() => { if (alive) setState('error'); });
    return () => { alive = false; };
  }, [open]);

  const start = async (item: TemplateItem) => {
    setStarting(item.id);
    try {
      const started = await chatCapabilitiesApi.startFromTemplate(item.id);
      onOpenChange(false);
      onStarted(started);
    } catch (err) {
      toast.error(capabilityErrorMessage(err) ?? t('startFailed'));
    } finally {
      setStarting(null);
    }
  };

  const groups = (['mine', 'shared', 'gallery', 'team'] as GroupKey[])
    .map((key) => ({ key, items: lists?.[key] ?? [] }))
    .filter((g) => g.items.length > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" data-testid="template-picker">
        <DialogTitle>{t('pickerTitle')}</DialogTitle>
        <DialogDescription>{t('pickerIntro')}</DialogDescription>
        <CuratedTemplatesGallery onStarted={onStarted} onClose={() => onOpenChange(false)} />
        <div className="max-h-[60vh] overflow-y-auto -mx-1 px-1 space-y-4">
          {state === 'loading' && (
            <p className="flex items-center gap-2 text-sm text-ink-3"><Loader2 className="size-4 animate-spin" />{t('loadingTemplates')}</p>
          )}
          {state === 'error' && <p className="text-sm text-ink-3">{t('templatesLoadFailed')}</p>}
          {state === 'idle' && lists && groups.length === 0 && (
            <p className="text-sm text-ink-3" data-testid="template-picker-empty">{t('noTemplates')}</p>
          )}
          {state === 'idle' && groups.map((g) => (
            <section key={g.key} data-template-group={g.key}>
              <h3 className="mb-1.5 text-[12px] font-medium text-ink-3">{t(GROUP_TITLE[g.key])}</h3>
              <ul className="space-y-1">
                {g.items.map((item) => (
                  <li key={`${g.key}:${item.id}`}>
                    <button
                      type="button"
                      disabled={!!starting}
                      onClick={() => void start(item)}
                      className="flex w-full items-start gap-2.5 rounded-xl border border-line bg-raised px-3 py-2.5 text-left transition-colors duration-150 hover:border-line-2 hover:bg-hover disabled:opacity-50"
                      data-template-item={item.id}
                    >
                      <span aria-hidden="true" className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-[15px]">
                        {item.emoji || (item.kind === 'team' ? <Users className="size-4" /> : <MessageSquarePlus className="size-4" />)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-medium text-ink">{item.name}</span>
                        {item.description && <span className="block truncate text-[12px] text-ink-3">{item.description}</span>}
                        <span className="block text-[11.5px] text-ink-3">
                          {item.kind === 'team' ? t('teamItemHint') : !item.isOwner && item.ownerName ? t('byOwner', { name: item.ownerName }) : null}
                        </span>
                      </span>
                      {starting === item.id && <Loader2 className="mt-1 size-4 shrink-0 animate-spin text-ink-3" aria-label={t('starting')} />}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <ImportAgentPackPanel onStarted={onStarted} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
