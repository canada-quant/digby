/**
 * A minimal LDAPv3 client over Node's `net` / `tls` — bind, search, StartTLS,
 * unbind. No npm dependency (roadmap SEC-7).
 *
 * SAFETY PROPERTIES, each enforced here rather than trusted to the server:
 *   - TLS is verified: `rejectUnauthorized` is always true, the server name is
 *     checked against the certificate, and TLS 1.2 is the floor. An extra CA
 *     bundle (LDAP_CA_FILE) is trusted IN ADDITION to the system CAs.
 *   - StartTLS is all-or-nothing: the upgrade must succeed before any other
 *     operation, and bytes the server sends after the StartTLS response but
 *     before the handshake (a known injection pattern) abort the connection.
 *   - Every operation has a deadline. A server that accepts the TCP connection
 *     and then says nothing costs `timeoutMs`, not a hung request.
 *   - Responses are bounded: one message may not exceed `maxMessageBytes`, one
 *     operation's responses may not exceed `maxResponseBytes` in total, and a
 *     search may not return more than `maxEntries` entries. Exceeding any of
 *     them destroys the connection.
 *   - One operation at a time. Directory sign-in is strictly sequential, and a
 *     single outstanding message id makes a stray or replayed response
 *     detectable (it is a protocol error, not silently ignored).
 */

import net from 'node:net';
import tls from 'node:tls';
import { BerError, readElement } from './ber';
import {
  LdapEntry,
  LdapMessage,
  LdapResult,
  NOTICE_OF_DISCONNECTION_OID,
  RESULT,
  SearchParams,
  decodeMessage,
  encodeBindRequest,
  encodeSearchRequest,
  encodeStartTlsRequest,
  encodeUnbindRequest,
} from './ldap-protocol';

export type LdapErrorCode = 'timeout' | 'connect' | 'tls' | 'protocol' | 'too_large' | 'closed';

export class LdapError extends Error {
  constructor(
    public readonly code: LdapErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LdapError';
  }
}

export interface LdapConnectOptions {
  host: string;
  port: number;
  security: 'ldaps' | 'starttls' | 'none';
  /** Extra trusted CA certificates (PEM), added to the system CAs. */
  ca?: string | Buffer | null;
  /** Deadline for the connection and for EACH operation. */
  timeoutMs: number;
  maxMessageBytes?: number;
  maxResponseBytes?: number;
  maxEntries?: number;
}

export const LDAP_LIMITS = {
  maxMessageBytes: 1024 * 1024,
  maxResponseBytes: 4 * 1024 * 1024,
  maxEntries: 10,
} as const;

interface Pending {
  messageId: number;
  bytes: number;
  onMessage: (msg: LdapMessage, size: number) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** The TLS options every connection uses; `ca` is added to, never replaces, the system store. */
function tlsOptions(host: string, ca: string | Buffer | null | undefined): tls.ConnectionOptions {
  const opts: tls.ConnectionOptions = {
    host,
    // SNI must be a hostname; an IP literal is still verified against the cert's IP SANs.
    servername: net.isIP(host) ? undefined : host,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
  };
  if (ca) {
    // Supplying `ca` REPLACES Node's default store, so the bundled roots go
    // first: the operator's CA is an addition, never a narrowing.
    opts.ca = [...tls.rootCertificates, typeof ca === 'string' ? ca : ca.toString('utf8')];
  }
  return opts;
}

export class LdapConnection {
  private socket: net.Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending: Pending | null = null;
  private closed = false;
  private closeReason: Error | null = null;
  private readonly limits: Required<Pick<LdapConnectOptions, 'maxMessageBytes' | 'maxResponseBytes' | 'maxEntries'>>;

  private constructor(
    socket: net.Socket,
    private readonly opts: LdapConnectOptions,
  ) {
    this.socket = socket;
    this.limits = {
      maxMessageBytes: opts.maxMessageBytes ?? LDAP_LIMITS.maxMessageBytes,
      maxResponseBytes: opts.maxResponseBytes ?? LDAP_LIMITS.maxResponseBytes,
      maxEntries: opts.maxEntries ?? LDAP_LIMITS.maxEntries,
    };
    this.attach(socket);
  }

  /** Connect (and, for StartTLS, upgrade) — resolves only once the transport is in its final state. */
  static async open(opts: LdapConnectOptions): Promise<LdapConnection> {
    if (opts.security === 'ldaps') {
      const socket = await connectWithDeadline(
        () => tls.connect({ ...tlsOptions(opts.host, opts.ca), port: opts.port }),
        'secureConnect',
        opts.timeoutMs,
      );
      return new LdapConnection(socket, opts);
    }
    const plain = await connectWithDeadline(
      () => net.connect({ host: opts.host, port: opts.port }),
      'connect',
      opts.timeoutMs,
    );
    const conn = new LdapConnection(plain, opts);
    if (opts.security === 'starttls') {
      try {
        await conn.startTls();
      } catch (err) {
        conn.destroy();
        throw err;
      }
    }
    return conn;
  }

  private attach(socket: net.Socket): void {
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (err: Error) => {
      const code: LdapErrorCode = /certificate|self[- ]signed|TLS|SSL|altnames|hostname/i.test(err.message) ? 'tls' : 'connect';
      this.fail(new LdapError(code, `directory connection error: ${err.message}`));
    });
    socket.on('close', () => this.fail(new LdapError('closed', 'the directory closed the connection')));
  }

  private detach(socket: net.Socket): void {
    socket.removeAllListeners('data');
    socket.removeAllListeners('error');
    socket.removeAllListeners('close');
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      for (;;) {
        const el = readElement(this.buffer, 0, this.limits.maxMessageBytes);
        if (!el) {
          // Not a whole message yet; readElement already refused an oversized
          // header, and this caps the bytes we will hold while waiting.
          if (this.buffer.length > this.limits.maxMessageBytes) {
            throw new LdapError('too_large', 'a directory response exceeded the message size limit');
          }
          return;
        }
        this.buffer = this.buffer.subarray(el.byteLength);
        this.dispatch(decodeMessage(el), el.byteLength);
      }
    } catch (err) {
      const e = err instanceof LdapError ? err
        : err instanceof BerError ? new LdapError('protocol', `malformed directory response: ${err.message}`)
          : new LdapError('protocol', String((err as Error)?.message ?? err));
      this.fail(e);
    }
  }

  private dispatch(msg: LdapMessage, size: number): void {
    if (msg.messageId === 0) {
      // Unsolicited notification — the only one RFC 4511 defines is the Notice
      // of Disconnection. Either way the connection is finished.
      const reason = msg.type === 'extendedResponse' && msg.responseName === NOTICE_OF_DISCONNECTION_OID
        ? `the directory is disconnecting: ${msg.result.diagnosticMessage || 'no reason given'}`
        : 'an unsolicited message from the directory';
      throw new LdapError('closed', reason);
    }
    const p = this.pending;
    if (!p || msg.messageId !== p.messageId) {
      throw new LdapError('protocol', `a response for message ${msg.messageId}, which was not asked for`);
    }
    p.bytes += size;
    if (p.bytes > this.limits.maxResponseBytes) {
      throw new LdapError('too_large', 'the directory response exceeded the total size limit');
    }
    p.onMessage(msg, size);
  }

  private fail(err: Error): void {
    if (!this.closed) {
      this.closed = true;
      this.closeReason = err;
      this.socket.destroy();
    }
    const p = this.pending;
    if (p) {
      this.pending = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  /** Send one request and collect its response(s) until `onMessage` resolves. */
  private request<T>(
    encode: (messageId: number) => Buffer,
    onMessage: (msg: LdapMessage, done: (v: T) => void) => void,
  ): Promise<T> {
    if (this.closed) return Promise.reject(this.closeReason ?? new LdapError('closed', 'connection is closed'));
    if (this.pending) return Promise.reject(new LdapError('protocol', 'one operation at a time'));
    const messageId = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new LdapError('timeout', `the directory did not answer within ${this.opts.timeoutMs} ms`));
      }, this.opts.timeoutMs);
      timer.unref?.();
      const pending: Pending = {
        messageId,
        bytes: 0,
        reject,
        timer,
        onMessage: (msg) =>
          onMessage(msg, (v: T) => {
            clearTimeout(timer);
            if (this.pending === pending) this.pending = null;
            resolve(v);
          }),
      };
      this.pending = pending;
      this.socket.write(encode(messageId));
    });
  }

  /** Simple bind. Returns the server's result; the CALLER decides what success means. */
  bind(dn: string, password: string): Promise<LdapResult> {
    return this.request<LdapResult>(
      (id) => encodeBindRequest(id, dn, password),
      (msg, done) => {
        if (msg.type !== 'bindResponse') throw new LdapError('protocol', `expected a BindResponse, got ${msg.type}`);
        done(msg.result);
      },
    );
  }

  /** Search; entries are capped at maxEntries, references are counted but not followed. */
  search(params: SearchParams): Promise<{ entries: LdapEntry[]; references: number; result: LdapResult }> {
    const entries: LdapEntry[] = [];
    let references = 0;
    return this.request(
      (id) => encodeSearchRequest(id, params),
      (msg, done) => {
        if (msg.type === 'searchEntry') {
          entries.push(msg.entry);
          if (entries.length > this.limits.maxEntries) {
            throw new LdapError('too_large', `the search returned more than ${this.limits.maxEntries} entries`);
          }
        } else if (msg.type === 'searchReference') {
          references++;
          if (references > this.limits.maxEntries) {
            throw new LdapError('too_large', 'the search returned too many referrals');
          }
        } else if (msg.type === 'searchDone') {
          done({ entries, references, result: msg.result });
        } else {
          throw new LdapError('protocol', `unexpected ${msg.type} during a search`);
        }
      },
    );
  }

  /** RFC 4511 §4.14 / RFC 4513 §3: upgrade this plain connection to TLS. */
  private async startTls(): Promise<void> {
    const result = await this.request<LdapResult>(
      (id) => encodeStartTlsRequest(id),
      (msg, done) => {
        if (msg.type !== 'extendedResponse') throw new LdapError('protocol', `expected an ExtendedResponse, got ${msg.type}`);
        done(msg.result);
      },
    );
    if (result.resultCode !== RESULT.SUCCESS) {
      this.destroy();
      throw new LdapError('tls', `the directory refused StartTLS (result ${result.resultCode}${result.diagnosticMessage ? `: ${result.diagnosticMessage}` : ''})`);
    }
    if (this.closed) {
      // Bytes that followed the response in the same read were parsed as an
      // unsolicited message and already failed the connection.
      throw new LdapError('protocol', `StartTLS aborted: ${this.closeReason?.message ?? 'connection closed'}`);
    }
    if (this.buffer.length > 0) {
      // Anything after the StartTLS response arrived in CLEAR TEXT and would be
      // read as if it came over TLS. Refuse rather than parse it.
      this.destroy();
      throw new LdapError('protocol', 'the directory sent data between the StartTLS response and the TLS handshake');
    }
    const plain = this.socket;
    this.detach(plain);
    const secure = await connectWithDeadline(
      () => tls.connect({ ...tlsOptions(this.opts.host, this.opts.ca), socket: plain }),
      'secureConnect',
      this.opts.timeoutMs,
    ).catch((err) => {
      plain.destroy();
      throw err;
    });
    this.socket = secure;
    this.attach(secure);
  }

  /** Polite close: UnbindRequest (no response is defined), then end the stream. */
  async unbind(): Promise<void> {
    if (this.closed) return;
    try {
      this.socket.write(encodeUnbindRequest(this.nextId++));
    } catch {
      /* the connection is going away regardless */
    }
    this.closed = true;
    this.socket.end();
    const s = this.socket;
    setTimeout(() => s.destroy(), 1000).unref?.();
  }

  destroy(): void {
    if (!this.closed) {
      this.closed = true;
      this.socket.destroy();
    }
  }
}

/** Create a socket and wait for `event`, failing with a typed error on timeout or error. */
function connectWithDeadline<S extends net.Socket>(create: () => S, event: 'connect' | 'secureConnect', timeoutMs: number): Promise<S> {
  return new Promise<S>((resolve, reject) => {
    let socket: S;
    try {
      socket = create();
    } catch (err) {
      reject(new LdapError('connect', `cannot open a directory connection: ${(err as Error).message}`));
      return;
    }
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new LdapError('timeout', `no connection to the directory within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    const onError = (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      const network = ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN']
        .includes(String(err.code ?? ''));
      const tlsish = !network && (event === 'secureConnect' || /certificate|self[- ]signed|TLS|SSL|altnames|hostname/i.test(err.message));
      reject(new LdapError(tlsish ? 'tls' : 'connect', `directory connection failed: ${err.message}`));
    };
    socket.once('error', onError);
    socket.once(event, () => {
      clearTimeout(timer);
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}
