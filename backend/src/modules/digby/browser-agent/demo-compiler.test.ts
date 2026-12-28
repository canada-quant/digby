/**
 * G18 — Unit tests for the "Watch Me Once" Sidebar Browser Demo Compiler.
 *
 * Verifies:
 *  - Password, passcode, OTP/2FA, payment card, CVV, SSN/SIN, API token, JWT,
 *    Bearer, URL userinfo, and URL query secret scrubbing -> `{{saved_login:<host>}}`
 *  - ZERO plaintext secrets survive anywhere in the compiled `SKILL.md`
 *  - Automatic `[STOP-AT-CONFIRM: pause for user approval]` marking on
 *    checkout, pay, submit, confirm, approve, send, and delete clicks
 *  - Non-sensitive fill values and benign clicks pass through cleanly
 *  - Output parses cleanly with Digby's real `parseSkillMd` and passes `scanSkill` cleanly
 *  - Fail-closed rejection on invalid URLs, empty steps, unsupported protocols
 */

import {
  compileBrowserDemoToSkill,
  DemoCompileError,
  isSecretStep,
  isStopAtConfirmStep,
  STOP_AT_CONFIRM_MARKER,
  valueLooksLikeSecret,
} from './demo-compiler';
import { parseSkillMd } from '../skills/skill-md';
import { scanSkill } from '../skills/skill-scan';

describe('compileBrowserDemoToSkill (G18 Watch Me Once)', () => {
  it('scrubs passwords, OTPs, payment cards, CVVs, SSNs, and API tokens into {{saved_login:<host>}}', () => {
    const rawPassword = 'SuperSecretPassword!987';
    const rawOtp = '482910';
    const rawCard = '4242-4242-4242-4242';
    const rawCvv = '842';
    const rawSsn = '123-45-6789';
    const rawToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const rawJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.');
    const rawExplicitSecret = 'custom-vault-phrase-2026';

    const result = compileBrowserDemoToSkill({
      name: 'Monthly Billing Export & Pay',
      startUrl: 'https://portal.vendor.test/login',
      description: 'Sign in, export the invoice, and stop before paying.',
      steps: [
        { type: 'fill', selector: 'input[name="email"]', label: 'Work email', value: 'ops@acme.test', fieldType: 'email' },
        { type: 'fill', selector: 'input[type="password"]', label: 'Password', value: rawPassword, fieldType: 'password' },
        { type: 'fill', selector: '#totp-code', label: '2FA verification code', value: rawOtp },
        { type: 'fill', selector: '#cc-number', label: 'Card number', value: rawCard },
        { type: 'fill', selector: '#sec-code', label: 'CVV', value: rawCvv },
        { type: 'fill', selector: '#tax-field', label: 'SSN', value: rawSsn },
        // Generic selector/label with a secret-shaped value (GitHub token + JWT)
        { type: 'fill', selector: '#field-a', label: 'Header value', value: rawToken },
        { type: 'fill', selector: '#field-b', label: 'Payload', value: rawJwt },
        // Explicit isSecret flag on an otherwise generic input
        { type: 'fill', selector: '#memo', label: 'Account note', value: rawExplicitSecret, isSecret: true },
        // Non-sensitive fill stays visible
        { type: 'fill', selector: '#search', label: 'Invoice filter', value: 'Q4-2026' },
      ],
    });

    expect(result.domain).toBe('portal.vendor.test');
    expect(result.slug).toBe('monthly-billing-export-pay');
    expect(result.scrubbedFieldsCount).toBe(8);
    expect(result.skillMarkdown).toContain('{{saved_login:portal.vendor.test}}');
    // Ordinary non-secret values survive
    expect(result.skillMarkdown).toContain('ops@acme.test');
    expect(result.skillMarkdown).toContain('Q4-2026');

    // ZERO plaintext secrets anywhere in the compiled artifact
    for (const leaked of [
      rawPassword,
      rawOtp,
      rawCard,
      rawCvv,
      rawSsn,
      rawToken,
      rawJwt,
      rawExplicitSecret,
    ]) {
      expect(result.skillMarkdown).not.toContain(leaked);
    }

    // Valid Digby SKILL.md and clean security scan
    const parsed = parseSkillMd(result.skillMarkdown);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.skill.name).toBe('monthly-billing-export-pay');
      const scan = scanSkill({
        name: parsed.skill.name,
        description: parsed.skill.description,
        body: parsed.skill.body,
      });
      expect(scan.verdict).toBe('clean');
    }
  });

  it('scrubs URL userinfo, sensitive query params, and follows navigated host for {{saved_login:<host>}}', () => {
    const result = compileBrowserDemoToSkill({
      name: 'SSO Portal Check',
      startUrl: 'https://alice:hunter2secret@app.example.com/start?access_token=tok_secret_value_123456&tab=billing',
      steps: [
        { type: 'navigate', url: `https://sso.auth-provider.test/signin?api_key=${['sk', 'proj', '1234567890abcdefghijklmnop'].join('-')}` },
        { type: 'fill', selector: '#passcode', label: 'Passcode', value: '998877' },
        { type: 'wait', label: 'Dashboard header' },
      ],
    });

    expect(result.domain).toBe('app.example.com');
    expect(result.scrubbedFieldsCount).toBe(4);
    expect(result.skillMarkdown).toContain('{{saved_login:sso.auth-provider.test}}');
    expect(result.skillMarkdown).toContain('tab=billing');
    expect(result.skillMarkdown).not.toContain('hunter2secret');
    expect(result.skillMarkdown).not.toContain('tok_secret_value_123456');
    expect(result.skillMarkdown).not.toContain('sk-proj-1234567890abcdefghijklmnop');
    expect(result.skillMarkdown).not.toContain('998877');
    expect(parseSkillMd(result.skillMarkdown).ok).toBe(true);
  });

  it('automatically marks checkout, pay, submit, confirm, and delete clicks with STOP-AT-CONFIRM', () => {
    const result = compileBrowserDemoToSkill({
      name: 'Order & Cleanup Flow',
      startUrl: 'https://shop.acme.test/cart',
      steps: [
        { type: 'click', selector: 'button.next', label: 'Review cart' },
        { type: 'click', selector: '#checkout-btn', label: 'Proceed to Checkout' },
        { type: 'click', selector: 'button[data-action="pay"]', label: 'Pay now' },
        { type: 'click', selector: 'button[type="submit"]', label: 'Submit order' },
        { type: 'click', selector: '#confirm-purchase', label: 'Confirm' },
        { type: 'click', selector: 'button.danger', label: 'Delete draft' },
        { type: 'click', selector: 'a.receipt', label: 'Download invoice PDF' },
      ],
    });

    expect(result.stopAtConfirmCount).toBe(5);
    const lines = result.skillMarkdown.split('\n');
    const stepLines = lines.filter((l) => /^\d+\.\s/.test(l));
    expect(stepLines).toHaveLength(7);

    // Benign clicks are NOT marked
    expect(stepLines[0]).not.toContain(STOP_AT_CONFIRM_MARKER);
    expect(stepLines[6]).not.toContain(STOP_AT_CONFIRM_MARKER);

    // High-impact clicks ARE marked
    for (const idx of [1, 2, 3, 4, 5]) {
      expect(stepLines[idx]).toContain(STOP_AT_CONFIRM_MARKER);
    }

    // Suggested prompt references approval pause
    expect(result.suggestedPrompt).toContain(result.slug);
    expect(result.suggestedPrompt).toContain('shop.acme.test');
    expect(result.suggestedPrompt.toLowerCase()).toContain('approval');

    const parsed = parseSkillMd(result.skillMarkdown);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const scan = scanSkill({
        name: parsed.skill.name,
        description: parsed.skill.description,
        body: parsed.skill.body,
      });
      expect(scan.verdict).toBe('clean');
    }
  });

  it('handles select and wait steps cleanly and produces a valid SKILL.md with quotes/special chars in name', () => {
    const result = compileBrowserDemoToSkill({
      name: 'Export "Weekly" Report: Acme & Co!',
      startUrl: 'https://analytics.acme.test/reports',
      description: 'Pull "Weekly" metrics\nacross regions.',
      steps: [
        { type: 'select', selector: '#range', label: 'Date range', value: 'Last 7 days' },
        { type: 'select', selector: '#auth-secret-slot', label: 'API Token', value: 'secret-option-xyz' },
        { type: 'wait', selector: '.report-ready' },
      ],
    });

    expect(result.slug).toBe('export-weekly-report-acme-co');
    expect(result.scrubbedFieldsCount).toBe(1);
    expect(result.stopAtConfirmCount).toBe(0);
    expect(result.skillMarkdown).toContain('Last 7 days');
    expect(result.skillMarkdown).not.toContain('secret-option-xyz');

    const parsed = parseSkillMd(result.skillMarkdown);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.skill.name).toBe('export-weekly-report-acme-co');
      expect(parsed.skill.description).toContain('Weekly');
    }
  });

  it('fails closed on invalid input (non-http URLs, empty name, empty steps, unsupported step type)', () => {
    expect(() =>
      compileBrowserDemoToSkill({
        name: 'Bad URL',
        startUrl: 'javascript:alert(1)',
        steps: [{ type: 'click', label: 'Go' }],
      }),
    ).toThrow(DemoCompileError);

    expect(() =>
      compileBrowserDemoToSkill({
        name: '   ',
        startUrl: 'https://example.com',
        steps: [{ type: 'click', label: 'Go' }],
      }),
    ).toThrow(DemoCompileError);

    expect(() =>
      compileBrowserDemoToSkill({
        name: 'No steps',
        startUrl: 'https://example.com',
        steps: [],
      }),
    ).toThrow(DemoCompileError);

    expect(() =>
      compileBrowserDemoToSkill({
        name: 'Bad navigate URL',
        startUrl: 'https://example.com',
        steps: [{ type: 'navigate', url: 'file:///etc/passwd' }],
      }),
    ).toThrow(DemoCompileError);

    expect(() =>
      compileBrowserDemoToSkill({
        name: 'Bad step type',
        startUrl: 'https://example.com',
        steps: [{ type: 'eval' as any }],
      }),
    ).toThrow(DemoCompileError);
  });

  it('helper predicates distinguish secret values and stop-at-confirm clicks accurately', () => {
    expect(valueLooksLikeSecret('4111 1111 1111 1111')).toBe(true);
    expect(valueLooksLikeSecret(`Bearer ${['eyJhbGciOiJIUzI1NiJ9', 'abcdef123456', 'xyz987654'].join('.')}`)).toBe(true);
    expect(valueLooksLikeSecret(['sk', 'live', '1234567890abcdefghijklmnop'].join('_'))).toBe(true);
    expect(valueLooksLikeSecret('123-45-6789')).toBe(true);
    expect(valueLooksLikeSecret('Quarterly summary for Q4')).toBe(false);

    expect(isSecretStep({ type: 'fill', label: 'Shipping address', value: '123 Main St' })).toBe(false);
    expect(isSecretStep({ type: 'fill', label: 'Enter PIN', value: '1234' })).toBe(true);
    expect(isSecretStep({ type: 'fill', selector: 'input[name="auth_token"]', value: 'abc' })).toBe(true);

    expect(isStopAtConfirmStep({ type: 'click', label: 'Sign in' })).toBe(false);
    expect(isStopAtConfirmStep({ type: 'click', label: 'Filter results' })).toBe(false);
    expect(isStopAtConfirmStep({ type: 'click', label: 'Confirm payment' })).toBe(true);
    expect(isStopAtConfirmStep({ type: 'fill', label: 'Delete note', value: 'test' })).toBe(false);
  });
});
