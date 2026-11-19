/**
 * Account → Integrations → Microsoft 365 (AGT-3) — the presentational panel
 * rendered to static markup (react-dom/server, node-environment vitest — the
 * McpServersSection.test idiom): connect / disconnect, the connected account,
 * granted scopes, per-feature toggles and their state lines, the read-health
 * banner, the not-set-up notice slot; plus the API helpers and the mount in
 * IntegrationsTab (source pin — the tab fetches in effects).
 */
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

vi.mock('@/lib/api-client', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

import { MicrosoftPanel, featureStateLine } from './MicrosoftCard';
import { microsoftConnectUrl, microsoftErrorCopy, type MicrosoftFeatureState, type MicrosoftStatus } from '@/lib/api/microsoft';
import { toolSummary } from '../components/code-transcript';
import { toolKindNoun } from '@/lib/tool-activity-grouping';

const feature = (id: MicrosoftFeatureState['id'], over: Partial<MicrosoftFeatureState> = {}): MicrosoftFeatureState => ({
  id, label: { mail: 'Outlook mail', calendar: 'Outlook calendar', teams: 'Teams', files: 'OneDrive and SharePoint' }[id],
  adminEnabled: true, granted: true, userDisabled: false, enabled: true, missingScopes: [], ...over,
});
const connected = (over: Partial<MicrosoftStatus> = {}): MicrosoftStatus => ({
  configured: true, connected: true, email: 'test.user@contoso.example', displayName: 'Test User',
  scopes: ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite'],
  features: [
    feature('mail'),
    feature('calendar', { userDisabled: true, enabled: false }),
    feature('teams', { granted: false, enabled: false, missingScopes: ['Chat.ReadWrite'] }),
    feature('files', { adminEnabled: false, enabled: false }),
  ],
  readHealth: null,
  ...over,
});
const html = (props: any) => renderToStaticMarkup(createElement(MicrosoftPanel, props));

describe('MicrosoftPanel — connected', () => {
  it('shows the account, a Disconnect button and no Connect button', () => {
    const out = html({ status: connected() });
    expect(out).toContain('data-microsoft-365');
    expect(out).toContain('Microsoft 365');
    expect(out).toContain('Connected');
    expect(out).toContain('Test User');
    expect(out).toContain('test.user@contoso.example');
    expect(out).toContain('data-testid="microsoft-disconnect"');
    expect(out).not.toContain('data-testid="microsoft-connect"');
  });
  it('lists the granted scopes', () => {
    const out = html({ status: connected() });
    expect(out).toContain('Permissions granted');
    for (const s of ['Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite']) expect(out).toContain(`>${s}</code>`);
  });
  it('one toggle per feature, with the state the switch means right now', () => {
    const out = html({ status: connected() });
    expect(out).toContain('data-microsoft-feature="mail" data-state="on"');
    expect(out).toContain('data-microsoft-feature="calendar" data-state="off"');
    expect(out).toContain('data-microsoft-feature="teams" data-state="off"');
    expect(out).toContain('aria-label="Let Digby use Outlook mail"');
    expect(out).toContain('Off — Digby will not use it');
    expect(out).toContain('Not granted — turning it on asks Microsoft for permission');
    expect(out).toContain('Turned off by your administrator');
    // the admin-off switch is disabled
    expect(out).toMatch(/aria-label="Let Digby use OneDrive and SharePoint"[^>]*disabled|disabled[^>]*aria-label="Let Digby use OneDrive and SharePoint"/);
  });
  it('a pending toggle shows a spinner instead of its switch', () => {
    const out = html({ status: connected(), pendingFeature: 'calendar' });
    expect(out).not.toContain('aria-label="Let Digby use Outlook calendar"');
  });
  it('a platform-side Graph failure is banners, not "disconnected"', () => {
    const out = html({ status: connected({ readHealth: { status: 'fail', lastError: 'HTTP 503', lastErrorAt: null } }) });
    expect(out).toContain('data-testid="microsoft-read-health"');
    expect(out).toContain('No need to reconnect');
  });
  it('says sends and posts only happen on request', () => {
    expect(html({ status: connected() })).toContain('never from a scheduled run');
  });
});

describe('MicrosoftPanel — not connected', () => {
  const notConnected: MicrosoftStatus = { configured: true, connected: false, features: [feature('mail', { granted: false, enabled: false })] };
  it('offers Connect and previews the features', () => {
    const out = html({ status: notConnected });
    expect(out).toContain('data-testid="microsoft-connect"');
    expect(out).toContain('Connect Microsoft 365');
    for (const label of ['Outlook mail', 'Calendar', 'Teams', 'OneDrive', 'SharePoint']) expect(out).toContain(label);
    expect(out).not.toContain('data-testid="microsoft-features"');
  });
  it('the not-set-up notice replaces the Connect button', () => {
    const out = html({ status: { ...notConnected, configured: false }, notice: createElement('div', { 'data-testid': 'not-set-up-microsoft' }, 'Not set up') });
    expect(out).toContain('data-testid="not-set-up-microsoft"');
    expect(out).toContain('Not set up on this instance');
    expect(out).not.toContain('data-testid="microsoft-connect"');
  });
});

describe('helpers', () => {
  it('featureStateLine', () => {
    expect(featureStateLine(feature('mail'))).toBe('On');
    expect(featureStateLine(feature('mail', { adminEnabled: false }))).toBe('Turned off by your administrator');
  });
  it('the connect URL carries the token and the narrowed features', () => {
    expect(microsoftConnectUrl('https://digby.example.test/api/', 'test-jwt', ['mail', 'teams'])).toBe('https://digby.example.test/api/crossmodel/microsoft/auth?token=test-jwt&features=mail%2Cteams');
    expect(microsoftConnectUrl('/api', null)).toBe('/api/crossmodel/microsoft/auth?');
  });
  it('redirect reasons become plain copy', () => {
    expect(microsoftErrorCopy('admin_consent_required')).toMatch(/administrator to approve Digby/);
    expect(microsoftErrorCopy('access_denied')).toMatch(/cancelled/);
    expect(microsoftErrorCopy('weird')).toBe('Failed to connect Microsoft 365 (weird) — please try again.');
  });
});

describe('tool transcript labels', () => {
  it('every Microsoft tool reads in plain English (never the raw name)', () => {
    expect(toolSummary('outlook_search_mail', { query: 'invoice' })).toBe('Searched Outlook · invoice');
    expect(toolSummary('outlook_send_mail', { to: 'ann@fabrikam.example' })).toBe('Sent an email from Outlook · ann@fabrikam.example');
    expect(toolSummary('teams_post_channel_message', {})).toBe('Posted to a Teams channel');
    expect(toolSummary('sharepoint_read_file', {})).toBe('Read a SharePoint file');
    for (const n of ['outlook_read_mail', 'outlook_list_events', 'outlook_get_event', 'outlook_reply', 'outlook_create_draft', 'outlook_create_event', 'outlook_update_event', 'teams_list_teams', 'teams_list_channels', 'teams_channel_messages', 'teams_list_chats', 'teams_chat_messages', 'teams_send_chat_message', 'onedrive_search_files', 'onedrive_read_file', 'onedrive_upload_file', 'sharepoint_search_files']) {
      expect(toolSummary(n, {})).not.toContain('_');
      expect(toolKindNoun(n)[0]).not.toContain('_');
    }
    expect(toolKindNoun('outlook_search_mail')).toEqual(['Outlook search', 'Outlook searches']);
  });
});

describe('IntegrationsTab mount (source pin)', () => {
  const TAB = readFileSync(fileURLToPath(new URL('./IntegrationsTab.tsx', import.meta.url)), 'utf8');
  it('renders the card with the instance gate and the shared NotSetUpNotice', () => {
    expect(TAB).toContain("import MicrosoftCard from './MicrosoftCard';");
    expect(TAB).toContain('<MicrosoftCard');
    expect(TAB).toContain("<NotSetUpNotice feature={gate('microsoft')!} label=\"Microsoft 365\"");
  });
});
