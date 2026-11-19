'use client';

/**
 * Admin → Jobs → "Observability" (roadmap SEC-6). A READ-ONLY card for the
 * telemetry export the backend runs when the operator configures it:
 *   - OTLP/HTTP (traces, metrics, logs → an OpenTelemetry Collector): configured
 *     yes/no, the endpoint HOST only, signals, sample ratio, last export ok /
 *     error (time + short reason), queue depth, dropped count;
 *   - Langfuse (model calls as generations, runs as traces): configured yes/no,
 *     host, content capture on/off, last export ok / error, queue, dropped.
 * Nothing here writes — every knob is an env var (docs/OBSERVABILITY.md,
 * mirrored at /help/observability). The status is the WEB process's exporter;
 * the worker exports as digby-worker and is checked at the collector.
 */

import { useCallback, useEffect, useState } from 'react';
import NextLink from 'next/link';
import { Telescope, RefreshCw, Loader2, ExternalLink } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { relativeTime } from '@/lib/relative-time';
import { observabilityApi, exporterState, signalsLine, type ExporterState, type ObservabilityStatus } from '@/lib/api/observability';

export const OBSERVABILITY_HELP = '/help/observability';

const STATE_BADGE: Record<ExporterState, { label: string; variant: 'success' | 'warning' | 'destructive' | 'outline' }> = {
  running: { label: 'Exporting', variant: 'success' },
  failing: { label: 'Failing', variant: 'destructive' },
  refused: { label: 'Refused', variant: 'warning' },
  off: { label: 'Off', variant: 'outline' },
};

function Fact({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs" data-testid={testId}>
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="min-w-0 text-right break-words tabular-nums">{children}</span>
    </div>
  );
}

function lastError(at: string | null, reason: string | null) {
  if (!at) return <span className="text-muted-foreground">none</span>;
  return <span className="text-destructive">{relativeTime(at)}{reason ? ` · ${reason}` : ''}</span>;
}

export function ObservabilitySection() {
  const [status, setStatus] = useState<ObservabilityStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      setStatus(await observabilityApi.status());
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return <ObservabilityStatusView status={status} loading={loading} error={error} onRefresh={() => void load()} />;
}

/** The card itself — pure (props in, markup out), so every state renders in a node test. */
export function ObservabilityStatusView({ status, loading, error, onRefresh }: {
  status: ObservabilityStatus | null;
  loading: boolean;
  error: boolean;
  onRefresh?: () => void;
}) {
  const otlp = status?.otlp;
  const lf = status?.langfuse;
  const otlpState = otlp ? exporterState(otlp) : 'off';
  const lfState = lf ? exporterState(lf) : 'off';
  const nothingConfigured = !!status && !otlp?.configured && !lf?.configured;

  return (
    <div className="rounded-lg border bg-card p-5 space-y-4" data-testid="observability-section">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Telescope className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">Observability</h3>
          <Badge variant="outline">read-only</Badge>
        </div>
        <button onClick={onRefresh} disabled={loading}
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50">
          {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />} Refresh
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        Telemetry export to your own tools: traces, metrics and logs over OpenTelemetry (OTLP), and model calls to Langfuse.
        Configured with environment variables — see the{' '}
        <NextLink href={OBSERVABILITY_HELP} className="underline underline-offset-2">observability guide</NextLink>.
      </p>

      {loading && !status ? (
        <div className="flex justify-center py-3" data-testid="observability-loading"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div>
      ) : error && !status ? (
        <p className="text-xs text-destructive" data-testid="observability-error">Could not load the telemetry export status.</p>
      ) : status && otlp && lf ? (
        <>
          {nothingConfigured && (
            <div className="rounded-md bg-muted/40 px-3 py-3 text-xs text-muted-foreground" data-testid="observability-empty">
              Export is off. Set <code className="font-mono">OTEL_EXPORTER_OTLP_ENDPOINT</code> for an OpenTelemetry Collector, or{' '}
              <code className="font-mono">LANGFUSE_HOST</code> with its two keys for Langfuse, then restart.{' '}
              <NextLink href={OBSERVABILITY_HELP} className="inline-flex items-center gap-1 underline underline-offset-2">
                How <ExternalLink className="size-3" />
              </NextLink>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-md border px-3 py-3 space-y-1.5" data-testid="observability-otlp">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">OpenTelemetry (OTLP)</span>
                <Badge variant={STATE_BADGE[otlpState].variant}>{STATE_BADGE[otlpState].label}</Badge>
              </div>
              <Fact label="Configured">{otlp.configured ? 'yes' : 'no'}</Fact>
              {otlp.configured && (
                <>
                  <Fact label="Endpoint host" testId="observability-otlp-host"><code className="font-mono">{otlp.endpointHost ?? '—'}</code></Fact>
                  {otlp.refusedReason && <p className="text-xs text-warn-ink" data-testid="observability-otlp-refused">Refused under the sovereign profile: {otlp.refusedReason}.</p>}
                  <Fact label="Signals">{signalsLine(otlp.signals)}</Fact>
                  <Fact label="Sample ratio">{otlp.sampleRatio}</Fact>
                  <Fact label="Last export ok">{otlp.lastExportOkAt ? relativeTime(otlp.lastExportOkAt) : <span className="text-muted-foreground">not yet</span>}</Fact>
                  <Fact label="Last error">{lastError(otlp.lastExportErrorAt, otlp.lastError)}</Fact>
                  <Fact label="Queue depth">{otlp.queueDepth}</Fact>
                  <Fact label="Dropped">{otlp.dropped}</Fact>
                  <Fact label="User ids">{otlp.exportUserIds ? 'raw' : 'hashed'}</Fact>
                </>
              )}
            </div>
            <div className="rounded-md border px-3 py-3 space-y-1.5" data-testid="observability-langfuse">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">Langfuse</span>
                <Badge variant={STATE_BADGE[lfState].variant}>{STATE_BADGE[lfState].label}</Badge>
              </div>
              <Fact label="Configured">{lf.configured ? 'yes' : 'no'}</Fact>
              <Fact label="Content capture" testId="observability-content-capture">
                {lf.captureContent ? 'on — never for ghost chats or kid accounts' : 'off'}
              </Fact>
              {lf.configured && (
                <>
                  <Fact label="Host"><code className="font-mono">{lf.host ?? '—'}</code></Fact>
                  {lf.refusedReason && <p className="text-xs text-warn-ink" data-testid="observability-langfuse-refused">Refused under the sovereign profile: {lf.refusedReason}.</p>}
                  <Fact label="Last export ok">{lf.lastExportOkAt ? relativeTime(lf.lastExportOkAt) : <span className="text-muted-foreground">not yet</span>}</Fact>
                  <Fact label="Last error">{lastError(lf.lastExportErrorAt, lf.lastError)}</Fact>
                  <Fact label="Queue depth">{lf.queueDepth}</Fact>
                  <Fact label="Dropped">{lf.dropped}</Fact>
                </>
              )}
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Shown for this web process ({status.serviceName}, {status.modelProfile} profile). The worker exports with its own
            service name; check it at your collector.
          </p>
        </>
      ) : null}
    </div>
  );
}

export default ObservabilitySection;
