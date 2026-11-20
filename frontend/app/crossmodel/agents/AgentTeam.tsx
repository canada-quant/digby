'use client';

/**
 * An agent's TEAM tab (SUP-6): publish it to a team (or unpublish it), who
 * may use it and with which role, the team-wide default, and whose account
 * each connected app uses. Owner-only powers (publishing, granting managers,
 * lending the owner's own account) are hidden from managers — and refused by
 * the server anyway. Lending the owner's account always shows a warning first.
 *
 * Every string comes from the `teamAgents` catalog (en-CA / fr-CA).
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Building2, Loader2, Plug, Trash2, UserPlus, Users } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Switch } from '@/components/ui/switch';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import type { Translator } from '@/lib/i18n/translate';
import {
  namedAgentErrorMessage, namedAgentsApi,
  type IdentityAppView, type IdentityMode, type IdentityUnavailableReason, type NamedAgent, type TeamMember, type TeamView,
} from '@/lib/api/named-agents';
import { BTN_DANGER, BTN_GHOST, BTN_PRIMARY, INPUT } from './AgentBits';

type T = Translator<'teamAgents'>;

const CARD = 'rounded-xl border border-line bg-bg-2/40 p-4';
const SELECT = 'rounded-md border border-line bg-background px-2 py-1.5 text-xs text-ink outline-none focus:border-brand-ring disabled:opacity-50';
const MODE_KEY = { user: 'modeUser', owner: 'modeOwner', bot: 'modeBot' } as const;
const REASON_KEY: Record<IdentityUnavailableReason, 'reasonPersonalApp' | 'reasonInstanceBot' | 'reasonOwnServers' | 'reasonNoBot' | 'reasonBotNotConfigured' | 'reasonNotInTools'> = {
  personal_app: 'reasonPersonalApp', instance_bot: 'reasonInstanceBot', own_servers: 'reasonOwnServers', no_bot: 'reasonNoBot', bot_not_configured: 'reasonBotNotConfigured', not_in_tools: 'reasonNotInTools',
};

type Pending =
  | null
  | { kind: 'unpublish' }
  | { kind: 'manager'; identifier?: string; userId?: string }
  | { kind: 'owner_account'; app: IdentityAppView };

function modeOptionLabel(t: T, opt: IdentityAppView['modes'][number], ownerLocked: boolean): string {
  const base = t(MODE_KEY[opt.mode]);
  if (!opt.available && opt.reason) return t('modeUnavailable', { mode: base, reason: t(REASON_KEY[opt.reason]) });
  if (opt.mode === 'owner' && ownerLocked) return t('modeUnavailable', { mode: base, reason: t('reasonOwnerOnly') });
  return base;
}

function IdentityRow({ app, view, t, busy, onPick }: { app: IdentityAppView; view: TeamView; t: T; busy: boolean; onPick: (a: IdentityAppView, mode: IdentityMode) => void }) {
  const id = useId();
  const ownerLocked = !view.canUseOwnerAccounts;
  return (
    <li className="flex flex-col gap-1.5 py-2.5 sm:flex-row sm:items-center sm:gap-3" data-identity-app={app.app} data-identity-mode={app.mode}>
      <label htmlFor={id} className="min-w-0 flex-1 text-[12.5px] font-medium text-ink">{app.label}</label>
      <select
        id={id}
        className={`${SELECT} sm:w-72`}
        value={app.mode}
        disabled={busy}
        onChange={(e) => onPick(app, e.target.value as IdentityMode)}
      >
        {app.modes.map((opt) => (
          <option key={opt.mode} value={opt.mode} disabled={opt.mode !== app.mode && (!opt.available || (opt.mode === 'owner' && ownerLocked))}>
            {modeOptionLabel(t, opt, ownerLocked)}
          </option>
        ))}
      </select>
      {app.mode === 'owner' && <p className="text-[11px] text-warn-ink sm:hidden">{t('ownerModeOn')}</p>}
    </li>
  );
}

function MemberRow({ m, view, t, busy, onRole, onRemove }: { m: TeamMember; view: TeamView; t: T; busy: boolean; onRole: (m: TeamMember, role: 'manager' | 'collaborator') => void; onRemove: (m: TeamMember) => void }) {
  const id = useId();
  const locked = m.role === 'manager' && !view.canGrantManager;
  return (
    <li className="flex flex-wrap items-center gap-2 py-2.5" data-team-member={m.userId} data-team-role={m.role}>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium text-ink">{m.name}</span>
        <span className="block truncate text-[11.5px] text-ink-3">{m.email}</span>
      </span>
      <label htmlFor={id} className="sr-only">{t('roleFor', { name: m.name })}</label>
      <select id={id} className={SELECT} value={m.role} disabled={busy || locked} onChange={(e) => onRole(m, e.target.value as 'manager' | 'collaborator')}>
        <option value="collaborator">{t('roleCollaborator')}</option>
        <option value="manager" disabled={!view.canGrantManager && m.role !== 'manager'}>{t('roleManager')}</option>
      </select>
      <button type="button" className={BTN_GHOST} disabled={busy || locked} onClick={() => onRemove(m)} aria-label={t('removeMember', { name: m.name })} title={locked ? t('ownerOnlyManagers') : undefined}>
        <Trash2 className="size-3.5" aria-hidden="true" />
      </button>
    </li>
  );
}

export function AgentTeam({ agent, onPublishedChange }: { agent: Pick<NamedAgent, 'id' | 'name'>; onPublishedChange?: (published: boolean) => void }) {
  const t = useT('teamAgents');
  const ids = useId();
  const [view, setView] = useState<TeamView | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [org, setOrg] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [role, setRole] = useState<'manager' | 'collaborator'>('collaborator');
  const [pending, setPending] = useState<Pending>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const v = await namedAgentsApi.team(agent.id);
      setView(v);
      setOrg((o) => o || v.publishTargets[0]?.id || '');
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [agent.id]);
  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<TeamView | null>, ok?: string) => {
    setBusy(true);
    try {
      const v = await fn();
      if (v) setView(v);
      if (ok) toast.success(ok);
      return true;
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, t('saveFailed')));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (loading && !view) {
    return <div className="flex justify-center py-12 text-ink-3" aria-busy="true"><Loader2 className="size-5 animate-spin" aria-label={t('loadingTeam')} /></div>;
  }
  if (error || !view) return <LoadErrorState message={t('loadFailed')} onRetry={() => void load()} retrying={loading} />;

  const isOwner = view.viewerRole === 'owner';
  const appsInTools = view.identities.filter((a) => a.inTools);

  const publish = () => act(async () => {
    const v = await namedAgentsApi.publish(agent.id, org);
    onPublishedChange?.(true);
    return v;
  }, t('publishedToast', { org: view.publishTargets.find((o) => o.id === org)?.name ?? '' }));

  const unpublish = () => act(async () => {
    await namedAgentsApi.unpublish(agent.id);
    onPublishedChange?.(false);
    return namedAgentsApi.team(agent.id);
  }, t('unpublishedToast'));

  const addMember = (ack = false) => act(async () => {
    const v = await namedAgentsApi.addMember(agent.id, { identifier: identifier.trim(), role, ...(ack ? { acknowledgeManager: true } : {}) });
    setIdentifier('');
    return v;
  }, t('memberAdded'));

  const changeRole = (m: TeamMember, next: 'manager' | 'collaborator') => {
    if (next === m.role) return;
    if (next === 'manager') { setPending({ kind: 'manager', userId: m.userId }); return; }
    void act(() => namedAgentsApi.updateMember(agent.id, m.userId, { role: next }), t('roleChanged'));
  };

  const pickMode = (a: IdentityAppView, mode: IdentityMode) => {
    if (mode === a.mode) return;
    if (mode === 'owner') { setPending({ kind: 'owner_account', app: a }); return; }
    void act(() => namedAgentsApi.updateTeam(agent.id, { identities: { [a.app]: mode } }), t('identitySaved'));
  };

  const confirmPending = async () => {
    const p = pending;
    if (!p) return;
    let ok = true;
    if (p.kind === 'unpublish') ok = await unpublish();
    else if (p.kind === 'manager' && p.userId) ok = await act(() => namedAgentsApi.updateMember(agent.id, p.userId!, { role: 'manager', acknowledgeManager: true }), t('roleChanged'));
    else if (p.kind === 'manager') ok = await addMember(true);
    else if (p.kind === 'owner_account') ok = await act(() => namedAgentsApi.updateTeam(agent.id, { identities: { [p.app.app]: 'owner' }, acknowledgeOwnerAccounts: true }), t('identitySaved'));
    if (ok) setPending(null);
  };

  const dialog = pending?.kind === 'unpublish'
    ? { title: t('unpublishTitle', { name: agent.name }), body: [t('unpublishBody')], action: t('unpublish'), danger: true }
    : pending?.kind === 'manager'
      ? { title: t('managerTitle'), body: [t('managerBody1'), t('managerBody2')], action: t('managerConfirm'), danger: false }
      : pending?.kind === 'owner_account'
        ? { title: t('ownerAccountTitle', { app: pending.app.label }), body: [t('ownerAccountBody1', { app: pending.app.label }), t('ownerAccountBody2'), t('ownerAccountBody3')], action: t('ownerAccountConfirm'), danger: true }
        : null;

  return (
    <section aria-label={t('tab')} className="space-y-4" data-agent-team data-team-published={view.published ? 'yes' : 'no'}>
      {/* Publishing */}
      <div className={CARD}>
        <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-semibold text-ink"><Building2 className="size-3.5" aria-hidden="true" /> {t('publishHeading')}</h3>
        <p className="mb-3 text-[12px] text-ink-3">{t('publishIntro', { name: agent.name })}</p>
        {view.published && view.organization ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="flex-1 text-[12.5px] text-ink" data-team-org={view.organization.id}>{t('publishedTo', { org: view.organization.name })}</p>
            {isOwner && (
              <button type="button" className={BTN_DANGER} disabled={busy} onClick={() => setPending({ kind: 'unpublish' })}>{t('unpublish')}</button>
            )}
          </div>
        ) : isOwner ? (
          view.publishTargets.length === 0 ? (
            <p className="text-[12.5px] text-ink-2" data-team-no-targets>{t('noTeams')}</p>
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <label htmlFor={`${ids}-org`} className="sr-only">{t('chooseTeam')}</label>
              <select id={`${ids}-org`} className={`${SELECT} sm:w-64`} value={org} onChange={(e) => setOrg(e.target.value)} disabled={busy}>
                {view.publishTargets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
              <button type="button" className={BTN_PRIMARY} disabled={busy || !org || view.publishBlocked !== null} onClick={() => void publish()}>
                {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('publish')}
              </button>
            </div>
          )
        ) : (
          <p className="text-[12.5px] text-ink-2">{t('notPublished')}</p>
        )}
        {isOwner && view.publishBlocked === 'ghost_home' && !view.published && (
          <p className="mt-2 flex items-start gap-1.5 text-[12px] text-warn-ink" role="note"><AlertTriangle className="mt-px size-3.5 flex-shrink-0" aria-hidden="true" /> {t('ghostBlocked')}</p>
        )}
        <ul className="mt-3 space-y-1 text-[11.5px] text-ink-3">
          <li>{t('howMembersWork')}</li>
          <li>{t('howMemoryWorks')}</li>
        </ul>
      </div>

      {view.published && (
        <>
          {/* Who can use it */}
          <div className={CARD}>
            <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-semibold text-ink"><Users className="size-3.5" aria-hidden="true" /> {t('peopleHeading')}</h3>
            <dl className="mb-3 grid gap-1 text-[11.5px] text-ink-3 sm:grid-cols-2">
              <div><dt className="inline font-medium text-ink-2">{t('roleManager')}</dt>{' — '}<dd className="inline">{t('roleManagerHelp')}</dd></div>
              <div><dt className="inline font-medium text-ink-2">{t('roleCollaborator')}</dt>{' — '}<dd className="inline">{t('roleCollaboratorHelp')}</dd></div>
            </dl>
            <label className="mb-3 flex items-start gap-2 text-[12.5px] text-ink">
              <Switch
                checked={view.defaultRole === 'collaborator'}
                disabled={busy}
                onCheckedChange={(v) => void act(() => namedAgentsApi.updateTeam(agent.id, { defaultRole: v ? 'collaborator' : 'none' }), t('defaultSaved'))}
                aria-label={t('defaultLabel', { org: view.organization?.name ?? '' })}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium">{t('defaultLabel', { org: view.organization?.name ?? '' })}</span>
                <span className="block text-[11.5px] text-ink-3">{t('defaultHelp')}</span>
              </span>
            </label>
            {view.members.length === 0 ? (
              <p className="py-2 text-[12px] italic text-ink-3" data-team-members-empty>{t('noMembers')}</p>
            ) : (
              <ul className="divide-y divide-line" aria-label={t('peopleHeading')}>
                {view.members.map((m) => (
                  <MemberRow key={m.userId} m={m} view={view} t={t} busy={busy} onRole={changeRole}
                    onRemove={(x) => void act(() => namedAgentsApi.removeMember(agent.id, x.userId), t('memberRemoved'))} />
                ))}
              </ul>
            )}
            <form
              className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center"
              onSubmit={(e) => {
                e.preventDefault();
                if (!identifier.trim()) return;
                if (role === 'manager') setPending({ kind: 'manager', identifier });
                else void addMember();
              }}
            >
              <label htmlFor={`${ids}-who`} className="sr-only">{t('addPlaceholder')}</label>
              <input id={`${ids}-who`} className={`${INPUT} sm:flex-1`} value={identifier} onChange={(e) => setIdentifier(e.target.value)} placeholder={t('addPlaceholder')} maxLength={254} disabled={busy} />
              <label htmlFor={`${ids}-role`} className="sr-only">{t('roleLabel')}</label>
              <select id={`${ids}-role`} className={SELECT} value={role} onChange={(e) => setRole(e.target.value as 'manager' | 'collaborator')} disabled={busy}>
                <option value="collaborator">{t('roleCollaborator')}</option>
                {view.canGrantManager && <option value="manager">{t('roleManager')}</option>}
              </select>
              <button type="submit" className={BTN_PRIMARY} disabled={busy || !identifier.trim()}>
                <UserPlus className="size-3.5" aria-hidden="true" /> {t('add')}
              </button>
            </form>
            <p className="mt-1.5 text-[11px] text-ink-3">{t('addHelp', { org: view.organization?.name ?? '' })}</p>
          </div>

          {/* Connected apps */}
          <div className={CARD}>
            <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-semibold text-ink"><Plug className="size-3.5" aria-hidden="true" /> {t('appsHeading')}</h3>
            <p className="mb-2 text-[12px] text-ink-3">{t('appsIntro')}</p>
            {appsInTools.length === 0 ? (
              <p className="py-2 text-[12px] italic text-ink-3" data-team-apps-empty>{t('noApps')}</p>
            ) : (
              <ul className="divide-y divide-line">
                {appsInTools.map((a) => <IdentityRow key={a.app} app={a} view={view} t={t} busy={busy} onPick={pickMode} />)}
              </ul>
            )}
            <ul className="mt-2 space-y-1 text-[11px] text-ink-3">
              <li>{t('modeUserHelp')}</li>
              <li>{t('modeOwnerHelp')}</li>
              <li>{t('modeBotHelp')}</li>
              {isOwner && <li>{t('ownRunsNote')}</li>}
            </ul>
          </div>
        </>
      )}

      <AlertDialog open={pending !== null} onOpenChange={(o) => { if (!o && !busy) setPending(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{dialog?.title}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">{dialog?.body.map((line) => <p key={line}>{line}</p>)}</div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => { e.preventDefault(); void confirmPending(); }}
              className={dialog?.danger ? 'bg-destructive text-white hover:bg-destructive/90' : undefined}
              data-team-confirm={pending?.kind}
            >
              {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {dialog?.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
