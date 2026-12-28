import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Pure protocol classification check (mirrors apps/mobile/lib/external-links.ts
// without importing react-native / expo-web-browser native bindings in Node).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('./external-links.ts', import.meta.url)), 'utf8');

function evalClassify(rawUrl: string): { action: string; url: string } {
  const start = src.indexOf('const ALLOWED_OS_SCHEMES');
  const end = src.indexOf('/**\n * Open an external URL');
  const body = src
    .slice(start, end)
    .replace(/export function classifyMobileLink\(rawUrl: string\): \{ action: MobileLinkAction; url: string \}/, 'function classifyMobileLink(rawUrl)')
    .replace(/let parsed: URL;/, 'let parsed;');
  return new Function('rawUrl', `${body}\nreturn classifyMobileLink(rawUrl);`)(rawUrl);
}

describe('mobile external-links protocol classifier', () => {
  it('maps https and http links to in-app-browser (SFSafariViewController / Chrome Custom Tabs)', () => {
    assert.deepEqual(evalClassify('https://github.com/pasta-paul'), {
      action: 'in-app-browser',
      url: 'https://github.com/pasta-paul',
    });
    assert.deepEqual(evalClassify('http://example.com/docs'), {
      action: 'in-app-browser',
      url: 'http://example.com/docs',
    });
  });

  it('maps mailto:, tel:, sms: to os-linking', () => {
    assert.equal(evalClassify('mailto:hi@digby.ai').action, 'os-linking');
    assert.equal(evalClassify('tel:+15551234567').action, 'os-linking');
    assert.equal(evalClassify('sms:+15551234567').action, 'os-linking');
  });

  it('blocks dangerous schemes (javascript:, data:, file:, empty)', () => {
    assert.equal(evalClassify('javascript:alert(1)').action, 'blocked');
    assert.equal(evalClassify('data:text/html,<h1>x</h1>').action, 'blocked');
    assert.equal(evalClassify('file:///etc/passwd').action, 'blocked');
    assert.equal(evalClassify('').action, 'blocked');
    assert.equal(evalClassify('not a url').action, 'blocked');
  });
});
