'use client';

/**
 * Account → Integrations → Ambient Mail, Calendar & Personal Context Watch (Phase 2).
 *
 * Account-wide (auto-ON whenever Google Workspace or Microsoft 365 is connected)
 * so every chat and coding session shares live personal context and `Waiting on
 * you` cards open dedicated per-card threads instead of belonging to one chat.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Brain,
  Calendar,
  CheckCircle2,
  FileText,
  Inbox,
  Loader2,
  Mail,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { useFormat } from '@/lib/i18n/client';
import {
  ambientWatchApi,
  type AmbientWatchCadence,
  type AmbientWatchPatch,
  type AmbientWatchSource,
  type AmbientWatchStatus,
} from '@/lib/api/ambient-watch';

const SOURCE_META: ReadonlyArray<{
  id: AmbientWatchSource;
  label: string;
  icon: typeof Mail;
}> = [
  { id: 'mail', label: 'Mail', icon: Mail },
  { id: 'calendar', label: 'Calendar', icon: Calendar },
  { id: 'documents', label: 'Documents', icon: FileText },
];

export interface AmbientWatchViewProps {
  status: AmbientWatchStatus;
  busy?: boolean;
  runningNow?: boolean;
  onPatch: (patch: AmbientWatchPatch) => void;
  onRunNow: () => void;
}

export function AmbientWatchView({
  status,
  busy = false,
  runningNow = false,
  onPatch,
  onRunNow,
}: AmbientWatchViewProps) {
  const fmt = useFormat();

  if (status.switchedOff) return null;

  const isRunning = status.running || runningNow;

  return (
    <section
      data-testid="ambient-watch-panel"
      data-enabled={String(status.enabled)}
      className="rounded-xl border border-line bg-raised p-4 space-y-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-bg-2 text-ink-2">
            <Inbox className="size-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="m-0 text-sm font-semibold text-ink">
                Ambient Inbox, Calendar &amp; Personal Context
              </h3>
              {status.enabled && (
                <Badge
                  variant="outline"
                  className="h-4 border-ok/40 bg-success-muted px-1.5 text-[10px] font-medium text-success-strong"
                >
                  Auto-on
                </Badge>
              )}
              {status.openFindingsCount > 0 && (
                <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-ink-2">
                  {status.openFindingsCount} waiting on you
                </Badge>
              )}
            </div>
            <p className="text-[11.5px] leading-relaxed text-ink-3">
              Works across every chat and session — surfaces deadlines, open loops, and meeting prep on Home,
              and enriches your personal memory graph automatically. Never drafts or sends emails unless you ask.
            </p>
          </div>
        </div>

        <Switch
          aria-label="Enable ambient inbox and calendar watch"
          data-testid="ambient-watch-toggle"
          checked={status.enabled}
          disabled={busy || (!status.enabled && !status.connected)}
          onCheckedChange={(checked) => onPatch({ enabled: checked })}
        />
      </div>

      {!status.connected ? (
        <p className="rounded-lg border border-line bg-bg-2/70 px-3 py-2 text-[11.5px] text-ink-3">
          Connect Google Workspace or Microsoft 365 below — ambient watching turns on automatically once connected.
        </p>
      ) : (
        <div className="space-y-2.5 pt-0.5">
          {/* Source toggles */}
          <div className="flex flex-wrap items-center gap-1.5">
            {SOURCE_META.map(({ id, label, icon: Icon }) => {
              const providers = status.available[id] ?? [];
              const hasProvider = providers.length > 0;
              const active = status.enabled && hasProvider && status.settings.sources[id];
              return (
                <button
                  key={id}
                  type="button"
                  disabled={busy || !status.enabled || !hasProvider}
                  data-ambient-source={id}
                  onClick={() =>
                    onPatch({
                      sources: { [id]: !status.settings.sources[id] },
                    })
                  }
                  className={cn(
                    'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors disabled:opacity-50',
                    active
                      ? 'border-ok/40 bg-success-muted text-success-strong'
                      : 'border-line bg-bg-2 text-ink-2 hover:bg-hover hover:text-ink',
                  )}
                >
                  <Icon className="size-3" aria-hidden="true" />
                  <span>{label}</span>
                  {active && <CheckCircle2 className="size-3" aria-hidden="true" />}
                </button>
              );
            })}
          </div>

          {/* Personal Context / Knowledge Graph enrichment toggle */}
          <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-bg-2/60 px-3 py-2">
            <div className="flex items-start gap-2 min-w-0">
              <Brain className="mt-0.5 size-3.5 shrink-0 text-ink-2" aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-[12px] font-medium text-ink">
                  Build cross-chat personal context
                </p>
                <p className="text-[11px] text-ink-3">
                  Extract sanitized people, commitments, and upcoming events into your Knowledge Graph so any chat already knows them.
                </p>
              </div>
            </div>
            <Switch
              aria-label="Build cross-chat personal context"
              data-testid="ambient-personal-context-toggle"
              checked={status.personalContextEnabled}
              disabled={busy || !status.enabled}
              onCheckedChange={(checked) => onPatch({ personalContextEnabled: checked })}
            />
          </div>

          {/* Cadence + Scan now + status footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-3">
              <label className="inline-flex items-center gap-1.5">
                <span>Check every</span>
                <select
                  aria-label="Ambient watch cadence"
                  data-testid="ambient-watch-cadence"
                  value={status.settings.cadenceHours}
                  disabled={busy || !status.enabled}
                  onChange={(e) => onPatch({ cadenceHours: Number(e.target.value) as AmbientWatchCadence })}
                  className="h-7 rounded-md border border-line bg-background px-2 text-[11px] text-ink disabled:opacity-50"
                >
                  {status.limits.cadenceHours.map((h) => (
                    <option key={h} value={h}>
                      {h} hours
                    </option>
                  ))}
                </select>
              </label>

              <span className="inline-flex items-center gap-1">
                <Sparkles className="size-3 shrink-0" aria-hidden="true" />
                {status.lastPass?.at
                  ? `Last scan ${fmt.relative(status.lastPass.at)}`
                  : 'First scan queued automatically'}
              </span>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || !status.enabled || isRunning}
              onClick={onRunNow}
              data-testid="ambient-watch-run-now"
              className="h-7 gap-1.5 text-[11.5px]"
            >
              {isRunning ? (
                <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="size-3" aria-hidden="true" />
              )}
              {isRunning ? 'Scanning…' : 'Scan now'}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

export default function AmbientWatchPanel() {
  const [status, setStatus] = useState<AmbientWatchStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [runningNow, setRunningNow] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await ambientWatchApi.status());
    } catch {
      /* non-blocking: Integrations tab stays usable even if status fails */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handlePatch = async (patch: AmbientWatchPatch) => {
    setBusy(true);
    try {
      const updated = await ambientWatchApi.update(patch);
      setStatus(updated);
      if (patch.enabled === true) toast.success('Ambient inbox & calendar watch is on across all chats.');
      else if (patch.enabled === false) toast.success('Ambient inbox & calendar watch turned off.');
      else if (patch.personalContextEnabled !== undefined) {
        toast.success(
          patch.personalContextEnabled
            ? 'Cross-chat personal context enrichment enabled.'
            : 'Cross-chat personal context enrichment paused.',
        );
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Could not update ambient watch settings.');
    } finally {
      setBusy(false);
    }
  };

  const handleRunNow = async () => {
    setRunningNow(true);
    try {
      const res = await ambientWatchApi.runNow();
      if (res.started) {
        toast.success('Ambient scan started — new cards and personal context will appear shortly.');
      } else if (res.reason === 'already_running') {
        toast.info('A scan is already running.');
      } else {
        toast.error('Could not start a scan right now.');
      }
      await load();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Could not start a scan right now.');
    } finally {
      setRunningNow(false);
    }
  };

  if (!status || status.switchedOff) return null;

  return (
    <AmbientWatchView
      status={status}
      busy={busy}
      runningNow={runningNow}
      onPatch={(patch) => { void handlePatch(patch); }}
      onRunNow={() => { void handleRunNow(); }}
    />
  );
}
