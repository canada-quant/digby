import { describe, expect, it } from 'vitest';
import { isOriginlessSelfHost, selfHostBaseOrigin, selfHostRequestOrigin } from './origin';
import { legalOperator } from './legal';

const hdrs = (map: Record<string, string>) => ({
  get: (k: string) => map[k.toLowerCase()] ?? null,
});

describe('isOriginlessSelfHost', () => {
  it('returns false when not self-hosted or when a real origin is configured', () => {
    expect(isOriginlessSelfHost({})).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'prod' })).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', NEXT_PUBLIC_SITE_URL: 'https://acme.example' })).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'https://acme.example' })).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', FRONTEND_URL: 'https://a.example,https://b.example' })).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'http://127.0.0.1:8080' })).toBe(false);
  });

  it('returns true on self-hosted builds without a configured non-placeholder origin', () => {
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost' })).toBe(true);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: '  ' })).toBe(true);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'SELFHOST' })).toBe(true);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'http://localhost:8080' })).toBe(true);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', NEXT_PUBLIC_SITE_URL: 'HTTP://LOCALHOST:8080/' })).toBe(true);
  });
});

describe('selfHostBaseOrigin / selfHostRequestOrigin', () => {
  const SH = { DIGBY_INSTANCE: 'selfhost' };

  it('prefers an explicit configured origin over request headers', () => {
    expect(
      selfHostBaseOrigin(hdrs({ host: 'proxied.example' }), {
        DIGBY_INSTANCE: 'selfhost',
        SELFHOST_PUBLIC_URL: 'https://acme.example',
      }),
    ).toBe('https://acme.example');
  });

  it('uses request headers on an originless self-host and ignores malformed x-forwarded-host', () => {
    expect(
      selfHostBaseOrigin(hdrs({ host: 'acme.example', 'x-forwarded-proto': 'https' }), {
        DIGBY_INSTANCE: 'selfhost',
        SELFHOST_PUBLIC_URL: 'http://localhost:8080',
      }),
    ).toBe('https://acme.example');
    expect(selfHostBaseOrigin(hdrs({ host: 'acme.example', 'x-forwarded-host': 'bad host' }), SH)).toBe(
      'http://acme.example',
    );
    expect(selfHostRequestOrigin(hdrs({ host: 'acme.example' }), {})).toBeNull();
  });
});

describe('legalOperator self-host decoupling', () => {
  it('omits operator email and uses neutral wording when self-hosted with no brand configured', () => {
    const op = legalOperator({ DIGBY_INSTANCE: 'selfhost' });
    expect(op.isSelfHosted).toBe(true);
    expect(op.contactEmail).toBeNull();
    expect(op.operatorSentence()).toContain('not by Digby');
    expect(op.termsSentence()).toContain('not by Digby');
  });

  it('honors configured operator brand, host, and contact email on self-host', () => {
    const op = legalOperator({
      DIGBY_INSTANCE: 'selfhost',
      DIGBY_BRAND_NAME: 'Acme AI',
      SELFHOST_PUBLIC_URL: 'https://ai.acme.example',
      DIGBY_OPERATOR_CONTACT_EMAIL: 'privacy@acme.example',
    });
    expect(op.operatorName).toBe('Acme AI');
    expect(op.host).toBe('ai.acme.example');
    expect(op.contactEmail).toBe('privacy@acme.example');
    expect(op.operatorSentence()).toContain('Acme AI');
    expect(op.operatorSentence()).toContain('ai.acme.example');
  });
});
