/**
 * Roadmap SEC-6 — the OTLP log transport on the REAL logger: records arrive
 * after the logger's format chain (credential-scrubbed), carry the active
 * trace / span ids via the Symbol stamp (invisible to the console and
 * app_error_logs sinks), are scrubbed again with the telemetry rules, and are
 * withheld inside a kid / ghost scope.
 */
jest.mock('../../config/env', () => ({ env: { NODE_ENV: 'test' } }));
jest.mock('../../config/database', () => ({ __esModule: true, default: { appErrorLog: { create: jest.fn(async () => ({})) } } }));

import http from 'http';
import { AddressInfo } from 'net';
import logger, { buildErrorLogContext } from '../logger';
import { OtlpLogTransport } from './log-transport';
import { __resetTelemetryForTests, initTelemetry, shutdownTelemetry } from './telemetry';
import { runWithTraceScope, TRACE_LOG_STAMP } from '../run-telemetry-context';

const TOKEN_URL = ['https://x-access-token:', 'placeholder0000placeholder', '@github.com/acme/repo.git'].join('');

describe('OTLP log transport', () => {
  it('exports scrubbed, trace-correlated records; kid / ghost scopes stay home', async () => {
    const received: any[] = [];
    const server = http.createServer((req, res) => {
      let d = '';
      req.on('data', (c) => { d += c; });
      req.on('end', () => { if (req.url === '/v1/logs') received.push(JSON.parse(d)); res.end('{}'); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: { OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_METRICS_EXPORTER: 'none', OTEL_TRACES_EXPORTER: 'none' } });
    const transport = new OtlpLogTransport({ level: 'info' });
    logger.add(transport);
    // The Symbol stamp must not reach a string-keyed sink (the app_error_logs context builder).
    const probe = { [TRACE_LOG_STAMP]: { traceId: 'x' }, a: 1 } as any;
    expect(buildErrorLogContext({ ...probe })).toEqual({ a: 1 });
    try {
      runWithTraceScope({ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), sampled: true }, () => {
        logger.warn(`git push failed for owner@example.com: ${TOKEN_URL}`, { source: 'workspace', runId: 'run-5', email: 'owner@example.com' });
      });
      runWithTraceScope({ traceId: 'e'.repeat(32), spanId: 'f'.repeat(16), sampled: true, kid: true }, () => {
        logger.warn('kid request line');
      });
      runWithTraceScope({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), sampled: true, ghost: true }, () => {
        logger.warn('ghost request line');
      });
      logger.debug('below the export level');
      await new Promise((r) => setTimeout(r, 30));
      await shutdownTelemetry(2000);
    } finally {
      logger.remove(transport);
      __resetTelemetryForTests();
      await new Promise<void>((r) => server.close(() => r()));
    }
    const recs = received.flatMap((b) => b.resourceLogs[0].scopeLogs[0].logRecords);
    expect(recs).toHaveLength(1);
    expect(recs[0].traceId).toBe('c'.repeat(32));
    expect(recs[0].spanId).toBe('d'.repeat(16));
    expect(recs[0].severityText).toBe('WARN');
    expect(recs[0].body.stringValue).toContain('git push failed for [email]');
    const wire = JSON.stringify(received);
    expect(wire).not.toContain('placeholder0000placeholder');
    expect(wire).not.toContain('owner@example.com');
    expect(wire).not.toContain('kid request line');
    expect(wire).not.toContain('ghost request line');
    const kv = Object.fromEntries(recs[0].attributes.map((a: any) => [a.key, Object.values(a.value)[0]]));
    expect(kv).toEqual({ 'digby.log.runId': 'run-5', 'digby.log.service': 'digby-api', 'digby.log.source': 'workspace' });
  });
});
