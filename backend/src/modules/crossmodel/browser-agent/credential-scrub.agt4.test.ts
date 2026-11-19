/**
 * AGT-4 — the credential scrubber (credential-scrub.ts).
 *
 * Pins: exact known values are replaced (longest first, so a value containing
 * another is not split), values shorter than MIN_SCRUB_LENGTH are left alone,
 * credential-shaped strings the run never saw are still caught by the shared
 * secret-shape scrubber, deep payloads are scrubbed without touching pixels,
 * and the masked username shows at most one character per part.
 */

import { CREDENTIAL_MASK, maskUsername, scrubCredentialText, scrubDeep, scrubKnownValues } from './credential-scrub';

describe('scrubKnownValues', () => {
  it('replaces every occurrence of every known value', () => {
    const out = scrubKnownValues('user jo.test@example.test typed hunter2-test, then hunter2-test again', ['hunter2-test', 'jo.test@example.test']);
    expect(out).toBe(`user ${CREDENTIAL_MASK} typed ${CREDENTIAL_MASK}, then ${CREDENTIAL_MASK} again`);
  });

  it('replaces the longest value first so a containing value is not split', () => {
    expect(scrubKnownValues('pw=hunter2-test-long', ['hunter2-test', 'hunter2-test-long'])).toBe(`pw=${CREDENTIAL_MASK}`);
  });

  it('treats values as literals (regex metacharacters are escaped)', () => {
    expect(scrubKnownValues('secret a.b*c(d) here', ['a.b*c(d)'])).toBe(`secret ${CREDENTIAL_MASK} here`);
    expect(scrubKnownValues('aXbYc', ['a.b'])).toBe('aXbYc');
  });

  it('leaves values shorter than four characters alone (they would carve up prose)', () => {
    expect(scrubKnownValues('abc def', ['abc'])).toBe('abc def');
  });
});

describe('scrubCredentialText', () => {
  it('also redacts credential-shaped strings the run never typed', () => {
    const out = scrubCredentialText('api key: sk-ant-api03-' + 'A'.repeat(90) + ' and hunter2-test', ['hunter2-test']);
    expect(out).not.toContain('hunter2-test');
    expect(out).not.toContain('A'.repeat(90));
  });
});

describe('scrubDeep', () => {
  it('scrubs nested strings and leaves screenshot base64 untouched', () => {
    const payload = { preview: 'Welcome jo.test@example.test', nested: { list: ['hunter2-test'] }, screenshotBase64: 'aHVudGVyMi10ZXN0' };
    const out = scrubDeep(payload, ['hunter2-test', 'jo.test@example.test']);
    expect(JSON.stringify(out)).not.toContain('hunter2-test');
    expect(JSON.stringify(out)).not.toContain('jo.test@example.test');
    expect(out.screenshotBase64).toBe('aHVudGVyMi10ZXN0');
    expect(payload.preview).toBe('Welcome jo.test@example.test'); // input not mutated
  });
});

describe('maskUsername', () => {
  it('masks an email to its first characters and TLD', () => {
    expect(maskUsername('jo.test@example.test')).toBe('j•••@e•••.test');
  });
  it('masks a plain username to its first character', () => {
    expect(maskUsername('jdoe')).toBe('j•••');
    expect(maskUsername('')).toBe('•••');
  });
});
