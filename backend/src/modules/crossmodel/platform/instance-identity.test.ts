/**
 * instance-identity — the "who/where is this instance" leaf.
 *
 * Pins both halves of the contract:
 *  1. CONFIGURED ⇒ the instance's own value: FRONTEND_URL's first entry (the
 *     rule every replaced call site used), then SELFHOST_PUBLIC_URL, and a
 *     commit identity derived from that host.
 *  2. UNCONFIGURED / INVALID ⇒ a neutral local default — never another
 *     party's origin or address.
 */
import {
  DEFAULT_GIT_AUTHOR_NAME,
  DEFAULT_PUBLIC_BASE_URL,
  gitIdentity,
  gitIdentityArgs,
  isSelfHosted,
  publicBaseUrl,
  publicHost,
} from './instance-identity';

const VENDOR = /digby\.ai/i;

describe('publicBaseUrl', () => {
  it('unset ⇒ the self-host compose default origin', () => {
    expect(DEFAULT_PUBLIC_BASE_URL).toBe('http://localhost:8080');
    expect(publicBaseUrl({})).toBe(DEFAULT_PUBLIC_BASE_URL);
    expect(publicBaseUrl({})).not.toMatch(VENDOR);
  });

  it("uses FRONTEND_URL's FIRST entry, trailing slash stripped (the rule every replaced call site used)", () => {
    expect(publicBaseUrl({ FRONTEND_URL: 'https://ai.acme.example,http://10.0.0.1:8247,http://localhost:8247' }))
      .toBe('https://ai.acme.example');
    expect(publicBaseUrl({ FRONTEND_URL: 'https://ai.acme.example/' })).toBe('https://ai.acme.example');
    expect(publicBaseUrl({ FRONTEND_URL: '  https://ai.acme.example  ' })).toBe('https://ai.acme.example');
  });

  it('FRONTEND_URL wins over SELFHOST_PUBLIC_URL; an instance that sets only the latter still resolves', () => {
    expect(publicBaseUrl({ FRONTEND_URL: 'https://a.example', SELFHOST_PUBLIC_URL: 'https://b.example' })).toBe('https://a.example');
    expect(publicBaseUrl({ SELFHOST_PUBLIC_URL: 'http://192.168.1.9:8080/' })).toBe('http://192.168.1.9:8080');
  });

  it('rejects a non-http scheme rather than emitting it', () => {
    // A `javascript:`/`data:` base must never reach a redirect or a link.
    expect(publicBaseUrl({ FRONTEND_URL: 'javascript:alert(1)' })).toBe(DEFAULT_PUBLIC_BASE_URL);
    expect(publicBaseUrl({ FRONTEND_URL: 'ftp://x.example' })).toBe(DEFAULT_PUBLIC_BASE_URL);
  });

  it('an invalid value falls through to the next candidate', () => {
    expect(publicBaseUrl({ FRONTEND_URL: 'nonsense', SELFHOST_PUBLIC_URL: 'https://good.example' }))
      .toBe('https://good.example');
  });

  it('falls back on an over-long value instead of building a broken link', () => {
    expect(publicBaseUrl({ FRONTEND_URL: `https://x.example/${'a'.repeat(400)}` })).toBe(DEFAULT_PUBLIC_BASE_URL);
  });
});

describe('publicHost', () => {
  it("the configured host, lowercased, PORT STRIPPED (an address domain never carries host:port)", () => {
    expect(publicHost({ FRONTEND_URL: 'https://AI.Acme.example' })).toBe('ai.acme.example');
    expect(publicHost({ SELFHOST_PUBLIC_URL: 'https://ai.acme.example:8443' })).toBe('ai.acme.example');
  });

  it('the local default when nothing is configured', () => {
    expect(publicHost({})).toBe('localhost');
  });
});

describe('gitIdentity — agent commits are attributed to THIS instance', () => {
  it('derives noreply@<instance-host> from the public origin', () => {
    expect(gitIdentity({ FRONTEND_URL: 'https://ai.acme.example,http://localhost:8247' }))
      .toEqual({ name: DEFAULT_GIT_AUTHOR_NAME, email: 'noreply@ai.acme.example' });
    expect(gitIdentity({ SELFHOST_PUBLIC_URL: 'http://192.168.1.9:8080' }).email).toBe('noreply@192.168.1.9');
  });

  it('unconfigured ⇒ noreply@localhost — never a vendor address', () => {
    const id = gitIdentity({});
    expect(id).toEqual({ name: 'Digby', email: 'noreply@localhost' });
    expect(id.email).not.toMatch(VENDOR);
  });

  it('a host that is not a valid address domain falls back to localhost', () => {
    expect(gitIdentity({ FRONTEND_URL: 'http://[::1]:8080' }).email).toBe('noreply@localhost');
  });

  it('never carries whitespace or a newline into git -c', () => {
    const { email } = gitIdentity({ FRONTEND_URL: 'https://a.example\nX-Evil: 1' });
    expect(email).not.toMatch(/\s/);
  });

  it('gitIdentityArgs always pairs name+email (a half-applied identity is worse than none)', () => {
    expect(gitIdentityArgs({ FRONTEND_URL: 'https://ai.acme.example' }))
      .toEqual(['-c', 'user.name=Digby', '-c', 'user.email=noreply@ai.acme.example']);
    expect(gitIdentityArgs({})).toEqual(['-c', 'user.name=Digby', '-c', 'user.email=noreply@localhost']);
  });
});

describe('isSelfHosted — mirrors instance-targets', () => {
  it('unset / empty / prod are production', () => {
    for (const v of [undefined, '', 'prod', 'PROD']) {
      expect(isSelfHosted({ DIGBY_INSTANCE: v })).toBe(false);
    }
  });

  it('anything else is non-production', () => {
    for (const v of ['selfhost', 'edge', 'staging']) expect(isSelfHosted({ DIGBY_INSTANCE: v })).toBe(true);
  });
});
