import { Duplex } from 'stream';
import { emailInboundConfig, INBOUND_EMAIL_MAX_BYTES, parseInboundEmail } from './email';
import {
  IMAP_COMMAND_TIMEOUT_MS,
  imapQuote,
  imapWatermarkKey,
  parseExamineResponse,
  parseFetchSize,
  parseSearchUids,
  pollImapMailbox,
  type ImapConfig,
  type ImapWatermark,
  type ImapWatermarkStore,
} from './email-imap';

class MockImapSocket extends Duplex {
  sent: string[] = [];
  constructor(private readonly handler: (tag: string, cmd: string, push: (b: Buffer | string) => void) => void) {
    super();
    setImmediate(() => this.push('* OK Gimap ready for requests\r\n'));
  }
  _read(): void { /* driven by push */ }
  _write(chunk: Buffer | string, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    const text = chunk.toString('utf8');
    this.sent.push(text);
    for (const line of text.split('\r\n').filter(Boolean)) {
      const sp = line.indexOf(' ');
      const tag = line.slice(0, sp);
      const cmd = line.slice(sp + 1);
      setImmediate(() => this.handler(tag, cmd, (b) => this.push(b)));
    }
    cb();
  }
}

function memStore(initial?: ImapWatermark): { store: ImapWatermarkStore; map: Map<string, ImapWatermark> } {
  const map = new Map<string, ImapWatermark>();
  if (initial) map.set('init', initial);
  return {
    map,
    store: {
      async get(k) { return map.get(k) ?? null; },
      async set(k, v) { map.set(k, v); },
    },
  };
}

const CFG: ImapConfig = {
  host: 'imap.gmail.com',
  port: 993,
  user: 'digby@digby.example.test',
  pass: 'app-pass-1234',
  mailbox: 'INBOX',
};

describe('emailInboundConfig (IMAP + webhook)', () => {
  it('stays unconfigured when neither secret nor IMAP host is set', () => {
    const c = emailInboundConfig({});
    expect(c.imapConfigured).toBe(false);
    expect(c.imap).toBeNull();
    expect(c.missing).toEqual(['INBOUND_EMAIL_SECRET']);
  });

  it('activates IMAP using DIGBY_SMTP_USER/PASS when DIGBY_IMAP_HOST is set', () => {
    const c = emailInboundConfig({
      DIGBY_IMAP_HOST: 'imap.gmail.com',
      DIGBY_SMTP_USER: 'digby@digby.example.test',
      DIGBY_SMTP_PASS: 'app-pass',
    });
    expect(c.imapConfigured).toBe(true);
    expect(c.missing).toEqual([]);
    expect(c.imap).toEqual({
      host: 'imap.gmail.com',
      port: 993,
      user: 'digby@digby.example.test',
      pass: 'app-pass',
      mailbox: 'INBOX',
    });
  });

  it('reports missing SMTP creds if DIGBY_IMAP_HOST is set without credentials', () => {
    const c = emailInboundConfig({ DIGBY_IMAP_HOST: 'imap.gmail.com' });
    expect(c.imapConfigured).toBe(false);
    expect(c.missing).toEqual(['DIGBY_SMTP_USER', 'DIGBY_SMTP_PASS']);
  });
});

describe('email-imap helpers', () => {
  it('uses a 30s IMAP command/LOGIN timeout to absorb Gmail LOGIN latency tails', () => {
    expect(IMAP_COMMAND_TIMEOUT_MS).toBe(30_000);
  });

  it('escapes quotes and backslashes and rejects CR/LF', () => {
    expect(imapQuote('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(() => imapQuote('bad\r\nLOGIN')).toThrow(/control characters/);
  });

  it('parses EXAMINE UIDVALIDITY/UIDNEXT, SEARCH UIDs, and RFC822.SIZE', () => {
    expect(parseExamineResponse([
      '* OK [UIDVALIDITY 777] UIDs valid',
      '* OK [UIDNEXT 42] Predicted next UID',
    ])).toEqual({ uidValidity: 777, uidNext: 42 });
    expect(parseSearchUids(['* SEARCH 40 41 42 43'], 41)).toEqual([42, 43]);
    expect(parseFetchSize(['* 5 FETCH (UID 42 RFC822.SIZE 12345)'])).toBe(12345);
  });
});

describe('pollImapMailbox', () => {
  it('initializes watermark to UIDNEXT - 1 on first boot without replaying old mail', async () => {
    const { store, map } = memStore();
    const received: Buffer[] = [];
    const res = await pollImapMailbox({
      config: CFG,
      store,
      connect: async () => new MockImapSocket((tag, cmd, push) => {
        if (cmd.startsWith('LOGIN')) push(`${tag} OK logged in\r\n`);
        else if (cmd.startsWith('EXAMINE')) push(`* OK [UIDVALIDITY 500]\r\n* OK [UIDNEXT 101]\r\n${tag} OK [READ-ONLY] done\r\n`);
        else if (cmd === 'LOGOUT') push(`* BYE\r\n${tag} OK bye\r\n`);
      }),
      onRawMessage: async (raw) => { received.push(raw); return 'processed'; },
    });
    expect(res).toMatchObject({ status: 'init', uidValidity: 500, lastUid: 100, checked: 0, processed: 0 });
    expect(received).toHaveLength(0);
    expect(map.get(imapWatermarkKey(CFG))).toEqual({ uidValidity: 500, lastUid: 100 });
  });

  it('fetches new multi-byte UTF-8 RFC822 literals byte-accurately, skips oversized mail, and advances watermark', async () => {
    const { store, map } = memStore();
    const key = imapWatermarkKey(CFG);
    map.set(key, { uidValidity: 500, lastUid: 100 });

    const body101 = Buffer.from(
      'From: Alice <alice@example.com>\r\nSubject: Café résumé\r\nMessage-ID: <m101@example.com>\r\n\r\nBonjour Café — check calendar',
      'utf8',
    );
    const seen: Array<{ uid: number; text: string }> = [];

    const res = await pollImapMailbox({
      config: CFG,
      store,
      connect: async () => new MockImapSocket((tag, cmd, push) => {
        if (cmd.startsWith('LOGIN')) push(`${tag} OK\r\n`);
        else if (cmd.startsWith('EXAMINE')) push(`* OK [UIDVALIDITY 500]\r\n* OK [UIDNEXT 103]\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('UID SEARCH')) push(`* SEARCH 100 101 102\r\n${tag} OK\r\n`);
        else if (cmd === 'UID FETCH 101 (RFC822.SIZE)') push(`* 1 FETCH (UID 101 RFC822.SIZE ${body101.length})\r\n${tag} OK\r\n`);
        else if (cmd === 'UID FETCH 101 (BODY.PEEK[])') {
          // Split literal across multiple chunks to verify binary reassembly
          const head = Buffer.from(`* 1 FETCH (UID 101 BODY[] {${body101.length}}\r\n`, 'utf8');
          const mid = Math.floor(body101.length / 2);
          push(Buffer.concat([head, body101.subarray(0, mid)]));
          setImmediate(() => push(Buffer.concat([body101.subarray(mid), Buffer.from(`)\r\n${tag} OK\r\n`, 'utf8')])));
        } else if (cmd === 'UID FETCH 102 (RFC822.SIZE)') {
          push(`* 2 FETCH (UID 102 RFC822.SIZE ${INBOUND_EMAIL_MAX_BYTES + 1})\r\n${tag} OK\r\n`);
        } else if (cmd === 'LOGOUT') push(`* BYE\r\n${tag} OK\r\n`);
      }),
      onRawMessage: async (raw, uid) => {
        seen.push({ uid, text: raw.toString('utf8') });
        return 'processed';
      },
    });

    expect(res).toMatchObject({ status: 'ok', lastUid: 102, checked: 2, processed: 1, oversized: 1 });
    expect(seen).toEqual([{ uid: 101, text: body101.toString('utf8') }]);
    expect(map.get(key)).toEqual({ uidValidity: 500, lastUid: 102 });
  });

  it('preserves watermark before a failing message so the next tick retries it', async () => {
    const { store, map } = memStore();
    const key = imapWatermarkKey(CFG);
    map.set(key, { uidValidity: 500, lastUid: 10 });
    const msg = Buffer.from('From: bob@example.com\r\nSubject: Hi\r\n\r\nHello', 'utf8');

    const res = await pollImapMailbox({
      config: CFG,
      store,
      connect: async () => new MockImapSocket((tag, cmd, push) => {
        if (cmd.startsWith('LOGIN')) push(`${tag} OK\r\n`);
        else if (cmd.startsWith('EXAMINE')) push(`* OK [UIDVALIDITY 500]\r\n* OK [UIDNEXT 13]\r\n${tag} OK\r\n`);
        else if (cmd.startsWith('UID SEARCH')) push(`* SEARCH 11 12\r\n${tag} OK\r\n`);
        else if (cmd.includes('RFC822.SIZE')) push(`* 1 FETCH (RFC822.SIZE ${msg.length})\r\n${tag} OK\r\n`);
        else if (cmd.includes('BODY.PEEK[]')) push(Buffer.concat([Buffer.from(`* 1 FETCH (BODY[] {${msg.length}}\r\n`), msg, Buffer.from(`)\r\n${tag} OK\r\n`)]));
        else if (cmd === 'LOGOUT') push(`* BYE\r\n${tag} OK\r\n`);
      }),
      onRawMessage: async (_raw, uid) => {
        if (uid === 12) throw new Error('db transient');
        return 'processed';
      },
    });

    expect(res.lastUid).toBe(11);
    expect(res.processed).toBe(1);
    expect(res.stoppedOnError).toContain('db transient');
    expect(map.get(key)).toEqual({ uidValidity: 500, lastUid: 11 });
  });
});

describe('IMAP sender authentication (Authentication-Results anti-spoofing)', () => {
  const baseOpts = {
    allowedSenders: [] as string[],
    ownAddresses: ['digby@digby.example.test'],
    requireAuthResults: true,
    trustedAuthServers: ['mx.google.com'],
  };

  it('fails closed when INBOUND_EMAIL_TRUSTED_AUTH_SERVERS is unset even if an attacker supplies a forged topmost Authentication-Results header', () => {
    const raw = Buffer.from(
      [
        'Authentication-Results: x.invalid; dkim=pass header.d=example.com; dmarc=pass header.from=example.com',
        'From: Owner <owner@example.com>',
        'Subject: pair 123456',
        'Message-ID: <spoof-empty-trust@attacker.test>',
        '',
        'Forged Authentication-Results with empty trust list',
      ].join('\r\n'),
      'utf8',
    );
    const res = parseInboundEmail(raw, {
      allowedSenders: [],
      ownAddresses: ['digby@digby.example.test'],
      requireAuthResults: true,
      trustedAuthServers: [],
    });
    expect(res.kind).toBe('ignore');
    if (res.kind === 'ignore') expect(res.why).toContain('no trusted authserv-id configured');
  });

  it('rejects a spoofed From header with no Authentication-Results header', () => {
    const raw = Buffer.from(
      'From: Owner <owner@example.com>\r\nSubject: Wire transfer\r\nMessage-ID: <spoof-1@attacker.test>\r\n\r\nDo it now',
      'utf8',
    );
    const res = parseInboundEmail(raw, baseOpts);
    expect(res.kind).toBe('ignore');
    if (res.kind === 'ignore') expect(res.why).toContain('unauthenticated sender');
  });

  it('rejects dmarc=fail even when a spoofed lower Authentication-Results header claims pass', () => {
    const raw = Buffer.from(
      [
        'Authentication-Results: mx.google.com; dmarc=fail (p=NONE) header.from=example.com',
        'Authentication-Results: forged.attacker.test; dmarc=pass header.from=example.com; dkim=pass header.d=example.com',
        'From: Owner <owner@example.com>',
        'Subject: pair 123456',
        'Message-ID: <spoof-2@attacker.test>',
        '',
        'Spoofed body',
      ].join('\r\n'),
      'utf8',
    );
    const res = parseInboundEmail(raw, baseOpts);
    expect(res.kind).toBe('ignore');
    if (res.kind === 'ignore') expect(res.why).toContain('dmarc failed');
  });

  it('rejects misaligned dkim=pass signed by an attacker domain for a spoofed From domain', () => {
    const raw = Buffer.from(
      [
        'Authentication-Results: mx.google.com; dkim=pass header.d=attacker.test; spf=pass smtp.mailfrom=bounce@attacker.test',
        'From: Owner <owner@victim.example.com>',
        'Subject: Urgent',
        'Message-ID: <spoof-3@attacker.test>',
        '',
        'Forged From with attacker DKIM',
      ].join('\r\n'),
      'utf8',
    );
    const res = parseInboundEmail(raw, baseOpts);
    expect(res.kind).toBe('ignore');
    if (res.kind === 'ignore') expect(res.why).toContain('no aligned dmarc/dkim/spf pass');
  });

  it('enforces trustedAuthServers when configured and accepts aligned DKIM/DMARC pass from trusted MTA', () => {
    const raw = Buffer.from(
      [
        'Authentication-Results: mx.google.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com',
        'From: Alice <alice@example.com>',
        'Subject: Morning check',
        'Message-ID: <legit-1@example.com>',
        '',
        'Please summarize my inbox',
      ].join('\r\n'),
      'utf8',
    );
    const rejected = parseInboundEmail(raw, { ...baseOpts, trustedAuthServers: ['mail.internal.example'] });
    expect(rejected.kind).toBe('ignore');

    const accepted = parseInboundEmail(raw, { ...baseOpts, trustedAuthServers: ['mx.google.com'] });
    expect(accepted.kind).toBe('message');
    if (accepted.kind === 'message') {
      expect(accepted.message.externalUserId).toBe('alice@example.com');
    }
  });
});
