import {
  extractEmailAddresses,
  isPlatformSystemMailbox,
  platformSystemMailboxAddresses,
} from './system-mailbox';

describe('system-mailbox helper', () => {
  it('extracts lowercase unique addresses from bare and RFC 5322 formatted headers', () => {
    expect(extractEmailAddresses('Digby AI <Digby@Example.Test>')).toEqual(['digby@example.test']);
    expect(extractEmailAddresses('"Ops" <bot@example.test>, BOT@example.test')).toEqual(['bot@example.test']);
    expect(extractEmailAddresses('')).toEqual([]);
    expect(extractEmailAddresses(null)).toEqual([]);
  });

  it('derives system mailbox set strictly from DIGBY_SMTP_USER, DIGBY_SMTP_FROM, and DIGBY_IMAP_USER', () => {
    const empty = platformSystemMailboxAddresses({});
    expect(empty.size).toBe(0);
    expect(isPlatformSystemMailbox('bot@example.test', {})).toBe(false);

    const env = {
      DIGBY_SMTP_USER: 'mailer@example.test',
      DIGBY_SMTP_FROM: 'Digby Bot <noreply-bot@example.test>',
      DIGBY_IMAP_USER: 'inbound@example.test',
    } as NodeJS.ProcessEnv;

    const addrs = platformSystemMailboxAddresses(env);
    expect([...addrs].sort()).toEqual([
      'inbound@example.test',
      'mailer@example.test',
      'noreply-bot@example.test',
    ]);
    expect(isPlatformSystemMailbox('MAILER@EXAMPLE.TEST', env)).toBe(true);
    expect(isPlatformSystemMailbox('Digby <noreply-bot@example.test>', env)).toBe(true);
    expect(isPlatformSystemMailbox('inbound@example.test', env)).toBe(true);
    expect(isPlatformSystemMailbox('alice@example.test', env)).toBe(false);
  });
});
