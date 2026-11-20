'use client';

/**
 * CHAT-14 — the "People" section of the share dialog: invite people on this
 * Digby (by email or username) as participants or viewers, see who is in the
 * conversation and who is still invited, change roles, remove people, and the
 * owner's warned "let participants use my connected apps" toggle.
 *
 * A member sees the people list read-only (members never re-share) with a
 * Leave button. A chat that cannot be shared (ghost, agent, supervisor,
 * coding) says why instead of offering the form.
 */
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, UserPlus, X, Users, AlertTriangle, LogOut } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import { sharedChatsApi, sharedChatsErrorMessage, type ChatMember, type ChatPeople, type SharedChatBlock, type SharedChatRole } from '@/lib/api/shared-chats';
import { markChatShared, useChatRoomState } from '@/lib/chat-room';
import { MemberAvatar } from './MemberAvatar';

const BLOCK_KEY: Record<SharedChatBlock, 'blockGhost' | 'blockNamedAgent' | 'blockSupervisor' | 'blockCoding'> = {
  ghost: 'blockGhost',
  named_agent: 'blockNamedAgent',
  supervisor: 'blockSupervisor',
  coding: 'blockCoding',
};

export function ChatPeopleSection({ chatId, viewerId, onLeft }: {
  chatId: string;
  /** The signed-in viewer (marks "You"). */
  viewerId?: string | null;
  /** A member left the conversation from here (the host closes the dialog / the chat). */
  onLeft?: () => void;
}) {
  const t = useT('sharing');
  const tCommon = useT('common');
  const [people, setPeople] = useState<ChatPeople | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [identifier, setIdentifier] = useState('');
  const [role, setRole] = useState<SharedChatRole>('participant');
  const [inviting, setInviting] = useState(false);
  const [busyUser, setBusyUser] = useState<string | null>(null);
  const [confirmWiden, setConfirmWiden] = useState(false);
  const [savingWiden, setSavingWiden] = useState(false);
  // The live room (when this chat's view is open) bumps this on every membership change.
  const membersVersion = useChatRoomState(chatId).membersVersion;

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoadState('loading');
    try {
      const p = await sharedChatsApi.people(chatId);
      setPeople(p);
      setLoadState('ready');
      if (p.members.some((m) => m.status === 'active')) markChatShared(chatId);
    } catch {
      if (!quiet) setLoadState('error');
    }
  }, [chatId]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (membersVersion > 0) void load(true); }, [membersVersion, load]);

  const submitInvite = async () => {
    const id = identifier.trim();
    if (!id || inviting) return;
    setInviting(true);
    try {
      const m = await sharedChatsApi.invite(chatId, id, role);
      toast.success(t('invited', { name: m.name }));
      setIdentifier('');
      await load(true);
    } catch (err) {
      toast.error(sharedChatsErrorMessage(err) ?? t('inviteFailed'));
    } finally {
      setInviting(false);
    }
  };

  const changeRole = async (m: ChatMember, next: SharedChatRole) => {
    if (next === m.role) return;
    setBusyUser(m.userId);
    try {
      await sharedChatsApi.setRole(chatId, m.userId, next);
      toast.success(next === 'participant' ? t('madeParticipant', { name: m.name }) : t('madeViewer', { name: m.name }));
      await load(true);
    } catch {
      toast.error(t('roleFailed'));
    } finally {
      setBusyUser(null);
    }
  };

  const remove = async (m: ChatMember) => {
    setBusyUser(m.userId);
    try {
      await sharedChatsApi.remove(chatId, m.userId);
      toast.success(t('personRemoved', { name: m.name }));
      await load(true);
    } catch {
      toast.error(t('removeFailed', { name: m.name }));
    } finally {
      setBusyUser(null);
    }
  };

  const setWiden = async (value: boolean) => {
    setSavingWiden(true);
    try {
      await sharedChatsApi.setParticipantsUseOwnerTools(chatId, value);
      setPeople((p) => (p ? { ...p, settings: { participantsUseOwnerTools: value } } : p));
      toast.success(value ? t('widenTurnedOn') : t('widenTurnedOff'));
    } catch {
      toast.error(t('widenFailed'));
    } finally {
      setSavingWiden(false);
      setConfirmWiden(false);
    }
  };

  const leave = async () => {
    try {
      await sharedChatsApi.leave(chatId);
      toast.success(t('left'));
      onLeft?.();
    } catch {
      toast.error(t('leaveFailed'));
    }
  };

  const active = people?.members.filter((m) => m.status === 'active') ?? [];
  const pending = people?.members.filter((m) => m.status === 'pending') ?? [];
  const canManage = !!people?.canManage;
  const blocked = people?.block ? t(BLOCK_KEY[people.block]) : null;
  const full = !!people && people.members.length >= people.limits.membersMax;

  return (
    <section aria-labelledby={`people-${chatId}`} data-chat-people className="space-y-3">
      <div className="flex items-center gap-2">
        <Users className="size-4 text-ink-3" aria-hidden="true" />
        <h3 id={`people-${chatId}`} className="text-sm font-medium text-ink">{t('peopleTitle')}</h3>
      </div>

      {loadState === 'loading' && (
        <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground" role="status">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" /> {t('peopleLoading')}
        </div>
      )}

      {loadState === 'error' && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="alert">
          <span className="min-w-0 flex-1">{t('peopleLoadFailed')}</span>
          <Button variant="outline" size="sm" onClick={() => void load()}>{t('retry')}</Button>
        </div>
      )}

      {loadState === 'ready' && people && (
        <>
          {blocked ? (
            <p className="flex items-start gap-2 rounded-lg border border-line bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-share-block={people.block}>
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>{blocked}</span>
            </p>
          ) : canManage ? (
            <>
              <p className="text-xs text-muted-foreground">{t('peopleHint')}</p>
              <form
                className="flex flex-col gap-2 sm:flex-row"
                onSubmit={(e) => { e.preventDefault(); void submitInvite(); }}
              >
                <Input
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder={t('identifierPlaceholder')}
                  aria-label={t('identifierLabel')}
                  autoComplete="off"
                  inputMode="email"
                  className="min-w-0 flex-1"
                  disabled={full}
                />
                <div className="flex gap-2">
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value === 'viewer' ? 'viewer' : 'participant')}
                    aria-label={t('roleLabel')}
                    className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm text-ink sm:flex-none"
                  >
                    <option value="participant">{t('roleParticipant')}</option>
                    <option value="viewer">{t('roleViewer')}</option>
                  </select>
                  <Button type="submit" disabled={!identifier.trim() || inviting || full} className="shrink-0 gap-1.5">
                    {inviting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <UserPlus className="size-4" aria-hidden="true" />}
                    {inviting ? t('inviting') : t('invite')}
                  </Button>
                </div>
              </form>
              {full && <p className="text-xs text-muted-foreground">{t('membersMax', { count: people.limits.membersMax })}</p>}
            </>
          ) : (
            <p className="text-xs text-muted-foreground">{t('ownerOnlyManages')}</p>
          )}

          <div className="space-y-1">
            <h4 className="text-[12px] text-ink-3">{t('inConversation')}</h4>
            <ul className="space-y-1">
              <PersonRow
                person={people.owner}
                label={t('roleOwner')}
                isYou={people.owner.userId === viewerId}
                youLabel={t('you')}
              />
              {active.map((m) => (
                <PersonRow
                  key={m.userId}
                  person={m}
                  label={m.role === 'participant' ? t('roleParticipant') : t('roleViewer')}
                  isYou={m.userId === viewerId}
                  youLabel={t('you')}
                  manage={canManage ? { member: m, busy: busyUser === m.userId, onRole: changeRole, onRemove: remove } : undefined}
                />
              ))}
            </ul>
            {active.length === 0 && pending.length === 0 && (
              <p className="py-1 text-xs text-muted-foreground">{t('noPeopleYet')}</p>
            )}
          </div>

          {canManage && pending.length > 0 && (
            <div className="space-y-1">
              <h4 className="text-[12px] text-ink-3">{t('pendingInvites')}</h4>
              <ul className="space-y-1">
                {pending.map((m) => (
                  <PersonRow
                    key={m.userId}
                    person={m}
                    label={t('pendingBadge')}
                    pending
                    youLabel={t('you')}
                    manage={{ member: m, busy: busyUser === m.userId, onRole: changeRole, onRemove: remove, cancel: true }}
                  />
                ))}
              </ul>
            </div>
          )}

          {canManage && !blocked && (
            <div className="flex items-start justify-between gap-3 rounded-lg border border-line px-3 py-2">
              <div className="min-w-0">
                <p className="text-sm text-ink">{t('widenLabel')}</p>
                <p className="text-xs text-muted-foreground">{people.settings.participantsUseOwnerTools ? t('widenHintOn') : t('widenHintOff')}</p>
              </div>
              <Switch
                checked={people.settings.participantsUseOwnerTools}
                disabled={savingWiden}
                aria-label={t('widenLabel')}
                onCheckedChange={(v: boolean) => { if (v) setConfirmWiden(true); else void setWiden(false); }}
              />
            </div>
          )}

          {!canManage && (
            <Button variant="outline" size="sm" className="gap-1.5 text-destructive hover:text-destructive" onClick={() => void leave()}>
              <LogOut className="size-3.5" aria-hidden="true" /> {t('leave')}
            </Button>
          )}
        </>
      )}

      <AlertDialog open={confirmWiden} onOpenChange={(o) => { if (!o) setConfirmWiden(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-4 text-amber-500" aria-hidden="true" /> {t('widenWarningTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>{t('widenWarningBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon('cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void setWiden(true)}>{t('widenConfirm')}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function PersonRow({ person, label, isYou, youLabel, pending, manage }: {
  person: { userId: string; name: string; avatar: string | null; email?: string };
  label: string;
  isYou?: boolean;
  youLabel: string;
  pending?: boolean;
  manage?: {
    member: ChatMember;
    busy: boolean;
    onRole: (m: ChatMember, role: SharedChatRole) => void;
    onRemove: (m: ChatMember) => void;
    cancel?: boolean;
  };
}) {
  const t = useT('sharing');
  return (
    <li className={cn('flex min-h-10 items-center gap-2.5 rounded-lg px-1.5 py-1', pending && 'opacity-80')} data-person={person.userId}>
      <MemberAvatar userId={person.userId} name={person.name} avatar={person.avatar} size="sm" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-ink">
          {person.name}
          {isYou && <span className="text-muted-foreground"> · {youLabel}</span>}
        </p>
        {person.email && <p className="truncate text-xs text-muted-foreground">{person.email}</p>}
      </div>
      {manage && !manage.cancel ? (
        <select
          value={manage.member.role}
          disabled={manage.busy}
          onChange={(e) => manage.onRole(manage.member, e.target.value === 'viewer' ? 'viewer' : 'participant')}
          aria-label={t('changeRoleFor', { name: person.name })}
          className="h-8 max-w-32 shrink-0 rounded-md border border-input bg-background px-1.5 text-xs text-ink"
        >
          <option value="participant">{t('roleParticipant')}</option>
          <option value="viewer">{t('roleViewer')}</option>
        </select>
      ) : (
        <span className="shrink-0 rounded-full border border-line px-2 py-0.5 text-[11px] text-muted-foreground">{label}</span>
      )}
      {manage && (
        <button
          type="button"
          disabled={manage.busy}
          onClick={() => manage.onRemove(manage.member)}
          title={manage.cancel ? t('cancelInvite', { name: person.name }) : t('removePerson', { name: person.name })}
          aria-label={manage.cancel ? t('cancelInvite', { name: person.name }) : t('removePerson', { name: person.name })}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-hover hover:text-destructive disabled:opacity-50"
        >
          {manage.busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <X className="size-3.5" aria-hidden="true" />}
        </button>
      )}
    </li>
  );
}
