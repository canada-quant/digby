/**
 * Call-site pins for instance-identity's publicBaseUrl: every absolute link or
 * OAuth redirect these modules build follows the instance's own public origin
 * and, when FRONTEND_URL is unset, falls back to the neutral local default —
 * never a fixed vendor origin or a placeholder host no operator can configure.
 *
 * Two layers: the exported builders are exercised directly, and a source scan
 * keeps every covered file on the shared resolver (a re-introduced inline
 * `FRONTEND_URL || '<literal>'` fallback fails here).
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./hooks.service', () => ({ __esModule: true, enqueueDirectWake: jest.fn() }));
jest.mock('../../crossmodel/google/token-manager', () => ({ __esModule: true, getValidToken: jest.fn() }));

import * as fs from 'fs';
import * as path from 'path';
import { webhookFireUrl } from '../../crossmodel/webhook.service';
import { driveWatchWebhookUrl } from '../../crossmodel/google/drive-watch.service';
import { shareUrlForToken } from '../../crossmodel/sharing.service';
import { microsoftFrontendUrl, microsoftRedirectUri } from '../../crossmodel/microsoft/microsoft-config';

const KEYS = ['FRONTEND_URL', 'SELFHOST_PUBLIC_URL', 'MS_GRAPH_REDIRECT_URI'] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('link builders follow the instance origin', () => {
  it('FRONTEND_URL set ⇒ its first entry, trailing slash stripped', () => {
    process.env.FRONTEND_URL = 'https://ai.acme.example/,http://localhost:8247';
    expect(webhookFireUrl('c1')).toBe('https://ai.acme.example/api/crossmodel/webhooks/c1/fire');
    expect(driveWatchWebhookUrl()).toBe('https://ai.acme.example/api/crossmodel/google/drive-watch/webhook');
    expect(shareUrlForToken('t')).toBe('https://ai.acme.example/shared/chat/t');
    expect(microsoftFrontendUrl()).toBe('https://ai.acme.example');
  });

  it('only SELFHOST_PUBLIC_URL set ⇒ that origin', () => {
    process.env.SELFHOST_PUBLIC_URL = 'http://192.168.1.9:8080';
    expect(webhookFireUrl('c1')).toBe('http://192.168.1.9:8080/api/crossmodel/webhooks/c1/fire');
    expect(microsoftFrontendUrl()).toBe('http://192.168.1.9:8080');
  });

  it('nothing set ⇒ the local default, never a vendor origin', () => {
    const urls = [
      webhookFireUrl('c1'),
      driveWatchWebhookUrl(),
      shareUrlForToken('t'),
      microsoftFrontendUrl(),
      String(microsoftRedirectUri()),
    ];
    for (const u of urls) {
      expect(u.startsWith('http://localhost:8080')).toBe(true);
      expect(u).not.toMatch(/digby\.ai|example-local\.test/);
    }
  });
});

describe('covered modules resolve the origin through publicBaseUrl (source scan)', () => {
  const DIGBY_ROOT = path.resolve(__dirname, '..');
  const CM_ROOT = path.resolve(__dirname, '..', '..', 'crossmodel');
  const FILES = [
    'asana/asana-oauth.controller.ts',
    'x/x-oauth.controller.ts',
    'xero/xero-oauth.controller.ts',
    'google/google-oauth.controller.ts',
    'google/drive-watch.service.ts',
    'slack/slack-oauth.controller.ts',
    'github/github-oauth.controller.ts',
    'microsoft/microsoft-config.ts',
    'webhook.service.ts',
    'platform/self-service-tools.ts',
    'platform/account-tools.ts',
    'sharing.service.ts',
    'projects.controller.ts',
    'coding/coding-preview.controller.ts',
  ];
  it.each(FILES)('%s has no inline FRONTEND_URL fallback literal and uses publicBaseUrl', (rel) => {
    const filePath = fs.existsSync(path.join(DIGBY_ROOT, rel))
      ? path.join(DIGBY_ROOT, rel)
      : path.join(CM_ROOT, rel);
    const src = fs.readFileSync(filePath, 'utf8');
    expect(src).toMatch(/import \{ publicBaseUrl \} from '[./]+(?:digby\/)?(platform\/)?instance-identity'/);
    expect(src).toMatch(/publicBaseUrl\(/);
    // `FRONTEND_URL || '…'`, `FRONTEND_URL ?? '…'`, `split(',')[0] || '…'`, `?? 'http…'`
    expect(src).not.toMatch(/FRONTEND_URL\s*(\|\||\?\?)\s*['"`]/);
    expect(src).not.toMatch(/FRONTEND_URL[^\n]*\)\s*(\|\||\?\?)\s*['"`]https?:/);
    expect(src).not.toMatch(/split\(','\)\[0\]\s*(\|\||\?\?)\s*['"`]https?:/);
    expect(src).not.toMatch(/['"`]https:\/\/digby\.ai['"`]/);
  });
});
