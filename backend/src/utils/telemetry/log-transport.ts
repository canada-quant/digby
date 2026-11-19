/**
 * The OTLP log TRANSPORT (roadmap SEC-6). Added to the winston logger at boot
 * (utils/telemetry/boot.ts) only when OTLP log export is on — while telemetry
 * is off it is never constructed.
 *
 * It sits AFTER the logger's format chain, so every record it sees has already
 * been through scrubCredentials (URL credentials, GitHub tokens). The facade
 * (telemetry.exportLogRecord) scrubs again with the wider telemetry rules
 * (e-mails, bearer / basic credentials, every scanner-known secret shape) and
 * exports only an allowlist of metadata keys — never arbitrary log metadata.
 * Records logged inside a ghost chat or a kid account's request stay home.
 *
 * Trace correlation reads the Symbol-keyed stamp the logger's
 * stampTraceContext format put on the record (the record is formatted
 * synchronously inside logger.log, where the trace scope is still active).
 */
import Transport from 'winston-transport';
import { TRACE_LOG_STAMP } from '../run-telemetry-context';
import { exportLogRecord } from './telemetry';

const LEVEL = Symbol.for('level');

export class OtlpLogTransport extends Transport {
  log(info: Record<string | symbol, unknown>, callback: () => void): void {
    setImmediate(() => this.emit('logged', info));
    try {
      const stamp = info[TRACE_LOG_STAMP] as { traceId?: string; spanId?: string; withhold?: boolean } | undefined;
      if (stamp?.withhold === true) { callback(); return; } // logged inside a ghost chat / kid account's work
      const meta: Record<string, unknown> = {};
      for (const k of Object.keys(info)) meta[k] = info[k];
      exportLogRecord({
        level: String(info[LEVEL] ?? info.level ?? 'info'),
        message: info.message,
        meta,
        traceId: stamp?.traceId,
        spanId: stamp?.spanId,
      });
    } catch { /* a log line never fails because of export */ }
    callback();
  }
}
