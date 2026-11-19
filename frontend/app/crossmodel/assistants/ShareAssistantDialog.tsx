'use client';

/**
 * Share an assistant (CHAT-11): with people by email, or with a group from
 * the owner's workspaces. Sharing a private assistant makes it "shared"; the
 * list shows everyone it is shared with, each removable. A Digby Kids account
 * can be given an assistant only by its parent (the owner) or an admin — the
 * server answers any other attempt like an unknown address.
 */

import { useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, UserRound, Users, X } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  assistantApiErrorMessage,
  assistantsApi,
  type AssistantShare,
  type AssistantSummary,
  type AssistantVisibility,
  type ShareableGroup,
} from '@/lib/api/assistants';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { BTN_GHOST, BTN_PRIMARY, ICON_BTN } from './AssistantCard';

const INPUT =
  'w-full rounded-md border border-line bg-transparent px-2.5 py-1.5 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand-ring';

export function ShareAssistantDialog({ assistant, open, onOpenChange, onVisibilityChange }: {
  assistant: AssistantSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onVisibilityChange?: (id: string, visibility: AssistantVisibility) => void;
}) {
  const ids = useId();
  const [shares, setShares] = useState<AssistantShare[] | null>(null);
  const [groups, setGroups] = useState<ShareableGroup[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [email, setEmail] = useState('');
  const [groupId, setGroupId] = useState('');
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async (id: string) => {
    setLoadError(false);
    setShares(null);
    try {
      const [s, g] = await Promise.all([assistantsApi.shares(id), assistantsApi.groups().catch(() => [] as ShareableGroup[])]);
      setShares(s);
      setGroups(g);
    } catch {
      setLoadError(true);
    }
  };

  useEffect(() => {
    if (open && assistant) {
      setEmail('');
      setGroupId('');
      setError(null);
      void load(assistant.id);
    }
  }, [open, assistant?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!assistant) return null;

  const add = async (target: { email: string } | { groupId: string }) => {
    setAdding(true);
    setError(null);
    try {
      const r = await assistantsApi.share(assistant.id, target);
      setShares(r.shares);
      if (r.visibility !== assistant.visibility) onVisibilityChange?.(assistant.id, r.visibility);
      setEmail('');
      setGroupId('');
      toast.success(`Shared ${assistant.name}`);
    } catch (err) {
      setError(assistantApiErrorMessage(err, 'Could not share the assistant.'));
    } finally {
      setAdding(false);
    }
  };

  const remove = async (s: AssistantShare) => {
    setRemoving(s.id);
    try {
      const r = await assistantsApi.unshare(assistant.id, s.id);
      setShares(r.shares);
    } catch (err) {
      toast.error(assistantApiErrorMessage(err, 'Could not remove that share.'));
    } finally {
      setRemoving(null);
    }
  };

  const sharedGroupIds = new Set((shares ?? []).filter((s) => s.group).map((s) => s.group!.id));
  const availableGroups = groups.filter((g) => !sharedGroupIds.has(g.id));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Share {assistant.name}</DialogTitle>
          <DialogDescription>
            People you share with can chat with it and make their own copy. They can&apos;t edit it, and they can&apos;t open or download its knowledge.
            {assistant.visibility === 'private' && ' Sharing turns it from private to shared.'}
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-2"
          onSubmit={(e) => { e.preventDefault(); if (email.trim()) void add({ email: email.trim() }); }}
          aria-label="Share with a person"
        >
          <label htmlFor={`${ids}-email`} className="block text-xs font-medium text-ink">Person (email)</label>
          <div className="flex gap-2">
            <input
              id={`${ids}-email`}
              type="email"
              autoComplete="off"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              className={INPUT}
            />
            <button type="submit" disabled={adding || !email.trim()} className={BTN_PRIMARY}>
              {adding && email ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null} Share
            </button>
          </div>
        </form>

        {groups.length > 0 && (
          <form
            className="space-y-2"
            onSubmit={(e) => { e.preventDefault(); if (groupId) void add({ groupId }); }}
            aria-label="Share with a group"
          >
            <label htmlFor={`${ids}-group`} className="block text-xs font-medium text-ink">Group</label>
            <div className="flex gap-2">
              <select id={`${ids}-group`} value={groupId} onChange={(e) => setGroupId(e.target.value)} className={`${INPUT} bg-background`}>
                <option value="">Choose a group…</option>
                {availableGroups.map((g) => <option key={g.id} value={g.id}>{g.name} · {g.workspace} ({g.memberCount})</option>)}
              </select>
              <button type="submit" disabled={adding || !groupId} className={BTN_GHOST}>Add</button>
            </div>
          </form>
        )}

        {error && <p role="alert" className="text-[12px] text-destructive">{error}</p>}

        <div>
          <p className="mb-1.5 text-xs font-medium text-ink">Shared with</p>
          {loadError ? (
            <LoadErrorState message="Couldn't load who this is shared with." onRetry={() => void load(assistant.id)} className="py-4" />
          ) : shares === null ? (
            <div className="flex justify-center py-4 text-ink-3"><Loader2 className="size-4 animate-spin" aria-label="Loading shares" /></div>
          ) : shares.length === 0 ? (
            <p className="text-[12px] text-ink-3">Nobody yet.</p>
          ) : (
            <ul className="max-h-56 space-y-1 overflow-y-auto" aria-label="People and groups this assistant is shared with">
              {shares.map((s) => (
                <li key={s.id} data-share-row={s.id} className="flex items-center gap-2 rounded-md border border-line px-2.5 py-1.5 text-[12.5px]">
                  {s.type === 'group' ? <Users className="size-3.5 text-ink-3" aria-hidden="true" /> : <UserRound className="size-3.5 text-ink-3" aria-hidden="true" />}
                  <span className="min-w-0 flex-1 truncate text-ink">
                    {s.type === 'group' ? s.group?.name : s.user?.name}
                    {s.type === 'user' && s.user?.email && <span className="ml-1.5 text-ink-3">{s.user.email}</span>}
                  </span>
                  <button
                    type="button"
                    onClick={() => void remove(s)}
                    disabled={removing === s.id}
                    className={ICON_BTN}
                    aria-label={`Stop sharing with ${s.type === 'group' ? s.group?.name : s.user?.name ?? s.user?.email}`}
                  >
                    {removing === s.id ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <X className="size-3.5" aria-hidden="true" />}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
