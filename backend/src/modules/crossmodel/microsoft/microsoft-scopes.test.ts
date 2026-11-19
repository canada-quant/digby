/**
 * AGT-3 — least-privilege scopes per feature, the admin's feature list, the
 * allowlisted extras, and the tool → scope precheck.
 */
import {
  MICROSOFT_FEATURES, MICROSOFT_TOOL_SPECS, MICROSOFT_WRITE_TOOL_NAMES, MICROSOFT_READ_TOOL_NAMES, HUMAN_TURN_MICROSOFT_WRITES,
  adminMicrosoftFeatures, extraMicrosoftScopes, scopesForFeatures, missingMicrosoftScopesForTool, featureGranted,
  normalizeMicrosoftScope, parseMicrosoftScopeString, parseMicrosoftFeatureList, microsoftFeatureView, canonicalMicrosoftScope,
} from './microsoft-scopes';
import { microsoftTenant, microsoftGraphConfigured, microsoftConfigProblem, microsoftRedirectUri, microsoftAuthorizeUrl } from './microsoft-config';
import { ALL_GRANTED } from './__fixtures__/graph-fixtures';

const env = (over: Record<string, string> = {}) => over as unknown as NodeJS.ProcessEnv;

describe('scopes', () => {
  it('the full consent is exactly the documented delegated list', () => {
    expect(scopesForFeatures([...MICROSOFT_FEATURES], env()).join(' ')).toBe(
      'offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send Chat.ReadWrite Files.ReadWrite.All Sites.Read.All',
    );
  });
  it('each feature asks only for its own scopes (plus the base pair)', () => {
    expect(scopesForFeatures(['mail'], env())).toEqual(['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send']);
    expect(scopesForFeatures(['calendar'], env())).toEqual(['offline_access', 'User.Read', 'Calendars.ReadWrite']);
    expect(scopesForFeatures([], env())).toEqual(['offline_access', 'User.Read']);
  });
  it('ChannelMessage.Read.All only when the operator enabled it AND Teams is being connected; unknown extras are ignored', () => {
    const e = env({ MS_GRAPH_EXTRA_SCOPES: 'ChannelMessage.Read.All, Directory.ReadWrite.All' });
    expect(extraMicrosoftScopes(e)).toEqual(['ChannelMessage.Read.All']);
    expect(scopesForFeatures(['teams'], e)).toContain('ChannelMessage.Read.All');
    expect(scopesForFeatures(['mail'], e)).not.toContain('ChannelMessage.Read.All');
    expect(scopesForFeatures(['teams'], env())).not.toContain('ChannelMessage.Read.All');
  });
  it('normalizes resource-prefixed, mixed-case scope strings', () => {
    expect(normalizeMicrosoftScope('https://graph.microsoft.com/Mail.Send')).toBe('mail.send');
    expect(parseMicrosoftScopeString('https://graph.microsoft.com/Mail.Send  User.Read offline_access User.Read')).toEqual(['mail.send', 'user.read', 'offline_access']);
    expect(canonicalMicrosoftScope('files.readwrite.all')).toBe('Files.ReadWrite.All');
  });
});

describe('admin feature groups (MS_GRAPH_FEATURES)', () => {
  it('unset/blank = all four; a list = exactly those; nothing recognised = none', () => {
    expect(adminMicrosoftFeatures(env())).toEqual([...MICROSOFT_FEATURES]);
    expect(adminMicrosoftFeatures(env({ MS_GRAPH_FEATURES: ' ' }))).toEqual([...MICROSOFT_FEATURES]);
    expect(adminMicrosoftFeatures(env({ MS_GRAPH_FEATURES: 'Mail, files' }))).toEqual(['mail', 'files']);
    expect(adminMicrosoftFeatures(env({ MS_GRAPH_FEATURES: 'none' }))).toEqual([]);
    expect(parseMicrosoftFeatureList('teams,teams,bogus,calendar')).toEqual(['teams', 'calendar']);
  });
  it('the feature view combines admin, grant and the user\'s own switch', () => {
    const view = microsoftFeatureView(['mail.readwrite', 'mail.send', 'calendars.readwrite'], ['calendar'], env({ MS_GRAPH_FEATURES: 'mail,calendar,files' }));
    const by = Object.fromEntries(view.map((f) => [f.id, f]));
    expect(by.mail).toMatchObject({ adminEnabled: true, granted: true, userDisabled: false, enabled: true });
    expect(by.calendar).toMatchObject({ granted: true, userDisabled: true, enabled: false });
    expect(by.teams).toMatchObject({ adminEnabled: false, enabled: false });
    expect(by.files).toMatchObject({ adminEnabled: true, granted: false, enabled: false, missingScopes: ['Files.ReadWrite.All', 'Sites.Read.All'] });
  });
});

describe('tool → scope precheck', () => {
  it('every tool belongs to a feature; writes and reads partition the table; sends/posts are human-turn', () => {
    expect(MICROSOFT_READ_TOOL_NAMES.length + MICROSOFT_WRITE_TOOL_NAMES.length).toBe(Object.keys(MICROSOFT_TOOL_SPECS).length);
    expect([...HUMAN_TURN_MICROSOFT_WRITES].sort()).toEqual(['outlook_reply', 'outlook_send_mail', 'teams_post_channel_message', 'teams_send_chat_message']);
    for (const n of Object.keys(MICROSOFT_TOOL_SPECS)) expect(n).toMatch(/^(outlook|teams|onedrive|sharepoint)_/);
  });
  it('the full grant covers every tool except channel-message reads (admin-consent scope)', () => {
    for (const t of Object.keys(MICROSOFT_TOOL_SPECS)) {
      const missing = missingMicrosoftScopesForTool(t, ALL_GRANTED);
      if (t === 'teams_channel_messages') expect(missing).toEqual(['ChannelMessage.Read.All']);
      else expect({ t, missing }).toEqual({ t, missing: [] });
    }
  });
  it('a broader grant satisfies a narrower need; a mail-only grant cannot send to Teams', () => {
    expect(missingMicrosoftScopesForTool('outlook_search_mail', ['Mail.Read'])).toEqual([]);
    expect(missingMicrosoftScopesForTool('outlook_send_mail', ['Mail.ReadWrite'])).toEqual(['Mail.Send']);
    expect(missingMicrosoftScopesForTool('teams_send_chat_message', ['mail.send'])).toEqual(['Chat.ReadWrite']);
    expect(missingMicrosoftScopesForTool('sharepoint_search_files', ['files.readwrite.all'])).toEqual(['Sites.Read.All']);
    expect(featureGranted('files', ['Files.ReadWrite.All', 'sites.read.all'])).toBe(true);
  });
});

describe('config', () => {
  it('off unless the client id is set; a malformed tenant turns it off instead of widening to common', () => {
    expect(microsoftGraphConfigured(env())).toBe(false);
    expect(microsoftConfigProblem(env())).toBe('client_id');
    expect(microsoftGraphConfigured(env({ MS_GRAPH_CLIENT_ID: 'test-client-id' }))).toBe(true);
    expect(microsoftTenant(env())).toBe('common');
    expect(microsoftTenant(env({ MS_GRAPH_TENANT: '11111111-2222-3333-4444-555555555555' }))).toBe('11111111-2222-3333-4444-555555555555');
    expect(microsoftTenant(env({ MS_GRAPH_TENANT: 'contoso.example' }))).toBe('contoso.example');
    expect(microsoftTenant(env({ MS_GRAPH_TENANT: 'common/../evil' }))).toBeNull();
    expect(microsoftGraphConfigured(env({ MS_GRAPH_CLIENT_ID: 'x', MS_GRAPH_TENANT: 'a b' }))).toBe(false);
    expect(microsoftConfigProblem(env({ MS_GRAPH_CLIENT_ID: 'x', MS_GRAPH_TENANT: 'a b' }))).toBe('tenant');
  });
  it('authority + redirect derivation', () => {
    expect(microsoftAuthorizeUrl('organizations')).toBe('https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize');
    expect(microsoftRedirectUri(env({ FRONTEND_URL: 'https://digby.example.test,https://alt.example' }))).toBe('https://digby.example.test/api/crossmodel/microsoft/callback');
    expect(microsoftRedirectUri(env({ MS_GRAPH_REDIRECT_URI: 'https://custom.example/cb' }))).toBe('https://custom.example/cb');
  });
});
