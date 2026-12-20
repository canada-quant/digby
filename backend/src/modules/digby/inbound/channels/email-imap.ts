/**
 * Built-in IMAP4rev1 (TLS) inbound email poller — reuses Digby's own mailbox
 * (DIGBY_SMTP_USER / DIGBY_SMTP_PASS + DIGBY_IMAP_HOST, e.g. imap.gmail.com)
 * so inbound email works with zero external mail relay (no Postfix/SES/Mailgun).
 *
 * Safety & invariants:
 *   - OFF unless DIGBY_IMAP_HOST + credentials are set (no *_DISABLED switch).
 *   - Read-only `EXAMINE` (never mutates flags, never deletes mailbox messages).
 *   - Strict TLS (`rejectUnauthorized: true`) + bounded command & literal sizes
 *     (`INBOUND_EMAIL_MAX_BYTES` = 10 MB; oversized mail is skipped cleanly).
 *   - Safe first-boot watermark: when no UID watermark exists (or UIDVALIDITY
 *     changes), records `UIDNEXT - 1` and processes 0 old messages — never
 *     floods Digby with historical mailbox backlog.
 *   - Raw RFC 822 bytes go straight into `parseInboundEmail` → `processInbound`,
 *     inheriting loop protection, allowlist, pairing, untrusted framing, and
 *     DB Message-ID dedupe.
 */

import crypto from 'crypto';
import type { Duplex } from 'stream';
import tls from 'tls';
import { INBOUND_EMAIL_MAX_BYTES } from './email';

export interface ImapConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  mailbox: string;
}

export interface ImapWatermark {
  uidValidity: number;
  lastUid: number;
}

export interface ImapWatermarkStore {
  get(key: string): Promise<ImapWatermark | null>;
  set(key: string, val: ImapWatermark): Promise<void>;
}

export interface ImapPollResult {
  status: 'init' | 'idle' | 'ok';
  uidValidity: number;
  lastUid: number;
  checked: number;
  processed: number;
  ignored: number;
  oversized: number;
  stoppedOnError?: string;
}

export interface ImapResponse {
  status: 'OK' | 'NO' | 'BAD';
  lines: string[];
  literals: Buffer[];
}

export const IMAP_MAX_MESSAGES_PER_TICK = 15;
// Raised from 15s to 30s (2026-12-02 10h prod soak finding): absorbs Gmail's
// observed 13-20s LOGIN tail across alternating Box A/C egress IPs.
export const IMAP_COMMAND_TIMEOUT_MS = 30_000;
const MAX_LINE_BUFFER_BYTES = 1024 * 1024;
const LITERAL_OVERHEAD_BYTES = 65_536;

export function imapWatermarkKey(cfg: Pick<ImapConfig, 'host' | 'port' | 'user' | 'mailbox'>): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${cfg.host.toLowerCase()}|${cfg.port}|${cfg.user.toLowerCase()}|${cfg.mailbox}`)
    .digest('hex')
    .slice(0, 16);
  return `digby:inbound:imap:v1:${digest}`;
}

/** Format an IMAP4rev1 quoted string safely (rejects CR/LF/NUL). */
export function imapQuote(raw: string): string {
  if (/[\r\n\0]/.test(raw)) throw new Error('IMAP argument contains invalid control characters');
  return `"${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function parseExamineResponse(lines: string[]): { uidValidity: number; uidNext: number } {
  let uidValidity = 0;
  let uidNext = 1;
  for (const line of lines) {
    const v = /\[UIDVALIDITY\s+(\d+)\]/i.exec(line);
    if (v) uidValidity = parseInt(v[1], 10);
    const n = /\[UIDNEXT\s+(\d+)\]/i.exec(line);
    if (n) uidNext = parseInt(n[1], 10);
  }
  if (!uidValidity) throw new Error('IMAP EXAMINE did not return UIDVALIDITY');
  return { uidValidity, uidNext };
}

export function parseSearchUids(lines: string[], afterUid: number): number[] {
  const uids: number[] = [];
  for (const line of lines) {
    const m = /^\*\s+SEARCH(?:\s+(.*))?$/i.exec(line.trim());
    if (!m || !m[1]) continue;
    for (const tok of m[1].trim().split(/\s+/)) {
      const n = parseInt(tok, 10);
      if (Number.isFinite(n) && n > afterUid) uids.push(n);
    }
  }
  return Array.from(new Set(uids)).sort((a, b) => a - b);
}

export function parseFetchSize(lines: string[]): number | null {
  for (const line of lines) {
    const m = /RFC822\.SIZE\s+(\d+)/i.exec(line);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

/**
 * Minimal binary-safe RFC 3501 IMAP4rev1 session over any Duplex stream
 * (tls.TLSSocket in prod, PassThrough/Duplex in tests).
 */
export class MinimalImapClient {
  private buf: Buffer = Buffer.alloc(0);
  private remainingLiteral = 0;
  private literalChunks: Buffer[] = [];
  private activeTag: string | null = null;
  private activeLines: string[] = [];
  private activeLiterals: Buffer[] = [];
  private pendingResolve: ((r: ImapResponse) => void) | null = null;
  private pendingReject: ((e: Error) => void) | null = null;
  private awaitingGreeting = true;
  private greetingResolve: (() => void) | null = null;
  private greetingReject: ((e: Error) => void) | null = null;
  private tagCounter = 0;
  private closed = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly socket: Duplex, private readonly timeoutMs = IMAP_COMMAND_TIMEOUT_MS) {
    socket.on('data', (chunk: Buffer | string) => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'binary')));
    socket.on('error', (err: Error) => this.failPending(err));
    socket.on('close', () => {
      this.closed = true;
      this.failPending(new Error('IMAP socket closed unexpectedly'));
    });
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private armTimer(label: string): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.failPending(new Error(`IMAP timeout waiting for ${label}`));
      this.destroy();
    }, this.timeoutMs);
  }

  private failPending(err: Error): void {
    this.clearTimer();
    if (this.greetingReject) {
      const rej = this.greetingReject;
      this.greetingResolve = null;
      this.greetingReject = null;
      rej(err);
    }
    if (this.pendingReject) {
      const rej = this.pendingReject;
      this.pendingResolve = null;
      this.pendingReject = null;
      this.activeTag = null;
      rej(err);
    }
  }

  waitForGreeting(): Promise<void> {
    if (!this.awaitingGreeting) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.greetingResolve = resolve;
      this.greetingReject = reject;
      this.armTimer('greeting');
      this.drainBuffer();
    });
  }

  command(cmd: string): Promise<ImapResponse> {
    if (this.closed) return Promise.reject(new Error('IMAP socket closed'));
    if (this.activeTag) return Promise.reject(new Error('IMAP command already in flight'));
    const tag = `A${String(++this.tagCounter).padStart(4, '0')}`;
    this.activeTag = tag;
    this.activeLines = [];
    this.activeLiterals = [];
    return new Promise<ImapResponse>((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;
      this.armTimer(cmd.split(' ')[0]);
      this.socket.write(`${tag} ${cmd}\r\n`);
    });
  }

  destroy(): void {
    this.clearTimer();
    if (!this.closed) {
      this.closed = true;
      try { this.socket.end(); } catch { /* ignore */ }
      try { (this.socket as any).destroy?.(); } catch { /* ignore */ }
    }
  }

  private onData(chunk: Buffer): void {
    if (this.buf.length + chunk.length > INBOUND_EMAIL_MAX_BYTES + MAX_LINE_BUFFER_BYTES + LITERAL_OVERHEAD_BYTES) {
      this.failPending(new Error('IMAP response exceeded maximum buffer size'));
      this.destroy();
      return;
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.drainBuffer();
  }

  private drainBuffer(): void {
    while (this.buf.length > 0) {
      if (this.remainingLiteral > 0) {
        const take = Math.min(this.remainingLiteral, this.buf.length);
        this.literalChunks.push(this.buf.subarray(0, take));
        this.buf = this.buf.subarray(take);
        this.remainingLiteral -= take;
        if (this.remainingLiteral === 0) {
          this.activeLiterals.push(Buffer.concat(this.literalChunks));
          this.literalChunks = [];
        }
        continue;
      }

      const crlf = this.buf.indexOf('\r\n');
      if (crlf === -1) {
        if (this.buf.length > MAX_LINE_BUFFER_BYTES) {
          this.failPending(new Error('IMAP line exceeded buffer limit'));
          this.destroy();
        }
        return;
      }

      const line = this.buf.subarray(0, crlf).toString('utf8');
      this.buf = this.buf.subarray(crlf + 2);

      if (this.awaitingGreeting) {
        if (/^\*\s+OK\b/i.test(line)) {
          this.awaitingGreeting = false;
          this.clearTimer();
          const res = this.greetingResolve;
          this.greetingResolve = null;
          this.greetingReject = null;
          res?.();
          continue;
        }
        if (/^\*\s+(NO|BAD|BYE)\b/i.test(line)) {
          this.failPending(new Error(`IMAP greeting rejected: ${line.slice(0, 120)}`));
          this.destroy();
          return;
        }
        continue;
      }

      const litMatch = /\{(\d+)\}$/.exec(line);
      if (litMatch) {
        const litLen = parseInt(litMatch[1], 10);
        if (litLen > INBOUND_EMAIL_MAX_BYTES + LITERAL_OVERHEAD_BYTES) {
          this.failPending(new Error(`IMAP literal too large (${litLen} bytes)`));
          this.destroy();
          return;
        }
        this.activeLines.push(line);
        this.remainingLiteral = litLen;
        this.literalChunks = [];
        continue;
      }

      if (this.activeTag && line.startsWith(`${this.activeTag} `)) {
        const rest = line.slice(this.activeTag.length + 1);
        const statusMatch = /^(OK|NO|BAD)\b/i.exec(rest);
        const status = (statusMatch ? statusMatch[1].toUpperCase() : 'BAD') as 'OK' | 'NO' | 'BAD';
        const resp: ImapResponse = { status, lines: [...this.activeLines, line], literals: this.activeLiterals };
        this.clearTimer();
        const res = this.pendingResolve;
        this.activeTag = null;
        this.activeLines = [];
        this.activeLiterals = [];
        this.pendingResolve = null;
        this.pendingReject = null;
        res?.(resp);
        continue;
      }

      this.activeLines.push(line);
    }
  }
}

export type ImapConnector = (cfg: ImapConfig) => Promise<Duplex>;

export const defaultTlsConnector: ImapConnector = (cfg) =>
  new Promise<Duplex>((resolve, reject) => {
    const socket = tls.connect(
      { host: cfg.host, port: cfg.port, servername: cfg.host, rejectUnauthorized: true },
      () => resolve(socket),
    );
    const timer = setTimeout(() => {
      socket.destroy(new Error(`IMAP TLS connect timeout (${cfg.host}:${cfg.port})`));
    }, IMAP_COMMAND_TIMEOUT_MS);
    socket.once('secureConnect', () => clearTimeout(timer));
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

/**
 * Poll one IMAP mailbox once, advancing the watermark safely per UID.
 * `onRawMessage` returns 'processed' | 'ignored'; throwing stops the tick
 * without advancing past the failed UID so the next tick retries it.
 */
export async function pollImapMailbox(opts: {
  config: ImapConfig;
  store: ImapWatermarkStore;
  onRawMessage: (raw: Buffer, uid: number) => Promise<'processed' | 'ignored'>;
  connect?: ImapConnector;
  maxMessages?: number;
  timeoutMs?: number;
}): Promise<ImapPollResult> {
  const connect = opts.connect ?? defaultTlsConnector;
  const maxMessages = opts.maxMessages ?? IMAP_MAX_MESSAGES_PER_TICK;
  const key = imapWatermarkKey(opts.config);
  const socket = await connect(opts.config);
  const client = new MinimalImapClient(socket, opts.timeoutMs ?? IMAP_COMMAND_TIMEOUT_MS);

  try {
    await client.waitForGreeting();
    const login = await client.command(`LOGIN ${imapQuote(opts.config.user)} ${imapQuote(opts.config.pass)}`);
    if (login.status !== 'OK') throw new Error(`IMAP LOGIN failed (${login.status})`);

    const examine = await client.command(`EXAMINE ${imapQuote(opts.config.mailbox)}`);
    if (examine.status !== 'OK') throw new Error(`IMAP EXAMINE failed (${examine.status})`);
    const { uidValidity, uidNext } = parseExamineResponse(examine.lines);

    const existing = await opts.store.get(key);
    if (!existing || existing.uidValidity !== uidValidity) {
      const initUid = Math.max(0, uidNext - 1);
      await opts.store.set(key, { uidValidity, lastUid: initUid });
      await client.command('LOGOUT').catch(() => undefined);
      return { status: 'init', uidValidity, lastUid: initUid, checked: 0, processed: 0, ignored: 0, oversized: 0 };
    }

    if (uidNext <= existing.lastUid + 1) {
      await client.command('LOGOUT').catch(() => undefined);
      return { status: 'idle', uidValidity, lastUid: existing.lastUid, checked: 0, processed: 0, ignored: 0, oversized: 0 };
    }

    const search = await client.command(`UID SEARCH UID ${existing.lastUid + 1}:*`);
    if (search.status !== 'OK') throw new Error(`IMAP UID SEARCH failed (${search.status})`);
    const uids = parseSearchUids(search.lines, existing.lastUid).slice(0, maxMessages);

    let lastUid = existing.lastUid;
    let checked = 0;
    let processed = 0;
    let ignored = 0;
    let oversized = 0;
    let stoppedOnError: string | undefined;

    for (const uid of uids) {
      checked++;
      const sizeResp = await client.command(`UID FETCH ${uid} (RFC822.SIZE)`);
      if (sizeResp.status !== 'OK') {
        stoppedOnError = `fetch size failed for uid ${uid}`;
        break;
      }
      const size = parseFetchSize(sizeResp.lines);
      if (size !== null && size > INBOUND_EMAIL_MAX_BYTES) {
        oversized++;
        lastUid = uid;
        await opts.store.set(key, { uidValidity, lastUid });
        continue;
      }

      const fetchResp = await client.command(`UID FETCH ${uid} (BODY.PEEK[])`);
      if (fetchResp.status !== 'OK' || fetchResp.literals.length === 0) {
        stoppedOnError = `fetch body failed for uid ${uid}`;
        break;
      }
      const raw = fetchResp.literals[0];
      try {
        const outcome = await opts.onRawMessage(raw, uid);
        if (outcome === 'processed') processed++;
        else ignored++;
      } catch (err: any) {
        stoppedOnError = String(err?.message ?? err).slice(0, 120);
        break;
      }
      lastUid = uid;
      await opts.store.set(key, { uidValidity, lastUid });
    }

    await client.command('LOGOUT').catch(() => undefined);
    return { status: 'ok', uidValidity, lastUid, checked, processed, ignored, oversized, ...(stoppedOnError ? { stoppedOnError } : {}) };
  } finally {
    client.destroy();
  }
}
