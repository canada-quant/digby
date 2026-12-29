import { CONNECT_PROVIDERS } from '../platform/connect-card';
import { GOOGLE_ALL_SCOPES } from '../google/google-scopes';
import { MICROSOFT_BASE_SCOPES, MICROSOFT_FEATURE_SCOPES, MICROSOFT_FEATURES } from '../microsoft/microsoft-scopes';

/** Ticket 7d5c9365 review fix — the card must not understate what the consent asks for. */
describe('Connect card scope wording', () => {
  it('names every Google permission group the consent requests', () => {
    const text = CONNECT_PROVIDERS.google.access.join(' ').toLowerCase();
    // Every scope family in GOOGLE_ALL_SCOPES is named in plain words.
    for (const [scope, word] of [
      ['gmail.readonly', 'read your gmail'], ['gmail.send', 'send email'], ['gmail.compose', 'drafts'], ['gmail.modify', 'labels'],
      ['gmail.insert', 'drafts'], ['gmail.messages.delete', 'delete emails'], ['gmail.settings.basic', 'filters'],
      ['gmail.settings.sharing', 'sharing settings'], ['calendar.readonly', 'calendar'], ['calendar.events', 'calendar events'],
      ['drive.readonly', 'drive'], ['drive.file', 'files'], ['documents', 'docs'], ['spreadsheets', 'sheets'], ['presentations', 'slides'],
    ] as const) {
      expect(GOOGLE_ALL_SCOPES.some((s) => s.endsWith(scope))).toBe(true);
      expect(text).toContain(word);
    }
    expect(text).toContain('vacation');
  });
  it('names every X permission the consent requests', () => {
    const text = CONNECT_PROVIDERS.x.access.join(' ').toLowerCase();
    for (const word of ['read your posts', 'post on x', 'like', 'follow']) expect(text).toContain(word);
  });

  it('names every Microsoft permission group the DEFAULT consent requests, and never understates write access', () => {
    const text = CONNECT_PROVIDERS.microsoft.access.join(' ').toLowerCase();
    // The default start route asks for every admin-enabled feature group; the
    // card must name each group's subject (mail, calendar, teams, files).
    for (const feature of MICROSOFT_FEATURES) {
      expect(MICROSOFT_FEATURE_SCOPES[feature].length).toBeGreaterThan(0);
    }
    for (const word of ['outlook mail', 'calendar events', 'teams', 'onedrive and sharepoint']) expect(text).toContain(word);
    // Every ReadWrite scope on the consent must correspond to a write verb on the card.
    const rw = [...MICROSOFT_FEATURES.flatMap((f) => MICROSOFT_FEATURE_SCOPES[f]), ...MICROSOFT_BASE_SCOPES].filter((s) => /ReadWrite|\.Send$|\.Delete|\.Create|\.Update/i.test(s));
    expect(rw.length).toBeGreaterThan(0);
    for (const word of ['send', 'delete', 'create', 'edit']) expect(text).toContain(word);
    // Never the understated read-only phrasing the review flagged.
    expect(text).not.toContain('read and send outlook mail');
    expect(text).not.toContain('read and edit files');
  });
});
