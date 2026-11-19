/**
 * Microsoft 365 context-prefetch intent (AGT-3) — which Microsoft data a chat
 * message obviously needs BEFORE the run starts (integration-context.ts).
 * LEAF (no imports). A preload heuristic only: the agent can always call the
 * Microsoft tools itself, so a miss costs a tool call, never correctness.
 *
 * Generic email / calendar wording ("what's on my calendar today") counts —
 * for a user whose mail lives in Outlook that IS an Outlook question; a user
 * with Google too gets both families, each labeled. Teams and files need an
 * explicit name ("teams" alone is too common a word: "our teams are…").
 */

export interface MicrosoftIntents {
  mail: boolean;
  calendar: boolean;
  teams: boolean;
  files: boolean;
}

const MS_NAME = /\b(?:outlook|microsoft 365|office 365|m365|o365|exchange online)\b/i;
const MAIL = /\b(?:e-?mails?|inbox|mail(?:box)?|unread mail)\b/i;
const CALENDAR = /\b(?:calendar|agenda|meetings?|appointments?)\b|\bmy (?:schedule|day|week)\b/i;
const TEAMS = /\b(?:ms teams|microsoft teams|teams (?:chats?|channels?|messages?|meeting)|(?:in|on) teams)\b/i;
const FILES = /\b(?:onedrive|one drive|sharepoint)\b/i;

export function detectMicrosoftIntent(message: string): MicrosoftIntents {
  const m = String(message ?? '');
  const named = MS_NAME.test(m);
  return {
    mail: MAIL.test(m) || (named && !CALENDAR.test(m)),
    calendar: CALENDAR.test(m),
    teams: TEAMS.test(m),
    files: FILES.test(m),
  };
}

export function hasAnyMicrosoftIntent(i: MicrosoftIntents): boolean {
  return i.mail || i.calendar || i.teams || i.files;
}
