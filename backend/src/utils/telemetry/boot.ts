/**
 * Process wiring for telemetry export (roadmap SEC-6) — the ONE place an
 * entrypoint touches: server.ts calls startTelemetry('web') at boot and
 * stopTelemetry() in its graceful shutdown; worker.ts does the same with
 * 'worker'. Everything is a no-op unless OTEL_EXPORTER_OTLP_ENDPOINT or a full
 * LANGFUSE_* set is configured. Never throws.
 */
import logger from '../logger';
import { initTelemetry, shutdownTelemetry, type ObservabilityStatus } from './telemetry';
import { OtlpLogTransport } from './log-transport';

let transport: OtlpLogTransport | null = null;

export function startTelemetry(role: 'web' | 'worker'): ObservabilityStatus | null {
  try {
    const status = initTelemetry({
      role,
      defaultServiceName: role === 'worker' ? 'digby-worker' : 'digby-backend',
      serviceSuffix: role === 'worker' ? '-worker' : undefined,
      // The startup refusal is a configuration fact the operator must see: a plain warn (once per boot).
      warn: (msg) => logger.warn(msg, { source: 'telemetry' }),
      // Export failures are a degraded EXTERNAL dependency (the collector), rate-limited at the source.
      // Object form so a `%` in the message can never splat the tag away (utils/log-level logExternal).
      exportWarn: (msg) => logger.log({ level: 'warn', message: msg, source: 'telemetry', logClass: 'external' }),
      info: (msg) => logger.info(msg, { source: 'telemetry' }),
    });
    if (status.otlp.enabled && status.otlp.signals.logs && !transport) {
      transport = new OtlpLogTransport({ level: 'info' });
      logger.add(transport);
    }
    return status;
  } catch {
    return null;
  }
}

/** Flush both exporters (bounded, default 5 s). Call before the process disconnects and exits. Never rejects. */
export async function stopTelemetry(maxMs?: number): Promise<void> {
  try {
    await shutdownTelemetry(maxMs);
    if (transport) { logger.remove(transport); transport = null; }
  } catch { /* never rejects */ }
}
