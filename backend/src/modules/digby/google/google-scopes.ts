/**
 * Google OAuth scopes — ONE list for the consent request, the account status
 * (missing-permission badge) and the agent write precheck (2026-09-23, owner:
 * "add all of that" — Docs/Sheets/Slides/Drive create+edit, Gmail drafts, and
 * the Calendar create / Gmail send tools the MCP server already implemented).
 *
 * Accounts connected before this change hold only the READ scopes; every
 * write tool checks the account's granted scopes first and answers with the
 * re-consent instruction instead of a Google 403. Pure leaf (no imports).
 */
const G = 'https://www.googleapis.com/auth/';

export const GOOGLE_READ_SCOPES = [
  `${G}gmail.readonly`,
  `${G}gmail.send`,
  `${G}calendar.readonly`,
  `${G}calendar.events`,
  `${G}drive.readonly`,
  `${G}documents.readonly`,
  `${G}spreadsheets.readonly`,
  // 0bacd2c2: /oauth2/v2/userinfo 401s without a userinfo scope, so the
  // callback's email lookup always failed and googleOAuthToken.email stayed
  // null — making every email-addressed `label` call fail label_not_found.
  `${G}userinfo.email`,
] as const;

/** Added 2026-09-23 (Docs/Sheets/Slides/Drive/Drafts) + 2026-11-25 (full Gmail management & settings). */
export const GOOGLE_WRITE_SCOPES = [
  `${G}documents`,
  `${G}spreadsheets`,
  `${G}presentations`,
  `${G}drive.file`,
  `${G}gmail.compose`,
  `${G}gmail.modify`,
  `${G}gmail.insert`,
  `${G}gmail.messages.delete`,
  `${G}gmail.settings.basic`,
  `${G}gmail.settings.sharing`,
] as const;

export const GOOGLE_ALL_SCOPES: readonly string[] = [...GOOGLE_READ_SCOPES, ...GOOGLE_WRITE_SCOPES];

/** Scopes each agent-facing WRITE tool needs on the resolved account. */
export const GOOGLE_TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  gmail_send_email:              [`${G}gmail.send`],
  gmail_create_draft:            [`${G}gmail.compose`],
  gmail_manage_draft:            [`${G}gmail.compose`],
  gmail_modify_labels:           [`${G}gmail.modify`],
  gmail_trash_message:           [`${G}gmail.modify`],
  gmail_delete_message:          [`${G}gmail.messages.delete`],
  gmail_insert_message:          [`${G}gmail.insert`],
  gmail_manage_filter:           [`${G}gmail.settings.basic`],
  gmail_update_vacation:         [`${G}gmail.settings.basic`],
  gmail_manage_sharing_settings: [`${G}gmail.settings.sharing`],
  calendar_create_event:         [`${G}calendar.events`],
  calendar_update_event:         [`${G}calendar.events`],
  calendar_delete_event:         [`${G}calendar.events`],
  calendar_rsvp_event:           [`${G}calendar.events`],
  docs_create_document:          [`${G}documents`],
  docs_append_text:              [`${G}documents`],
  sheets_create_spreadsheet:     [`${G}spreadsheets`],
  sheets_write_values:           [`${G}spreadsheets`],
  sheets_append_rows:            [`${G}spreadsheets`],
  drive_upload_file:             [`${G}drive.file`],
  drive_create_folder:           [`${G}drive.file`],
  slides_create_presentation:    [`${G}presentations`],
});

export const GOOGLE_WRITE_TOOL_NAMES: readonly string[] = Object.keys(GOOGLE_TOOL_SCOPES);

/** Scopes agent-facing READ tools need (kept separate so GOOGLE_WRITE_TOOL_NAMES stays writes-only). */
export const GOOGLE_READ_TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  calendar_list_events:          [`${G}calendar.readonly`],
  calendar_free_busy:            [`${G}calendar.readonly`],
});

function expandImpliedScopes(granted: readonly string[] | null | undefined): Set<string> {
  const have = new Set((granted ?? []).map((s) => s.trim()));
  // The broad `drive` scope implies drive.file.
  if (have.has(`${G}drive`)) have.add(`${G}drive.file`);
  // Broad Calendar scopes satisfy narrower Calendar scopes per Google Calendar API v3.
  if (have.has(`${G}calendar`)) {
    have.add(`${G}calendar.events`);
    have.add(`${G}calendar.readonly`);
  }
  if (have.has(`${G}calendar.events`)) {
    have.add(`${G}calendar.readonly`);
  }
  // Broad Gmail scopes satisfy narrower Gmail scopes per Gmail API v1 discovery.
  if (have.has('https://mail.google.com/')) {
    have.add(`${G}gmail.readonly`);
    have.add(`${G}gmail.send`);
    have.add(`${G}gmail.compose`);
    have.add(`${G}gmail.modify`);
    have.add(`${G}gmail.insert`);
    have.add(`${G}gmail.messages.delete`);
  }
  if (have.has(`${G}gmail.modify`)) {
    have.add(`${G}gmail.compose`);
    have.add(`${G}gmail.send`);
    have.add(`${G}gmail.insert`);
  }
  if (have.has(`${G}gmail.messages`)) {
    have.add(`${G}gmail.messages.delete`);
  }
  return have;
}

/** Which of the WRITE scopes an account still lacks (for the UI badge / re-consent CTA). */
export function missingGoogleWriteScopes(granted: readonly string[] | null | undefined): string[] {
  const have = new Set((granted ?? []).map((s) => s.trim()));
  if (have.has(`${G}drive`)) have.add(`${G}drive.file`);
  return GOOGLE_WRITE_SCOPES.filter((s) => !have.has(s));
}

/** Which scopes a specific tool still lacks on an account ([] = ready). */
export function missingScopesForTool(tool: string, granted: readonly string[] | null | undefined): string[] {
  const need = GOOGLE_TOOL_SCOPES[tool] ?? GOOGLE_READ_TOOL_SCOPES[tool] ?? [];
  const have = expandImpliedScopes(granted);
  return need.filter((s) => !have.has(s));
}

/** Short human label for a scope URL (UI + refusal text). */
export function scopeShortName(scope: string): string {
  return scope.replace(G, '');
}
