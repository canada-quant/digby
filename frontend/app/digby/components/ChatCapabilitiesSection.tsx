'use client';

/**
 * Chat capabilities (F1, owner 2026-11-22: "everything is a chat" — keep the
 * machinery, drop the nouns). The side panel's Settings tab sections, in the
 * owner's order, right under the chat's standing instructions:
 *
 *   Template                     save as template · share it
 *   Let others reach this chat   Slack / Teams channels · meetings · the name others see
 *   Watch my inbox & calendar    the proactive scans, per source
 *   Share with my team           publish to a team (everyone, or only people added)
 *   Background                   pause / resume this chat's background work
 *
 * Everything comes from ONE endpoint (GET/POST /chats/:id/capabilities); each
 * section shows only what this instance offers for this chat (an admin sees
 * "not set up — how" instead). Nothing here says "agent" or "assistant" — the
 * copy lives in the `chatCapabilities` catalog (en-CA + fr-CA).
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { Bookmark, CalendarClock, Inbox, Loader2, Pause, Play, Plus, Share2, Users, X } from 'lucide-react';
import { toast } from 'sonner';
import LocalMeetingCaptureControl from './LocalMeetingCaptureControl';
import AgentPackSection from './AgentPackSection';
import { cn } from '@/lib/utils';
import { useT, type ClientTranslator } from '@/lib/i18n/client';
import { Switch } from '@/components/ui/switch';
import {
  INBOX_SOURCES,
  capabilityErrorMessage,
  chatCapabilitiesApi,
  type CapabilityChange,
  type ChatCapabilities,
  type ReachProvider,
} from '@/lib/api/chat-capabilities';
import { backgroundAction, channelIdFromInput, reachRows, startersFromText, visibleCapabilitySections } from '@/lib/chat-capabilities';
import { openWorkspaceSection } from './WorkspacePanel';

type T = ClientTranslator<'chatCapabilities'>;
type Apply = (change: CapabilityChange, success?: string) => Promise<boolean>;

const INPUT = 'w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50';
const BUTTON = 'inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent transition-colors';

function Group({ id, title, hint, children }: { id: string; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="px-3 py-3 border-b border-border last:border-b-0" data-capability-section={id}>
      <h3 className="text-[12px] font-medium text-ink-3 mb-2">{title}</h3>
      <div className="space-y-1.5">{children}</div>
      {hint && <p className="mt-2 text-[11px] leading-snug text-muted-foreground/80">{hint}</p>}
    </section>
  );
}

function ActionRow({ icon, label, onClick, disabled, testId }: { icon: React.ReactNode; label: string; onClick?: () => void; disabled?: boolean; testId?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
    >
      <span className="text-muted-foreground shrink-0 [&_svg]:size-4">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

function Line({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return <p className="px-2 text-xs text-muted-foreground" data-testid={testId}>{children}</p>;
}

// ── Template ─────────────────────────────────────────────────────────────────

function TemplateSection({ caps, apply, busy, t }: { caps: ChatCapabilities; apply: Apply; busy: boolean; t: T }) {
  const ids = useId();
  const [form, setForm] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [starters, setStarters] = useState('');
  const [sharing, setSharing] = useState(false);
  const [email, setEmail] = useState('');
  const { startedFrom, saved } = caps.template;
  const visibility = saved ? (saved.visibility === 'org' ? t('visibilityOrg') : saved.visibility === 'shared' ? t('visibilityShared') : t('visibilityPrivate')) : '';
  const save = async () => {
    const ok = await apply({
      kind: 'template.save',
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(starters.trim() ? { starters: startersFromText(starters) } : {}),
    }, t('templateSaved'));
    if (ok) { setForm(false); setName(''); setDescription(''); setStarters(''); }
  };
  const share = async () => {
    if (await apply({ kind: 'template.share', email: email.trim() }, t('templateShared'))) { setEmail(''); setSharing(false); }
  };
  return (
    <Group id="template" title={t('templateTitle')} hint={t('templateHint')}>
      {startedFrom && <Line testId="capability-started-from">{t('startedFrom', { name: startedFrom.name })}</Line>}
      {saved && (
        <div className="px-2 space-y-1" data-testid="capability-saved-template">
          <p className="text-xs text-foreground">{t('savedAs', { name: saved.name })}</p>
          <p className="text-[11px] text-muted-foreground">{visibility}</p>
          {!sharing && <ActionRow icon={<Share2 />} label={t('shareTemplate')} onClick={() => setSharing(true)} disabled={busy} testId="capability-share-template" />}
          {sharing && (
            <div className="space-y-1.5">
              <label htmlFor={`${ids}-email`} className="block text-[11px] text-muted-foreground">{t('shareEmail')}</label>
              <input id={`${ids}-email`} type="email" value={email} onChange={(e) => setEmail(e.target.value)} className={INPUT} disabled={busy} />
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" className={BUTTON} disabled={busy || !email.trim()} onClick={() => void share()}>{t('shareSend')}</button>
                <button type="button" className={BUTTON} disabled={busy} onClick={() => setSharing(false)}>{t('cancel')}</button>
              </div>
              {saved.visibility !== 'org' && (
                <ActionRow icon={<Users />} label={t('shareGallery')} disabled={busy} onClick={() => void apply({ kind: 'template.share', gallery: true }, t('templateInGallery'))} />
              )}
            </div>
          )}
        </div>
      )}
      {!form && (
        <ActionRow icon={<Bookmark />} label={saved ? t('saveAsNewTemplate') : t('saveAsTemplate')} onClick={() => setForm(true)} disabled={busy} testId="capability-save-template" />
      )}
      {form && (
        <div className="px-2 space-y-1.5" data-testid="capability-template-form">
          <label htmlFor={`${ids}-name`} className="block text-[11px] text-muted-foreground">{t('templateName')}</label>
          <input id={`${ids}-name`} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={t('templateNamePlaceholder')} className={INPUT} disabled={busy} />
          <label htmlFor={`${ids}-desc`} className="block text-[11px] text-muted-foreground">{t('templateDescription')}</label>
          <input id={`${ids}-desc`} value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} className={INPUT} disabled={busy} />
          <label htmlFor={`${ids}-starters`} className="block text-[11px] text-muted-foreground">{t('templateStarters')}</label>
          <textarea id={`${ids}-starters`} rows={3} value={starters} onChange={(e) => setStarters(e.target.value)} className={cn(INPUT, 'resize-y')} disabled={busy} />
          <div className="flex items-center gap-1.5">
            <button type="button" className={BUTTON} disabled={busy} onClick={() => void save()} data-testid="capability-template-save">
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}{t('save')}
            </button>
            <button type="button" className={BUTTON} disabled={busy} onClick={() => setForm(false)}>{t('cancel')}</button>
          </div>
        </div>
      )}
    </Group>
  );
}

// ── Let others reach this chat ──────────────────────────────────────────────

function ChannelRow({ provider, caps, apply, busy, t }: { provider: 'slack' | 'teams'; caps: ChatCapabilities; apply: Apply; busy: boolean; t: T }) {
  const ids = useId();
  const entry = caps.reach[provider];
  const channels = entry.details.channels ?? [];
  const [adding, setAdding] = useState(false);
  const [workspaceId, setWorkspaceId] = useState('');
  const [channelId, setChannelId] = useState('');
  const [channelName, setChannelName] = useState('');
  const [mode, setMode] = useState<'mentions' | 'watch'>('mentions');
  const connect = async () => {
    const ok = await apply({
      kind: 'reach.connect',
      provider,
      workspaceId: workspaceId.trim(),
      channelId: channelIdFromInput(provider, channelId),
      channelName: channelName.trim().replace(/^#/, '') || null,
      mode,
    }, t('channelAdded'));
    if (ok) { setAdding(false); setWorkspaceId(''); setChannelId(''); setChannelName(''); setMode('mentions'); }
  };
  return (
    <div className="space-y-1" data-reach-row={provider}>
      <p className="px-2 text-xs font-medium text-foreground">{provider === 'slack' ? t('slackChannels') : t('teamsChannels')}</p>
      {channels.length === 0 && <Line>{t('noChannels')}</Line>}
      {channels.map((c) => (
        <div key={c.id} className="flex items-center justify-between gap-2 px-2 text-xs">
          <span className="min-w-0 truncate text-muted-foreground">
            <span className="text-foreground">{`#${c.name}`}</span>{' · '}{c.mode === 'watch' ? t('channelWatch') : t('channelMentions')}
          </span>
          <button type="button" className={BUTTON} disabled={busy} aria-label={t('remove')} onClick={() => void apply({ kind: 'reach.disconnect', provider, bindingId: c.id }, t('channelRemoved'))}>
            <X className="size-3.5" />
          </button>
        </div>
      ))}
      {entry.available && !adding && <ActionRow icon={<Plus />} label={t('addChannel')} disabled={busy} onClick={() => setAdding(true)} testId={`capability-add-${provider}`} />}
      {adding && (
        <div className="px-2 space-y-1.5">
          <label htmlFor={`${ids}-ws`} className="block text-[11px] text-muted-foreground">{provider === 'slack' ? t('workspaceIdSlack') : t('workspaceIdTeams')}</label>
          <input id={`${ids}-ws`} value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} className={INPUT} disabled={busy} />
          <label htmlFor={`${ids}-ch`} className="block text-[11px] text-muted-foreground">{provider === 'slack' ? t('channelIdSlack') : t('channelIdTeams')}</label>
          <input id={`${ids}-ch`} value={channelId} onChange={(e) => setChannelId(e.target.value)} className={INPUT} disabled={busy} />
          <label htmlFor={`${ids}-nm`} className="block text-[11px] text-muted-foreground">{t('channelName')}</label>
          <input id={`${ids}-nm`} value={channelName} maxLength={80} onChange={(e) => setChannelName(e.target.value)} className={INPUT} disabled={busy} />
          <div role="radiogroup" aria-label={t('modeLabel')} className="space-y-0.5">
            {(['mentions', 'watch'] as const).map((m) => (
              <label key={m} className="flex items-center gap-1.5 text-xs text-foreground">
                <input type="radio" name={`${ids}-mode`} checked={mode === m} onChange={() => setMode(m)} disabled={busy} />
                {m === 'mentions' ? t('modeMentions') : t('modeWatch')}
              </label>
            ))}
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" className={BUTTON} disabled={busy || !workspaceId.trim() || !channelId.trim()} onClick={() => void connect()}>{t('connect')}</button>
            <button type="button" className={BUTTON} disabled={busy} onClick={() => setAdding(false)}>{t('cancel')}</button>
          </div>
        </div>
      )}
    </div>
  );
}

function IdentityName({ caps, apply, busy, t }: { caps: ChatCapabilities; apply: Apply; busy: boolean; t: T }) {
  const ids = useId();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(caps.identity?.name ?? '');
  if (!caps.identity) return null;
  return (
    <div className="px-2 space-y-1" data-testid="capability-identity-name">
      <label htmlFor={`${ids}-name`} className="block text-[11px] text-muted-foreground">{t('nameOthersSee')}</label>
      {!editing ? (
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs text-foreground">{caps.identity.name}</span>
          <button type="button" className={BUTTON} disabled={busy} onClick={() => { setValue(caps.identity?.name ?? ''); setEditing(true); }}>{t('rename')}</button>
        </div>
      ) : (
        <div className="flex items-center gap-1.5">
          <input id={`${ids}-name`} value={value} maxLength={80} onChange={(e) => setValue(e.target.value)} className={INPUT} disabled={busy} />
          <button type="button" className={BUTTON} disabled={busy || !value.trim()} onClick={() => void apply({ kind: 'identity.rename', name: value.trim() }, t('renamed')).then((ok) => { if (ok) setEditing(false); })}>{t('save')}</button>
        </div>
      )}
    </div>
  );
}

const ACCOUNT_LABEL_KEY: Record<'email' | 'whatsapp' | 'imessage', 'email' | 'whatsapp' | 'imessage'> = { email: 'email', whatsapp: 'whatsapp', imessage: 'imessage' };
const PROVIDER_LABEL_KEY: Record<'slack' | 'teams' | 'meetings', 'slack' | 'teams' | 'meetings'> = { slack: 'slack', teams: 'teams', meetings: 'meetings' };

function ReachSection({ caps, apply, busy, t }: { caps: ChatCapabilities; apply: Apply; busy: boolean; t: T }) {
  const rows = reachRows(caps);
  const meetings = caps.reach.meetings;
  return (
    <Group id="reach" title={t('reachTitle')} hint={t('reachHint')}>
      <IdentityName caps={caps} apply={apply} busy={busy} t={t} />
      {rows.perChat.map((p) => {
        if (p === 'slack' || p === 'teams') return <ChannelRow key={p} provider={p} caps={caps} apply={apply} busy={busy} t={t} />;
        return (
          <div key={p} className="space-y-1" data-reach-row="meetings">
            <div className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="text-xs font-medium text-foreground inline-flex items-center gap-1.5"><CalendarClock className="size-3.5 text-muted-foreground" />{t('meetings')}</span>
              <Switch
                aria-label={t('meetingsSwitch')}
                checked={meetings.enabled}
                disabled={busy || (!meetings.enabled && !meetings.available)}
                onCheckedChange={(v) => void apply({ kind: v ? 'reach.connect' : 'reach.disconnect', provider: 'meetings' }, v ? t('meetingsOn') : t('meetingsOff'))}
                data-testid="capability-meetings-switch"
              />
            </div>
            <Line>{t('meetingsHint')}</Line>
          </div>
        );
      })}
      {rows.adminHints.map((p: ReachProvider) => {
        const entry = caps.reach[p];
        return (
          <p key={p} className="px-2 text-xs text-muted-foreground" data-reach-hint={p}>
            {t(PROVIDER_LABEL_KEY[p as 'slack' | 'teams' | 'meetings'])}{' · '}
            <Link href={entry.details.setupHref ?? '/admin?tab=setup'} title={entry.details.howToSetUp} className="underline underline-offset-2 hover:text-foreground">{t('notSetUpHow')}</Link>
          </p>
        );
      })}
      {rows.account.length > 0 && (
        <div className="px-2 pt-1 space-y-0.5" data-testid="capability-account-channels">
          <p className="text-[11px] text-muted-foreground">{t('accountChannels')}</p>
          <p className="text-[11px] text-muted-foreground">
            {rows.account.map((p) => {
              const label = t(ACCOUNT_LABEL_KEY[p as 'email' | 'whatsapp' | 'imessage']);
              return caps.reach[p].enabled ? t('channelStateOn', { channel: label }) : t('channelStateOff', { channel: label });
            }).join(' · ')}
            {' · '}
            <Link href={caps.reach[rows.account[0]].details.manageHref ?? '/account?tab=integrations'} className="underline underline-offset-2 hover:text-foreground">{t('manageInIntegrations')}</Link>
          </p>
        </div>
      )}
    </Group>
  );
}

// ── Watch my inbox & calendar ───────────────────────────────────────────────

const SOURCE_KEY = { mail: 'sourceMail', calendar: 'sourceCalendar', documents: 'sourceDocuments' } as const;

function InboxSection({ caps, apply, busy, t }: { caps: ChatCapabilities; apply: Apply; busy: boolean; t: T }) {
  const w = caps.inboxWatch;
  return (
    <Group id="inbox" title={t('inboxTitle')} hint={t('inboxHint')}>
      <div className="flex items-center justify-between gap-2 px-2 py-1">
        <span className="text-xs text-foreground inline-flex items-center gap-1.5"><Inbox className="size-3.5 text-muted-foreground" />{w.enabled ? t('on') : t('off')}</span>
        <Switch
          aria-label={t('inboxSwitch')}
          checked={w.enabled}
          disabled={busy || (!w.enabled && !w.connected)}
          onCheckedChange={(v) => void apply({ kind: v ? 'inbox_watch.enable' : 'inbox_watch.disable' }, v ? t('inboxOn') : t('inboxOff'))}
          data-testid="capability-inbox-switch"
        />
      </div>
      {INBOX_SOURCES.map((s) => {
        const src = w.sources[s];
        if (!src.providers.length && !src.on) {
          return s === 'documents' ? null : <Line key={s}>{t('sourceNotConnected', { source: t(SOURCE_KEY[s]) })}</Line>;
        }
        return <Line key={s}>{`${t(SOURCE_KEY[s])} · ${src.on ? t('on') : t('off')}`}</Line>;
      })}
      {!w.connected && (
        <p className="px-2 text-xs text-muted-foreground">
          {t('notConnected')}{' '}
          <Link href="/account?tab=integrations" className="underline underline-offset-2 hover:text-foreground">{t('openIntegrations')}</Link>
        </p>
      )}
      {w.enabled && w.openItems > 0 && <Line testId="capability-open-items">{t('openItems', { count: w.openItems })}</Line>}
    </Group>
  );
}

// ── Share with my team ──────────────────────────────────────────────────────

function TeamSection({ caps, apply, busy, t }: { caps: ChatCapabilities; apply: Apply; busy: boolean; t: T }) {
  const ids = useId();
  const team = caps.team;
  const [orgId, setOrgId] = useState(team.targets[0]?.id ?? '');
  const [everyone, setEveryone] = useState(true);
  useEffect(() => { if (!team.targets.some((x) => x.id === orgId)) setOrgId(team.targets[0]?.id ?? ''); }, [team.targets, orgId]);
  if (team.published) {
    const org = team.organization?.name ?? '';
    return (
      <Group id="team" title={t('teamTitle')} hint={t('teamHint')}>
        <Line testId="capability-team-shared">{t('teamSharedWith', { org })}</Line>
        <Line>{team.everyone ? t('teamSharedEveryone') : t('teamSharedListed')}</Line>
        <ActionRow icon={<X />} label={t('teamStop')} disabled={busy} onClick={() => void apply({ kind: 'team.unpublish' }, t('teamUnshared'))} />
      </Group>
    );
  }
  return (
    <Group id="team" title={t('teamTitle')} hint={t('teamHint')}>
      {team.targets.length > 1 && (
        <div className="px-2 space-y-1">
          <label htmlFor={`${ids}-org`} className="block text-[11px] text-muted-foreground">{t('teamChoose')}</label>
          <select id={`${ids}-org`} value={orgId} onChange={(e) => setOrgId(e.target.value)} className={INPUT} disabled={busy}>
            {team.targets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </div>
      )}
      <label className="flex items-center gap-1.5 px-2 text-xs text-foreground">
        <input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} disabled={busy} />
        {t('teamEveryone')}
      </label>
      <ActionRow
        icon={<Users />}
        label={team.targets.length === 1 ? `${t('teamShare')} · ${team.targets[0].name}` : t('teamShare')}
        disabled={busy || !orgId}
        onClick={() => {
          const org = team.targets.find((x) => x.id === orgId)?.name ?? '';
          void apply({ kind: 'team.publish', organizationId: orgId, everyone }, t('teamShared', { org }));
        }}
        testId="capability-team-share"
      />
    </Group>
  );
}

// ── Background ──────────────────────────────────────────────────────────────

function BackgroundSection({ caps, apply, busy, t }: { caps: ChatCapabilities; apply: Apply; busy: boolean; t: T }) {
  const b = caps.background;
  const action = backgroundAction(caps);
  const statusLine = b.status === 'stopped'
    ? t('backgroundStopped')
    : b.status === 'paused'
      ? (caps.identity ? t('backgroundPausedReach') : t('backgroundPaused'))
      : t('backgroundActive');
  const enabled = b.schedules.filter((s) => s.enabled).length;
  return (
    <Group id="background" title={t('backgroundTitle')}>
      <Line testId="capability-background-status">{statusLine}</Line>
      <div className="flex items-center justify-between gap-2 px-2">
        <span className="text-xs text-muted-foreground">{enabled ? t('schedulesCount', { count: enabled }) : t('noSchedules')}</span>
        <button type="button" className={BUTTON} onClick={() => openWorkspaceSection('schedules')}>{t('openSchedules')}</button>
      </div>
      {action && (
        <ActionRow
          icon={action === 'pause' ? <Pause /> : <Play />}
          label={action === 'pause' ? t('pause') : t('resume')}
          disabled={busy}
          onClick={() => void apply({ kind: action === 'pause' ? 'background.pause' : 'background.resume' }, action === 'pause' ? t('paused') : t('resumed'))}
          testId={`capability-background-${action}`}
        />
      )}
    </Group>
  );
}

// ── The sections ─────────────────────────────────────────────────────────────

export default function ChatCapabilitiesSection({ chatId }: { chatId: string }) {
  const t = useT('chatCapabilities');
  const [caps, setCaps] = useState<ChatCapabilities | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'hidden'>('loading');
  const [busy, setBusy] = useState(false);
  const chatRef = useRef(chatId);

  const load = useCallback(() => {
    let alive = true;
    chatRef.current = chatId;
    setStatus('loading');
    setCaps(null);
    chatCapabilitiesApi.get(chatId)
      .then((c) => { if (alive) { setCaps(c); setStatus('ready'); } })
      .catch((err: any) => {
        if (!alive) return;
        // Not the owner, a child account, an older server: nothing to show.
        const code = err?.response?.status;
        setStatus(code === 403 || code === 404 ? 'hidden' : 'error');
      });
    return () => { alive = false; };
  }, [chatId]);
  useEffect(() => load(), [load]);

  const apply: Apply = useCallback(async (change, success) => {
    const forChat = chatId;
    setBusy(true);
    try {
      const next = await chatCapabilitiesApi.change(forChat, change);
      if (chatRef.current === forChat) setCaps(next);
      if (success) toast.success(success);
      return true;
    } catch (err) {
      toast.error(capabilityErrorMessage(err) ?? t('failed'));
      return false;
    } finally {
      setBusy(false);
    }
  }, [chatId, t]);

  if (status === 'hidden') return null;
  if (status === 'loading') {
    return <p className="px-5 py-3 text-xs text-muted-foreground" data-testid="capabilities-loading">{t('loading')}</p>;
  }
  if (status === 'error' || !caps) {
    return (
      <div className="px-5 py-3 text-xs text-muted-foreground" data-testid="capabilities-error">
        {t('loadFailed')}{' '}
        <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => load()}>{t('retry')}</button>
      </div>
    );
  }
  const sections = visibleCapabilitySections(caps);
  if (!sections.length) return null;
  const props = { caps, apply, busy, t };
  return (
    <div data-slot="chat-capabilities">
      {sections.map((id) => {
        switch (id) {
          case 'template': return <TemplateSection key={id} {...props} />;
          case 'reach': return <ReachSection key={id} {...props} />;
          case 'inbox': return <InboxSection key={id} {...props} />;
          case 'team': return <TeamSection key={id} {...props} />;
          case 'background': return <BackgroundSection key={id} {...props} />;
          default: return null;
        }
      })}
      {caps.identity && <AgentPackSection chatId={chatId} />}
      <LocalMeetingCaptureControl chatId={chatId} />
      {caps.debug && (
        <p className="px-5 py-2 font-mono text-[10.5px] text-muted-foreground/70" data-testid="capabilities-debug">
          {t('debugIds', { identity: caps.debug.identityId ?? t('none'), template: caps.debug.templateId ?? t('none') })}
        </p>
      )}
    </div>
  );
}
