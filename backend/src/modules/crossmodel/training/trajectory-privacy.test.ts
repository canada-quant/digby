/**
 * ENG-17 — the privacy pass: secrets always scrubbed (texts AND tool
 * arguments, including credential-NAMED keys whatever their value looks like),
 * PII redaction only when the admin keeps it on, redact-before-clip, and the
 * pseudonyms. Every secret is generated at test time — no key-shaped literal.
 */

import crypto from 'crypto';
import { buildTrajectory } from './trajectory-builder';
import {
  EMAIL_MASK, PHONE_MASK, SCRUB_MARGIN, newRedactionCounter, pseudonym, redactPii, scrubAndCap, scrubArgs, scrubTrainingText,
} from './trajectory-privacy';
import { chatRun, codingRunWithEvents } from './__fixtures__/runs';

const hex = (n: number) => crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
const githubToken = () => `ghp_${hex(36)}`;
const openAiStyleKey = () => `sk-${hex(48)}`;
const jwt = () => `eyJ${hex(20)}.${hex(30)}.${hex(30)}`;

describe('secrets — always', () => {
  it('scrubs scanner-known keys, bearer headers, JWTs, URL credentials in free text and counts them', () => {
    const gh = githubToken();
    const sk = openAiStyleKey();
    const token = jwt();
    const urlPass = hex(12);
    const counter = newRedactionCounter();
    const out = scrubTrainingText(`push with ${gh}; key ${sk}; Authorization: Bearer ${token}; clone https://bot:${urlPass}@git.example.invalid/r.git`, { pii: false }, counter);
    for (const s of [gh, sk, token, urlPass]) expect(out).not.toContain(s);
    expect(counter.secrets).toBeGreaterThanOrEqual(4);
  });

  it('credential-NAMED argument keys are redacted whatever the value looks like; store_secret values too; other args are scrubbed as text', () => {
    const weak = hex(6);
    const gh = githubToken();
    const counter = newRedactionCounter();
    const out = scrubArgs('run_command', { command: `echo ${gh}`, password: weak, nested: { api_key: weak, client_secret: weak, page_size: 50 }, max_tokens: 100, list: [{ token: weak }] }, { pii: false }, counter) as any;
    expect(out.password).toBe('[redacted]');
    expect(out.nested).toEqual({ api_key: '[redacted]', client_secret: '[redacted]', page_size: 50 });
    expect(out.list[0].token).toBe('[redacted]');
    expect(out.max_tokens).toBe(100);
    expect(out.command).not.toContain(gh);
    expect(scrubArgs('store_secret', { envKey: 'MY_KEY', value: weak }, { pii: false }) as any).toEqual({ envKey: 'MY_KEY', value: '[redacted]' });
    expect(counter.secrets).toBeGreaterThanOrEqual(5);
  });

  it('redact-before-clip: a key straddling the cut is matched whole, never half-kept before the marker', () => {
    const gh = githubToken();
    const cap = 1_000;
    const text = `${'a '.repeat((cap - 10) / 2)}${gh} ${'b '.repeat(2_000)}`;
    const r = scrubAndCap(text, cap, { pii: false });
    expect(r.text).not.toContain(gh.slice(4, 14));
    expect(r.truncated).toEqual({ originalChars: text.length });
    expect(r.text).toContain('…[digby:truncated');
    // A short text is untouched apart from scrubbing.
    expect(scrubAndCap('hello', cap, { pii: false })).toEqual({ text: 'hello' });
    expect(SCRUB_MARGIN).toBeGreaterThan(40);
  });

  it('a built trajectory never carries the run\'s secrets — texts, results, arguments', () => {
    const secret = githubToken();
    const password = hex(10);
    for (const src of [codingRunWithEvents({ secret, password }), chatRun({ secret })]) {
      const r = buildTrajectory(src, { piiRedaction: false, includeSystemPrompt: true, toolResultMaxChars: 8_000, textMaxChars: 32_000, argsMaxChars: 8_000 });
      const json = JSON.stringify(r.line);
      expect(json).not.toContain(secret);
      expect(json).not.toContain(password);
      expect(r.line!.redaction.secrets).toBeGreaterThan(0);
    }
  });
});

describe('PII — when the admin keeps it on', () => {
  it('masks e-mails and phone numbers when on; leaves them when off', () => {
    const src = chatRun({ secret: githubToken(), email: 'jane.doe@example.org', phone: '+44 20 7946 0958' });
    const on = buildTrajectory(src, { piiRedaction: true, includeSystemPrompt: false, toolResultMaxChars: 8_000, textMaxChars: 32_000, argsMaxChars: 8_000 }).line!;
    const off = buildTrajectory(src, { piiRedaction: false, includeSystemPrompt: false, toolResultMaxChars: 8_000, textMaxChars: 32_000, argsMaxChars: 8_000 }).line!;
    expect(JSON.stringify(on)).not.toContain('jane.doe@example.org');
    expect(JSON.stringify(on)).not.toContain('7946 0958');
    expect(JSON.stringify(on)).toContain(EMAIL_MASK);
    expect(JSON.stringify(on)).toContain(PHONE_MASK);
    expect(on.redaction).toMatchObject({ piiRedaction: true });
    expect(on.redaction.pii).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(off)).toContain('jane.doe@example.org');
    expect(JSON.stringify(off)).toContain('+44 20 7946 0958');
    expect(off.redaction).toMatchObject({ piiRedaction: false, pii: 0 });
  });

  it('phone shapes match; dates, times, versions, IPs, shas, ids and plain numbers do not', () => {
    for (const p of ['+1 415 555 0134', '(415) 555-0134', '415-555-0134', '+44 20 7946 0958', '020 7946 0958']) expect(redactPii(`call ${p} now`)).toBe(`call ${PHONE_MASK} now`);
    for (const s of ['on 2026-11-20 at 10:30:00', 'v1.24.3', '192.168.100.200', 'sha 3f2c9ab1d4e5', 'order 12345678', 'port 8080 and 4318', 'id 7d2e-91aa-44c1', 'took 1 234 ms', 'version 2024.10.01']) {
      expect(redactPii(s)).toBe(s);
    }
  });
});

describe('pseudonyms', () => {
  it('stable per instance secret, different across instances and prefixes, never the raw id', () => {
    const id = 'aaaaaaaa-1111-4111-8111-000000000001';
    expect(pseudonym('u', id, { JWT_SECRET: 'a' })).toBe(pseudonym('u', id, { JWT_SECRET: 'a' }));
    expect(pseudonym('u', id, { JWT_SECRET: 'a' })).not.toBe(pseudonym('u', id, { JWT_SECRET: 'b' }));
    expect(pseudonym('u', id, { JWT_SECRET: 'a' }).slice(2)).not.toBe(pseudonym('s', id, { JWT_SECRET: 'a' }).slice(2));
    expect(pseudonym('u', id, { JWT_SECRET: 'a' })).not.toContain(id.slice(0, 8));
  });
});
