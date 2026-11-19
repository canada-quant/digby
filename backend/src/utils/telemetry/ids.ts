/**
 * Trace / span ids and the head sampler (roadmap SEC-6). Pure leaf.
 *
 * Ids are W3C / OTLP shaped: a 16-byte trace id and an 8-byte span id as
 * lowercase hex, never all zeros. The sampler is the OpenTelemetry
 * TraceIdRatioBased rule: the trace is kept when the LOW 8 bytes of the trace
 * id, read as an unsigned integer, fall below ratio × 2^64 — deterministic per
 * trace, so every process that sees the same trace id makes the same choice.
 */
import { randomBytes } from 'crypto';

const ZERO_TRACE = '0'.repeat(32);
const ZERO_SPAN = '0'.repeat(16);

export function newTraceId(): string {
  for (;;) {
    const id = randomBytes(16).toString('hex');
    if (id !== ZERO_TRACE) return id;
  }
}

export function newSpanId(): string {
  for (;;) {
    const id = randomBytes(8).toString('hex');
    if (id !== ZERO_SPAN) return id;
  }
}

export function isValidTraceId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) && id !== ZERO_TRACE;
}

export function isValidSpanId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{16}$/.test(id) && id !== ZERO_SPAN;
}

const TWO_64 = BigInt(2) ** BigInt(64);

/** TraceIdRatioBased: keep the trace when its low 64 bits < ratio·2^64. ratio ≤ 0 keeps none, ≥ 1 keeps all. */
export function shouldSample(traceId: string, ratio: number): boolean {
  if (!(ratio > 0)) return false;
  if (ratio >= 1) return true;
  if (!isValidTraceId(traceId)) return false;
  const low = BigInt(`0x${traceId.slice(16)}`);
  // Float → bound: ratio has ~53 bits of precision, plenty for a sampling cut.
  const bound = BigInt(Math.floor(ratio * Number(TWO_64)));
  return low < bound;
}
