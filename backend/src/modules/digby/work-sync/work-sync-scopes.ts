/**
 * AGT-8 — the OAuth scopes work sync needs, per provider and kind, and WHY
 * (docs/WORK_SYNC.md "Scopes and consent"). ONE table for the consent request,
 * the status payload (the UI lists exactly these, with the reason, before it
 * sends the user to the provider) and the engine's precheck.
 *
 * INCREMENTAL, NEVER SILENT: nothing here is requested at connect time. The
 * sync toggle (personal) or the admin's "Connect a source" (org) asks only for
 * the scopes the connection still lacks; a broader grant already on the
 * connection satisfies a narrower need (Files.ReadWrite.All covers Files.Read;
 * the broad drive scope covers drive.readonly).
 *
 * Leaf: imports only the Microsoft scope leaf.
 */

import { MICROSOFT_WORK_SYNC_SCOPES, normalizeMicrosoftScope } from '../microsoft/microsoft-scopes';
import type { WorkSyncKind, WorkSyncProvider } from './work-sync-config';

const G = 'https://www.googleapis.com/auth/';

export const GOOGLE_DRIVE_READONLY = `${G}drive.readonly`;
/** Optional, org sources only, admin consent: resolve Google Groups for group grants. */
export const GOOGLE_DIRECTORY_GROUP_READONLY = `${G}admin.directory.group.readonly`;

export interface ScopeNeed {
  /** The scope requested when none of `satisfiedBy` is granted. */
  scope: string;
  /** Any of these on the connection satisfies the need (normalized compare). */
  satisfiedBy: readonly string[];
  /** Plain-language reason shown next to the scope before consent. */
  why: string;
  /** Optional needs never block a sync; without them a feature degrades (documented per need). */
  optional?: boolean;
}

const MS_FILES_ANY = ['Files.Read', 'Files.Read.All', 'Files.ReadWrite', 'Files.ReadWrite.All'];
const MS_FILES_ALL_ANY = ['Files.Read.All', 'Files.ReadWrite.All'];
const MS_SITES_ANY = ['Sites.Read.All', 'Sites.ReadWrite.All'];

export const WORK_SYNC_SCOPE_NEEDS: Readonly<Record<WorkSyncProvider, Readonly<Record<WorkSyncKind, readonly ScopeNeed[]>>>> = Object.freeze({
  microsoft: Object.freeze({
    personal: [
      { scope: MICROSOFT_WORK_SYNC_SCOPES.personal[0], satisfiedBy: MS_FILES_ANY, why: 'Read the files in your own OneDrive so Digby can index them for you. Read-only.' },
    ],
    org: [
      { scope: MICROSOFT_WORK_SYNC_SCOPES.org[0], satisfiedBy: MS_FILES_ALL_ANY, why: 'Read the files in the document library you connect, and who each file is shared with. Read-only.' },
      { scope: MICROSOFT_WORK_SYNC_SCOPES.org[1], satisfiedBy: MS_SITES_ANY, why: 'Find the SharePoint site and its document libraries. Read-only.' },
    ],
  }),
  google: Object.freeze({
    personal: [
      { scope: GOOGLE_DRIVE_READONLY, satisfiedBy: [GOOGLE_DRIVE_READONLY, `${G}drive`], why: 'Read the files you own in Google Drive, and export Docs, Sheets and Slides as text. Read-only.' },
    ],
    org: [
      { scope: GOOGLE_DRIVE_READONLY, satisfiedBy: [GOOGLE_DRIVE_READONLY, `${G}drive`], why: 'Read the files in the shared drive you connect, and who each file is shared with. Read-only.' },
      {
        scope: GOOGLE_DIRECTORY_GROUP_READONLY, satisfiedBy: [GOOGLE_DIRECTORY_GROUP_READONLY, `${G}admin.directory.group`], optional: true,
        why: 'Optional, needs a Google Workspace admin: look up which Google Groups each member belongs to, so files shared with a group reach its members. Without it, group grants give no access.',
      },
    ],
  }),
  // Enterprise API-token / scoped connectors (SOTA Phase 5C — token permissions validated at resolveTarget).
  jira: Object.freeze({ personal: [], org: [] }),
  confluence: Object.freeze({ personal: [], org: [] }),
  notion: Object.freeze({ personal: [], org: [] }),
  linear: Object.freeze({ personal: [], org: [] }),
});

function normalize(provider: WorkSyncProvider, s: string): string {
  return provider === 'microsoft' ? normalizeMicrosoftScope(s) : String(s ?? '').trim();
}

/** The needs the connection does not satisfy yet ([] = ready). `includeOptional` adds unmet optional needs. */
export function missingWorkSyncScopes(
  provider: WorkSyncProvider,
  kind: WorkSyncKind,
  granted: readonly string[] | null | undefined,
  opts: { includeOptional?: boolean } = {},
): ScopeNeed[] {
  const have = new Set((granted ?? []).map((s) => normalize(provider, s)));
  return WORK_SYNC_SCOPE_NEEDS[provider][kind].filter((n) => {
    if (n.optional && !opts.includeOptional) return false;
    return !n.satisfiedBy.some((s) => have.has(normalize(provider, s)));
  });
}

/** Does the connection hold the Google Directory group scope (group grants resolvable)? */
export function googleDirectoryGranted(granted: readonly string[] | null | undefined): boolean {
  return missingWorkSyncScopes('google', 'org', granted, { includeOptional: true }).every((n) => n.scope !== GOOGLE_DIRECTORY_GROUP_READONLY);
}

/** Short label for a scope (the Google URL prefix dropped). */
export function scopeLabel(scope: string): string {
  return String(scope ?? '').replace(G, '');
}

/** The allowlisted scope list a Microsoft consent may ADD for work sync (never anything else). */
export function microsoftSyncScopesFor(kind: WorkSyncKind): string[] {
  return [...MICROSOFT_WORK_SYNC_SCOPES[kind]];
}

/** The allowlisted scope list a Google consent may ADD for work sync. */
export function googleSyncScopesFor(kind: WorkSyncKind, opts: { directory?: boolean } = {}): string[] {
  return kind === 'org' && opts.directory ? [GOOGLE_DRIVE_READONLY, GOOGLE_DIRECTORY_GROUP_READONLY] : [GOOGLE_DRIVE_READONLY];
}
