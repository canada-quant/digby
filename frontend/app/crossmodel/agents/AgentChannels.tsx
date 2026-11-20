'use client';

/**
 * An agent's Slack / Teams channels (SUP-3). The owner adds the agent to a
 * channel (only a provider set up on this Digby can be chosen), chooses when
 * it joins in (when mentioned, or watching the channel), whether it may offer
 * to take work, who can ask it — and the CHANNEL-SAFE switches. By default a
 * channel run uses web search, its responsibilities and the memory facts
 * marked shareable; each switch that widens that carries a clear warning.
 * Remove confirms first.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Hash, Loader2, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import {
  namedAgentErrorMessage,
  namedAgentsApi,
  type ChannelAccess,
  type ChannelBinding,
  type ChannelBindingsView,
  type ChannelMode,
  type ChannelProvider,
  type NamedAgent,
} from '@/lib/api/named-agents';
import {
  CHANNEL_ACCESS_COPY,
  CHANNEL_LIMITS,
  bindingPlace,
  bindingWidened,
  channelDraftToInput,
  emptyChannelDraft,
  validateChannelDraft,
  type ChannelDraft,
  type ChannelDraftErrors,
} from '@/lib/named-agents';
import { BTN_DANGER, BTN_GHOST, BTN_PRIMARY, EmptyState, ICON_BTN, INPUT } from './AgentBits';

const ACCESS_KEYS: Array<keyof ChannelAccess> = ['connectors', 'ownerMemory', 'coding'];

function modeLine(b: ChannelBinding): string {
  if (b.mode === 'watch') return b.offerWork ? 'Watches the channel and offers to take work' : 'Watches the channel';
  return 'Answers when mentioned';
}

function requestersLine(b: ChannelBinding): string {
  if (!b.allowedRequesters.length) return 'Anyone in the channel can ask it; only you can accept its offers.';
  return `${b.allowedRequesters.length} ${b.allowedRequesters.length === 1 ? 'person' : 'people'} and you can ask it.`;
}

/** The three channel-safe switches, each with its warning when on. */
function AccessSwitches({ access, onChange, disabled, idPrefix }: { access: ChannelAccess; onChange: (k: keyof ChannelAccess, v: boolean) => void; disabled?: boolean; idPrefix: string }) {
  return (
    <ul className="space-y-2" data-access-switches>
      {ACCESS_KEYS.map((k) => (
        <li key={k} className="flex items-start gap-3">
          <Switch
            id={`${idPrefix}-${k}`}
            checked={access[k]}
            disabled={disabled}
            onCheckedChange={(v) => onChange(k, v)}
            aria-label={CHANNEL_ACCESS_COPY[k].label}
            data-access-switch={k}
            className="mt-0.5"
          />
          <div className="min-w-0 flex-1">
            <label htmlFor={`${idPrefix}-${k}`} className="text-[12.5px] font-medium text-ink">{CHANNEL_ACCESS_COPY[k].label}</label>
            <p className="text-[11.5px] text-ink-3">{CHANNEL_ACCESS_COPY[k].detail}</p>
            {access[k] && (
              <p className="mt-1 flex items-start gap-1.5 text-[11.5px] text-destructive" data-access-warning={k} role="note">
                <AlertTriangle className="mt-px size-3.5 flex-shrink-0" aria-hidden="true" />
                <span>{CHANNEL_ACCESS_COPY[k].warning}</span>
              </p>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function ChannelRow({ agentName, binding, busy, onPatch, onRemove }: {
  agentName: string;
  binding: ChannelBinding;
  busy: boolean;
  onPatch: (patch: { mode?: ChannelMode; offerWork?: boolean; access?: Partial<ChannelAccess> }) => void;
  onRemove: () => void;
}) {
  const ids = useId();
  const widened = bindingWidened(binding);
  return (
    <li data-channel-row={binding.id} className={cn('rounded-lg border p-3', widened ? 'border-destructive/40' : 'border-line')}>
      <div className="flex items-start gap-3">
        <Hash className="mt-0.5 size-4 flex-shrink-0 text-ink-3" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-ink">
            {bindingPlace(binding)}
            {widened
              ? <span className="rounded-full border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive" data-widened>Wider than channel-safe</span>
              : <span className="rounded-full border border-success-border bg-success-soft px-1.5 py-0.5 text-[10px] font-medium text-success-strong">Channel-safe</span>}
          </p>
          <p className="mt-0.5 text-[12px] text-ink-2" data-channel-mode={binding.mode}>{modeLine(binding)}</p>
          <p className="text-[11.5px] text-ink-3">{requestersLine(binding)}</p>
          <p className="text-[11px] text-ink-3">{binding.provider === 'slack' ? `Workspace ${binding.workspaceId} · channel ${binding.channelId}` : `Tenant ${binding.workspaceId}`}</p>
        </div>
        <button type="button" onClick={onRemove} disabled={busy} className={cn(ICON_BTN, 'hover:text-destructive')} aria-label={`Remove ${agentName} from ${bindingPlace(binding)}`}>
          {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="size-3.5" aria-hidden="true" />}
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-4 border-t border-line pt-3">
        <label htmlFor={`${ids}-mode`} className="text-[12px] text-ink">Joins in</label>
        <select
          id={`${ids}-mode`}
          value={binding.mode}
          disabled={busy}
          onChange={(e) => onPatch({ mode: e.target.value as ChannelMode })}
          className={cn(INPUT, 'w-auto bg-background text-[12px]')}
        >
          <option value="mentions">When mentioned</option>
          <option value="watch">Watching the channel</option>
        </select>
        {binding.mode === 'watch' && (
          <span className="flex items-center gap-2">
            <Switch checked={binding.offerWork} disabled={busy} onCheckedChange={(v) => onPatch({ offerWork: v })} aria-label="Offers to take work" />
            <span className="text-[12px] text-ink">Offers to take work</span>
          </span>
        )}
      </div>
      <div className="mt-3 border-t border-line pt-3">
        <p className="mb-2 text-[12px] font-medium text-ink">What it may use here, besides web search</p>
        <AccessSwitches idPrefix={ids} access={binding.access} disabled={busy} onChange={(k, v) => onPatch({ access: { [k]: v } })} />
      </div>
    </li>
  );
}

export function AgentChannels({ agent }: { agent: NamedAgent }) {
  const ids = useId();
  const [view, setView] = useState<ChannelBindingsView | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<ChannelDraft>(emptyChannelDraft());
  const [errors, setErrors] = useState<ChannelDraftErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ChannelBinding | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      setView(await namedAgentsApi.channels(agent.id));
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [agent.id]);
  useEffect(() => { void load(); }, [load]);

  const configured = (view?.providers ?? []).filter((p) => p.configured);
  const bindings = view?.bindings ?? [];
  const full = bindings.length >= (view?.limits.bindingsPerAgent ?? CHANNEL_LIMITS.bindingsPerAgent);

  const startAdding = () => {
    setDraft(emptyChannelDraft(configured[0]?.id ?? 'slack'));
    setErrors({});
    setFormError(null);
    setAdding(true);
  };
  const set = <K extends keyof ChannelDraft>(k: K, v: ChannelDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const v = validateChannelDraft(draft);
    setErrors(v);
    if (Object.keys(v).length) return;
    setSaving(true);
    setFormError(null);
    try {
      setView(await namedAgentsApi.addChannel(agent.id, channelDraftToInput(draft)));
      setAdding(false);
      toast.success(`${agent.name} is now in ${bindingPlace({ provider: draft.provider, channelId: draft.channelId.trim(), channelName: draft.channelName.trim().replace(/^#/, '') || null })}. Invite the Digby bot to the channel if it isn't there yet.`);
    } catch (err) {
      setFormError(namedAgentErrorMessage(err, 'Could not add the channel.'));
    } finally {
      setSaving(false);
    }
  };

  const patch = async (b: ChannelBinding, p: { mode?: ChannelMode; offerWork?: boolean; access?: Partial<ChannelAccess> }) => {
    setBusyId(b.id);
    try {
      setView(await namedAgentsApi.updateChannel(agent.id, b.id, p));
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, 'Could not change that.'));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async () => {
    const b = removing;
    if (!b) return;
    setBusyId(b.id);
    try {
      setView(await namedAgentsApi.removeChannel(agent.id, b.id));
      toast.message(`${agent.name} left ${bindingPlace(b)}.`);
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, 'Could not remove it.'));
    } finally {
      setBusyId(null);
      setRemoving(null);
    }
  };

  return (
    <section aria-label="Channels" data-agent-channels>
      <div className="mb-3 flex items-start gap-2 rounded-lg border border-line bg-bg-2 px-3 py-2.5 text-[12px] text-ink-2" data-channel-safe-warning role="note">
        <ShieldCheck className="mt-px size-4 flex-shrink-0 text-success-strong" aria-hidden="true" />
        <span>
          In Slack and Teams channels {agent.name} is <strong className="font-semibold text-ink">channel-safe</strong>: it uses web search, its responsibilities and the memory facts you mark
          {' '}<em>Shareable in channels</em>. Your connected accounts, your memory and coding tools stay off unless you switch them on for a channel.
          Everyone in the channel can read its replies; messages there never count as your instructions, and every reply passes your approval rules first.
        </span>
      </div>

      {error && !view ? (
        <LoadErrorState message="Couldn't load this agent's channels." onRetry={() => void load()} retrying={loading} />
      ) : loading && !view ? (
        <ul aria-busy="true" aria-label="Loading channels" className="space-y-2">
          {Array.from({ length: 2 }, (_, i) => <li key={i} aria-hidden="true" className="h-20 animate-pulse rounded-lg bg-hover" />)}
        </ul>
      ) : (
        <>
          {configured.length === 0 && (
            <p className="mb-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn-ink" role="status" data-no-providers>
              Slack and Microsoft Teams aren&apos;t set up on this Digby yet, so agents can&apos;t join channels. Ask your administrator.
              {(view?.providers ?? []).some((p) => p.missing?.length) && (
                <> Missing: {(view?.providers ?? []).flatMap((p) => p.missing ?? []).join(', ')}.</>
              )}
            </p>
          )}

          {bindings.length === 0 && !adding ? (
            <EmptyState
              icon={Hash}
              title="Not in any channel"
              body={`Add ${agent.name} to a Slack or Teams channel and people there can mention it, or let it watch the channel and offer to take work.`}
              action={configured.length > 0 ? <button type="button" onClick={startAdding} className={BTN_PRIMARY}><Plus className="size-3.5" aria-hidden="true" /> Add a channel</button> : undefined}
            />
          ) : (
            <ul className="space-y-2" aria-label={`${agent.name}'s channels`}>
              {bindings.map((b) => (
                <ChannelRow key={b.id} agentName={agent.name} binding={b} busy={busyId === b.id} onPatch={(p) => void patch(b, p)} onRemove={() => setRemoving(b)} />
              ))}
            </ul>
          )}

          {adding ? (
            <form onSubmit={add} noValidate className="mt-3 space-y-3 rounded-lg border border-line p-3" data-channel-form>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor={`${ids}-provider`} className="mb-1 block text-xs font-medium text-ink">App</label>
                  <select id={`${ids}-provider`} value={draft.provider} onChange={(e) => set('provider', e.target.value as ChannelProvider)} className={cn(INPUT, 'bg-background')}>
                    {(view?.providers ?? []).map((p) => (
                      <option key={p.id} value={p.id} disabled={!p.configured}>{p.label}{p.configured ? '' : ' (not set up)'}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium text-ink">Name <span className="font-normal text-ink-3">(for you)</span></label>
                  <input id={`${ids}-name`} value={draft.channelName} maxLength={CHANNEL_LIMITS.channelNameMax} onChange={(e) => set('channelName', e.target.value)} placeholder="#eng-help" aria-invalid={!!errors.channelName} className={INPUT} />
                  {errors.channelName && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{errors.channelName}</p>}
                </div>
                <div>
                  <label htmlFor={`${ids}-ws`} className="mb-1 block text-xs font-medium text-ink">{draft.provider === 'slack' ? 'Workspace id' : 'Tenant id'}</label>
                  <input id={`${ids}-ws`} value={draft.workspaceId} onChange={(e) => set('workspaceId', e.target.value)} placeholder={draft.provider === 'slack' ? 'T024BE7LF' : '72f988bf-…'} aria-invalid={!!errors.workspaceId} className={INPUT} />
                  {errors.workspaceId && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{errors.workspaceId}</p>}
                </div>
                <div>
                  <label htmlFor={`${ids}-ch`} className="mb-1 block text-xs font-medium text-ink">Channel id</label>
                  <input id={`${ids}-ch`} value={draft.channelId} onChange={(e) => set('channelId', e.target.value)} placeholder={draft.provider === 'slack' ? 'C024BE91L' : '19:…@thread.tacv2 or the channel link'} aria-invalid={!!errors.channelId} className={INPUT} />
                  {errors.channelId && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{errors.channelId}</p>}
                </div>
              </div>

              <fieldset>
                <legend className="mb-1 text-xs font-medium text-ink">Joins in</legend>
                <div className="flex flex-wrap gap-3 text-[12.5px] text-ink">
                  <label className="flex items-center gap-1.5"><input type="radio" name={`${ids}-mode`} checked={draft.mode === 'mentions'} onChange={() => setDraft((d) => ({ ...d, mode: 'mentions', offerWork: false }))} /> When mentioned</label>
                  <label className="flex items-center gap-1.5"><input type="radio" name={`${ids}-mode`} checked={draft.mode === 'watch'} onChange={() => set('mode', 'watch')} /> Watching the channel</label>
                </div>
                <p className="mt-1 text-[11px] text-ink-3">
                  {draft.mode === 'watch'
                    ? 'It reads new messages and speaks up only when they are relevant to its responsibilities — at most a few times an hour. Only one agent can watch a channel.'
                    : 'It answers when someone names it, and follows the threads it answered in for a while.'}
                </p>
                {draft.mode === 'watch' && (
                  <label className="mt-2 flex items-center gap-2 text-[12.5px] text-ink">
                    <input type="checkbox" checked={draft.offerWork} onChange={(e) => set('offerWork', e.target.checked)} data-offer-work /> Offer to take work (&ldquo;I can take this&rdquo; with Take it / Not now)
                  </label>
                )}
                {errors.offerWork && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{errors.offerWork}</p>}
              </fieldset>

              <div>
                <label htmlFor={`${ids}-req`} className="mb-1 block text-xs font-medium text-ink">Who can ask it <span className="font-normal text-ink-3">(optional)</span></label>
                <textarea id={`${ids}-req`} rows={2} value={draft.requesters} onChange={(e) => set('requesters', e.target.value)} placeholder={draft.provider === 'slack' ? 'Slack member ids, e.g. U024BE7LH' : 'Entra object ids'} aria-invalid={!!errors.requesters} className={cn(INPUT, 'resize-y')} />
                <p className="mt-1 text-[11px] text-ink-3">Empty: anyone in the channel can ask it, and only you can accept its offers. Listed: only those people and you.</p>
                {errors.requesters && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{errors.requesters}</p>}
              </div>

              <div>
                <p className="mb-2 text-xs font-medium text-ink">What it may use here, besides web search <span className="font-normal text-ink-3">(off by default)</span></p>
                <AccessSwitches idPrefix={`${ids}-new`} access={draft.access} onChange={(k, v) => setDraft((d) => ({ ...d, access: { ...d.access, [k]: v } }))} />
              </div>

              {formError && <p role="alert" className="text-[11.5px] text-destructive">{formError}</p>}
              <div className="flex items-center gap-2">
                <button type="submit" disabled={saving} className={BTN_PRIMARY}>{saving && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} Add channel</button>
                <button type="button" onClick={() => { setAdding(false); setFormError(null); setErrors({}); }} disabled={saving} className={BTN_GHOST}>Cancel</button>
              </div>
            </form>
          ) : bindings.length > 0 && configured.length > 0 && (
            <div className="mt-3 flex items-center gap-3">
              <button type="button" onClick={startAdding} disabled={full} className={BTN_GHOST}><Plus className="size-3.5" aria-hidden="true" /> Add a channel</button>
              {full && <span className="text-[11.5px] text-ink-3">Up to {CHANNEL_LIMITS.bindingsPerAgent} channels.</span>}
            </div>
          )}

          <div className="mt-3 space-y-1 text-[11px] text-ink-3">
            <p>Invite the Digby bot to the channel (Slack: <code>/invite @Digby</code>; Teams: add the Digby app to the team). Channel runs happen without you: anything that needs your approval waits in your inbox.</p>
            {bindings.some((b) => b.provider === 'slack') && view && !view.owner.slackPaired && (
              <p data-owner-hint="slack">Pair your Slack account in Account → Integrations so your own clicks on an offer count as yours.</p>
            )}
            {bindings.some((b) => b.provider === 'teams' && !b.ownerExternalId) && (
              <p data-owner-hint="teams">Digby doesn&apos;t know your Teams identity for this channel: connect Microsoft 365 and add the channel again, or list your Entra object id under &ldquo;Who can ask it&rdquo;.</p>
            )}
          </div>
        </>
      )}

      <AlertDialog open={removing !== null} onOpenChange={(o) => { if (!o && !busyId) setRemoving(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {agent.name} from {removing ? bindingPlace(removing) : 'this channel'}?</AlertDialogTitle>
            <AlertDialogDescription>It stops answering there. Its conversations from that channel stay in your history.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={!!busyId}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={!!busyId}
              onClick={(e) => { e.preventDefault(); void remove(); }}
              className={cn(BTN_DANGER, 'bg-destructive text-white hover:bg-destructive/90')}
              data-confirm-action="remove-channel"
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
