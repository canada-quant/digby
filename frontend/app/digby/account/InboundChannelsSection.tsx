'use client';

/**
 * Account → Integrations → "Message Digby from other apps" (AGT-2 inbound
 * channels): one card per channel — Slack, Discord, WhatsApp, email and
 * iMessage.
 *
 * Each card shows the channel's status (not set up on this instance / not
 * paired / paired), the last inbound message time, an on/off switch, and how
 * to pair: a one-time code minted here that the person sends to the Digby bot
 * on that channel ("pair <code>", `/digby pair:<code>` on Discord, an email
 * whose subject is "pair <code>"). iMessage pairs through the Mac instead —
 * its card holds the contact allowlist (only those contacts' messages leave
 * the Mac) and the group-chat opt-in (off by default).
 *
 * Admins also see the env names a channel still needs and the webhook URL to
 * register with the provider. Not rendered for child accounts (the routes
 * refuse them too).
 */

import { useCallback, useEffect, useState } from 'react';
import { Copy, Inbox, Loader2, Plus, Trash2, Unlink } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { relativeTime } from '@/lib/relative-time';
import { inboundApi, type InboundAllowlistEntry, type InboundChannelId, type InboundChannelStatus, type InboundPairingCode } from '@/lib/api/inbound';

/** What each channel is, in one line. */
export const INBOUND_BLURB: Record<InboundChannelId, string> = {
  slack: 'Mention @Digby in a channel or send it a direct message — it answers in the thread.',
  discord: 'Use /digby in a server or in a DM with the bot, or right-click a message → Apps → Ask Digby.',
  whatsapp: 'Message Digby’s WhatsApp number — each chat becomes a Digby chat.',
  email: 'Email Digby — each thread becomes a Digby chat and replies come back by email.',
  imessage: 'Your paired Mac forwards new iMessages from the contacts you list here. Nobody else’s messages leave your Mac.',
  signal: 'Message Digby from Signal through your self-hosted signal-cli-rest-api bridge — DMs and mentioned groups.',
  matrix: 'Talk to Digby from Synapse, Conduit, or Dendrite rooms via Matrix Client-Server v3 (/sync or Appservice webhook).',
  homeassistant: 'Trigger Digby from Home Assistant Assist or automations and receive answers back in Home Assistant.',
};

export const INBOUND_SAFETY_NOTE =
  'Messages from other apps are treated as outside content: Digby answers them, but it won’t act on them alone — sending to other people, payments or deletions still need you in Digby. Replies in public channels are checked before they post.';

function StatusBadge({ s }: { s: InboundChannelStatus }) {
  if (!s.configured) {
    return <Badge variant="outline" className="text-[10px] h-5 px-1.5 text-muted-foreground">Not set up on this instance</Badge>;
  }
  const paired = s.channel === 'imessage' ? !!s.agentPaired && (s.allowlist?.length ?? 0) > 0 : !!s.linked;
  if (!paired) {
    return <Badge variant="outline" className="text-[10px] h-5 px-1.5 text-muted-foreground">{s.channel === 'imessage' ? (s.agentPaired ? 'No contacts yet' : 'Pair your Mac first') : 'Not paired'}</Badge>;
  }
  if (!s.enabled) return <Badge variant="outline" className="text-[10px] h-5 px-1.5 border-warn/40 text-warn-ink">Off</Badge>;
  return <Badge className="text-[10px] h-5 px-1.5 bg-success-muted text-success-strong border-ok/40">On</Badge>;
}

function ChannelCard({ s, onChange }: { s: InboundChannelStatus; onChange: (next: InboundChannelStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<InboundPairingCode | null>(null);
  const [handle, setHandle] = useState('');
  const [label, setLabel] = useState('');

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    try {
      const r = await inboundApi.update(s.channel, { enabled });
      onChange({ ...s, enabled: r.enabled });
    } catch {
      toast.error('Could not change that — try again.');
    } finally { setBusy(false); }
  };

  const mint = async () => {
    setBusy(true);
    try {
      setCode(await inboundApi.pairingCode(s.channel));
    } catch {
      toast.error('Could not create a pairing code — try again.');
    } finally { setBusy(false); }
  };

  const unlink = async () => {
    setBusy(true);
    try {
      await inboundApi.unlink(s.channel);
      onChange({ ...s, linked: null });
      setCode(null);
      toast.success(`${s.label} unpaired.`);
    } catch {
      toast.error('Could not unpair — try again.');
    } finally { setBusy(false); }
  };

  const saveAllowlist = async (allowlist: InboundAllowlistEntry[], allowGroups = !!s.allowGroups): Promise<InboundAllowlistEntry[] | null> => {
    setBusy(true);
    try {
      const r = await inboundApi.update('imessage', { allowlist, allowGroups });
      const saved = r.allowlist ?? [];
      onChange({ ...s, allowlist: saved, allowGroups: !!r.allowGroups });
      return saved;
    } catch {
      toast.error('Could not save the contact list — try again.');
      return null;
    } finally { setBusy(false); }
  };

  const addContact = async () => {
    const h = handle.trim();
    if (!h) return;
    const before = s.allowlist?.length ?? 0;
    const saved = await saveAllowlist([...(s.allowlist ?? []), { handle: h, ...(label.trim() ? { label: label.trim() } : {}) }]);
    if (!saved) return;
    if (saved.length === before) {
      toast.error('That doesn’t look like a phone number or email address (or it is already on the list).');
      return;
    }
    setHandle('');
    setLabel('');
  };

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast.success('Copied.'); } catch { /* clipboard is a convenience */ }
  };

  const last = s.lastInboundAt ? relativeTime(s.lastInboundAt) : null;

  return (
    <div className="rounded-lg border border-line p-4 space-y-3" data-testid={`inbound-card-${s.channel}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold">{s.label}</span>
            <StatusBadge s={s} />
          </div>
          <p className="text-xs text-ink-3 leading-relaxed mt-1">{INBOUND_BLURB[s.channel]}</p>
        </div>
        {s.configured && (
          <div className="flex items-center gap-2 shrink-0">
            {busy && <Loader2 className="size-3.5 animate-spin text-ink-3" aria-hidden />}
            <Switch
              aria-label={`Take messages from ${s.label}`}
              data-testid={`inbound-toggle-${s.channel}`}
              checked={s.enabled}
              disabled={busy}
              onCheckedChange={(v) => void toggle(v)}
            />
          </div>
        )}
      </div>

      {s.missing && s.missing.length > 0 && (
        <p className="text-[11px] text-warn-ink leading-relaxed" data-testid={`inbound-missing-${s.channel}`}>
          Needs {s.missing.join(', ')} on this instance (see Help → Inbound channels).
        </p>
      )}
      {s.webhookUrl && s.configured && (
        <div className="flex items-center gap-2 text-[11px] text-ink-3">
          <span className="shrink-0">Webhook URL:</span>
          <code className="truncate rounded bg-muted px-1.5 py-0.5">{s.webhookUrl}</code>
          <Button variant="ghost" size="sm" className="h-6 px-1.5" aria-label="Copy webhook URL" onClick={() => void copy(s.webhookUrl!)}>
            <Copy className="size-3" />
          </Button>
        </div>
      )}

      {s.configured && s.channel !== 'imessage' && (
        s.linked ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-ink-2">
              Paired{s.linked.displayName ? <> as <span className="font-medium">{s.linked.displayName}</span></> : null}
              {last ? <span className="text-ink-3"> · last message {last}</span> : null}
            </p>
            <Button variant="outline" size="sm" className="h-7 text-xs text-destructive hover:text-destructive border-destructive/40" disabled={busy} onClick={() => void unlink()} data-testid={`inbound-unlink-${s.channel}`}>
              <Unlink className="size-3.5 mr-1" /> Unpair
            </Button>
          </div>
        ) : code ? (
          <div className="rounded-lg bg-muted/50 px-3 py-2 space-y-1" data-testid={`inbound-code-${s.channel}`}>
            <p className="text-xs text-ink-2">Send this to Digby on {s.label} within 10 minutes:</p>
            <div className="flex items-center gap-2">
              <code className="text-sm font-semibold tracking-wide">{code.send}</code>
              <Button variant="ghost" size="sm" className="h-6 px-1.5" aria-label="Copy pairing message" onClick={() => void copy(code.send)}>
                <Copy className="size-3" />
              </Button>
            </div>
            <p className="text-[11px] text-ink-3">The code works once. Each conversation there becomes its own chat here.</p>
          </div>
        ) : (
          <Button size="sm" className="h-7 text-xs gap-1.5" disabled={busy} onClick={() => void mint()} data-testid={`inbound-pair-${s.channel}`}>
            <Plus className="size-3.5" /> Get a pairing code
          </Button>
        )
      )}

      {s.channel === 'imessage' && s.configured && (
        s.agentPaired ? (
          <div className="space-y-2">
            {(s.allowlist ?? []).length === 0 && (
              <p className="text-[11px] text-ink-3">No contacts yet — iMessage inbound stays off until you add one.</p>
            )}
            {(s.allowlist ?? []).map((e) => (
              <div key={e.handle} className="flex items-center justify-between gap-2 text-xs" data-testid="inbound-allowlist-entry">
                <span className="truncate">{e.label ? <><span className="font-medium">{e.label}</span> <span className="text-ink-3">{e.handle}</span></> : e.handle}</span>
                <Button variant="ghost" size="sm" className="h-6 px-1.5" aria-label={`Remove ${e.label || e.handle}`} disabled={busy}
                  onClick={() => void saveAllowlist((s.allowlist ?? []).filter((x) => x.handle !== e.handle))}>
                  <Trash2 className="size-3" />
                </Button>
              </div>
            ))}
            <div className="flex flex-col sm:flex-row gap-2">
              <Input value={handle} onChange={(ev) => setHandle(ev.target.value)} placeholder="Phone or email" aria-label="Contact phone or email" className="h-8 text-xs" />
              <Input value={label} onChange={(ev) => setLabel(ev.target.value)} placeholder="Name (optional)" aria-label="Contact name" className="h-8 text-xs" />
              <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy || !handle.trim()} onClick={() => void addContact()} data-testid="inbound-allowlist-add">
                <Plus className="size-3.5 mr-1" /> Add
              </Button>
            </div>
            <label className="flex items-center justify-between gap-3 text-xs text-ink-2">
              <span>Also forward group chats with these contacts (Digby never replies in a group)</span>
              <Switch aria-label="Forward group chats" checked={!!s.allowGroups} disabled={busy} onCheckedChange={(v) => void saveAllowlist(s.allowlist ?? [], v)} data-testid="inbound-allow-groups" />
            </label>
            {last && <p className="text-[11px] text-ink-3">Last message {last}</p>}
          </div>
        ) : (
          <p className="text-[11px] text-ink-3">Pair your Mac in the iMessage card above, then list the contacts whose messages Digby may take.</p>
        )
      )}
    </div>
  );
}

export function InboundChannelsSection() {
  const [channels, setChannels] = useState<InboundChannelStatus[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setChannels(await inboundApi.list());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const replace = (next: InboundChannelStatus) => setChannels((cs) => (cs ?? []).map((c) => (c.channel === next.channel ? next : c)));

  return (
    <section className="space-y-3" data-testid="inbound-channels">
      <div className="flex items-start gap-2">
        <Inbox className="size-5 text-ink mt-0.5 flex-shrink-0" />
        <div>
          <h3 className="text-sm font-semibold">Message Digby from other apps</h3>
          <p className="text-xs text-ink-3 leading-relaxed">{INBOUND_SAFETY_NOTE}</p>
        </div>
      </div>
      {failed && (
        <p className="text-xs text-warn-ink" data-testid="inbound-load-failed">
          Could not load these settings. <button type="button" className="underline" onClick={() => void load()}>Try again</button>
        </p>
      )}
      {!channels && !failed && <Loader2 className="size-4 animate-spin text-ink-3" aria-label="Loading" />}
      {channels && (
        <div className="grid gap-3">
          {channels.map((s) => <ChannelCard key={s.channel} s={s} onChange={replace} />)}
        </div>
      )}
    </section>
  );
}

export default InboundChannelsSection;
