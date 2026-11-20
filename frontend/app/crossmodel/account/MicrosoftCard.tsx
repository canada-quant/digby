'use client';

/**
 * Account → Integrations → Microsoft 365 (AGT-3): connect / disconnect, the
 * connected account, the granted delegated scopes and per-feature toggles
 * (Outlook mail · Outlook calendar · Teams · OneDrive and SharePoint).
 *
 * MicrosoftPanel is presentational (props in, callbacks out — rendered to
 * static markup in its test); MicrosoftCard owns the fetch, the toggle
 * round-trip and the ?microsoft=… redirect toasts.
 *
 * Toggle semantics: switching a feature OFF is local (Digby stops using it at
 * once). Switching it ON when its permissions were never granted re-runs the
 * Microsoft consent for exactly the features that should be on.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Mail, Calendar, MessageCircle, HardDrive, FolderOpen, Plus, Unlink, Loader2, AlertCircle, CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { notConfiguredToast } from '@/lib/instance-setup';
import WorkSyncPanel from './WorkSyncPanel';
import {
  microsoftApi, microsoftConnectUrl, microsoftErrorCopy,
  type MicrosoftFeatureId, type MicrosoftFeatureState, type MicrosoftStatus,
} from '@/lib/api/microsoft';

// ── Microsoft icon (inline SVG — the four-square mark, no external image dep) ──
export function MicrosoftIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path d="M2 2h9.5v9.5H2z" fill="#F25022" />
      <path d="M12.5 2H22v9.5h-9.5z" fill="#7FBA00" />
      <path d="M2 12.5h9.5V22H2z" fill="#00A4EF" />
      <path d="M12.5 12.5H22V22h-9.5z" fill="#FFB900" />
    </svg>
  );
}

const FEATURE_ICON: Record<MicrosoftFeatureId, React.ElementType> = {
  mail: Mail,
  calendar: Calendar,
  teams: MessageCircle,
  files: HardDrive,
};

/** One plain line under a feature's name — what the switch means right now. */
export function featureStateLine(f: MicrosoftFeatureState): string {
  if (!f.adminEnabled) return 'Turned off by your administrator';
  if (f.userDisabled) return 'Off — Digby will not use it';
  if (!f.granted) return 'Not granted — turning it on asks Microsoft for permission';
  return 'On';
}

export interface MicrosoftPanelProps {
  status: MicrosoftStatus;
  /** Feature id whose switch is mid-request. */
  pendingFeature?: MicrosoftFeatureId | null;
  disconnecting?: boolean;
  connecting?: boolean;
  /** Rendered instead of the Connect button when the instance cannot connect (NotSetUpNotice). */
  notice?: ReactNode;
  onConnect?: () => void;
  onDisconnect?: () => void;
  onToggle?: (feature: MicrosoftFeatureId, enabled: boolean) => void;
}

export function MicrosoftPanel(p: MicrosoftPanelProps) {
  const s = p.status;
  const connected = s.connected;
  return (
    <div className="space-y-3" data-microsoft-365>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <MicrosoftIcon className="size-5" />
          <span className="text-sm font-semibold">Microsoft 365</span>
          {connected && (
            <Badge className="text-[10px] h-5 px-1.5 bg-success-muted text-success-strong border-ok/40">
              <CheckCircle2 className="size-2.5 mr-0.5" /> Connected
            </Badge>
          )}
        </div>
        {p.notice ? (
          <Badge variant="outline" className="text-[10px] h-5 px-1.5 text-muted-foreground">Not set up on this instance</Badge>
        ) : connected ? (
          <Button variant="outline" size="sm" className="h-7 text-xs text-destructive hover:text-destructive border-destructive/40" disabled={p.disconnecting} onClick={p.onDisconnect} data-testid="microsoft-disconnect">
            {p.disconnecting ? <Loader2 className="size-3.5 animate-spin" /> : <Unlink className="size-3.5 mr-1" />} Disconnect
          </Button>
        ) : (
          <Button size="sm" className="h-7 text-xs gap-1.5" disabled={p.connecting} onClick={p.onConnect} data-testid="microsoft-connect">
            {p.connecting ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} Connect Microsoft 365
          </Button>
        )}
      </div>

      {p.notice}

      {connected ? (
        <div className="rounded-xl border p-4 space-y-3 bg-success-faint border-success-border">
          <div className="min-w-0">
            {s.displayName && <p className="text-xs font-medium truncate">{s.displayName}</p>}
            {s.email && <p className="text-[11px] text-muted-foreground truncate" data-testid="microsoft-account">{s.email}</p>}
          </div>

          {s.readHealth?.status === 'fail' && (
            <div className="rounded-lg border border-warn/40 bg-warn/6 dark:bg-warn/8 px-3 py-2 flex items-start gap-2" data-testid="microsoft-read-health">
              <AlertCircle className="size-3.5 text-warn-ink flex-shrink-0 mt-0.5" />
              <p className="text-[11px] text-warn-ink">Microsoft Graph is failing right now for this instance — reads may come back empty. No need to reconnect.</p>
            </div>
          )}

          <div className="space-y-2" data-testid="microsoft-features">
            {s.features.map((f) => {
              const Icon = FEATURE_ICON[f.id];
              const checked = f.adminEnabled && !f.userDisabled && f.granted;
              return (
                <div key={f.id} className="flex items-center justify-between gap-3" data-microsoft-feature={f.id} data-state={checked ? 'on' : 'off'}>
                  <div className="flex items-start gap-2 min-w-0">
                    <Icon className="size-3.5 text-muted-foreground mt-0.5 flex-shrink-0" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium">{f.label}</p>
                      <p className="text-[10.5px] text-muted-foreground">{featureStateLine(f)}</p>
                    </div>
                  </div>
                  {p.pendingFeature === f.id ? (
                    <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
                  ) : (
                    <Switch
                      checked={checked}
                      disabled={!f.adminEnabled}
                      onCheckedChange={(v) => p.onToggle?.(f.id, v)}
                      aria-label={`Let Digby use ${f.label}`}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {(s.scopes?.length ?? 0) > 0 && (
            <div className="space-y-1" data-testid="microsoft-scopes">
              <p className="text-[10.5px] text-muted-foreground">Permissions granted</p>
              <div className="flex flex-wrap gap-1">
                {s.scopes!.map((scope) => (
                  <code key={scope} className="rounded border border-line bg-background px-1.5 py-0.5 text-[10px] font-mono text-ink dark:text-ink-2">{scope}</code>
                ))}
              </div>
            </div>
          )}

          <div className="rounded-lg bg-hover dark:bg-hover/20 border border-line px-3 py-2">
            <p className="text-[11px] text-ink dark:text-ink-2">
              💡 <strong>Try:</strong> &ldquo;What&rsquo;s in my Outlook inbox?&rdquo; &ldquo;Find the roadmap deck on SharePoint&rdquo; &ldquo;Catch me up on my Teams chats&rdquo;
            </p>
            <p className="text-[10.5px] text-muted-foreground mt-1">Sending mail and posting to Teams only happen when you ask in chat — never from a scheduled run.</p>
          </div>
        </div>
      ) : (
        <div className="rounded-xl border p-4">
          <p className="text-[11px] text-muted-foreground mb-2">
            Connect a work, school or personal Microsoft account so Digby can read your Outlook mail and calendar, Teams chats and channels, and files in OneDrive and SharePoint — and send or post when you ask. You choose which features Digby may use.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
            {([
              { icon: Mail, label: 'Outlook mail' },
              { icon: Calendar, label: 'Calendar' },
              { icon: MessageCircle, label: 'Teams' },
              { icon: HardDrive, label: 'OneDrive' },
              { icon: FolderOpen, label: 'SharePoint' },
            ] as const).map(({ icon: Icon, label }) => (
              <div key={label} className="flex items-center gap-1.5 rounded-lg border border-dashed border-muted-foreground/20 px-2 py-1.5">
                <Icon className="size-3 text-muted-foreground/60" /><p className="text-[10px] font-medium">{label}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function apiBase(): string {
  return process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';
}

function startConsent(features?: MicrosoftFeatureId[]) {
  const token = typeof window !== 'undefined' ? window.localStorage.getItem('accessToken') : null;
  window.location.href = microsoftConnectUrl(apiBase(), token, features);
}

export default function MicrosoftCard({ selfHosted, notice }: { selfHosted: boolean; notice?: ReactNode }) {
  const [status, setStatus] = useState<MicrosoftStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [pendingFeature, setPendingFeature] = useState<MicrosoftFeatureId | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [connecting, setConnecting] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await microsoftApi.getStatus());
      setFailed(false);
    } catch {
      setFailed(true); // an outage never reads as "disconnected"
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // ?microsoft=connected | error&reason=… | not_configured&reason=… (the OAuth bounce)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const value = params.get('microsoft');
    if (!value) return;
    if (value === 'connected') toast.success('Microsoft 365 connected!');
    else if (value === 'not_configured') toast.error(notConfiguredToast('Microsoft 365', params.get('reason')));
    else if (value === 'error') toast.error(microsoftErrorCopy(params.get('reason')));
    window.history.replaceState({}, '', '/account?tab=integrations');
  }, []);

  const onToggle = async (feature: MicrosoftFeatureId, enabled: boolean) => {
    if (!status) return;
    setPendingFeature(feature);
    try {
      const r = await microsoftApi.setFeature(feature, enabled);
      if (r.needsConsent) {
        // Ask Microsoft for exactly the features that should be on, this one included.
        const wanted = status.features.filter((f) => f.adminEnabled && (f.id === feature || f.enabled)).map((f) => f.id);
        startConsent(wanted);
        return;
      }
      setStatus({ ...status, features: r.features });
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Could not change that setting — please try again');
    } finally {
      setPendingFeature(null);
    }
  };

  const onDisconnect = async () => {
    setDisconnecting(true);
    try {
      toast.success(await microsoftApi.disconnect());
      await load();
    } catch {
      toast.error('Failed to disconnect — please try again');
    } finally {
      setDisconnecting(false);
    }
  };

  if (failed && !status) {
    return (
      <>
        <Separator />
        <div className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2.5" data-testid="microsoft-load-error">
          <div className="flex items-center gap-2"><MicrosoftIcon className="size-4" /><p className="text-[11px]">Couldn&apos;t load the Microsoft 365 status. No need to reconnect.</p></div>
          <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void load()}>Retry</Button>
        </div>
      </>
    );
  }
  if (!status) return null;
  // A production instance without the app registration shows nothing; a self-host shows how to set it up.
  if (!status.configured && !status.connected && !selfHosted) return null;

  return (
    <>
      <Separator />
      <MicrosoftPanel
        status={status}
        pendingFeature={pendingFeature}
        disconnecting={disconnecting}
        connecting={connecting}
        notice={!status.configured && !status.connected ? notice : undefined /* a connection outliving the app id can still be disconnected */}
        onConnect={() => { setConnecting(true); startConsent(); }}
        onDisconnect={onDisconnect}
        onToggle={onToggle}
      />
      {/* AGT-8: "Sync my files" — the personal OneDrive sync (own status fetch; hidden in air-gap mode). */}
      {status.connected && <WorkSyncPanel provider="microsoft" />}
    </>
  );
}
