/**
 * Microsoft 365 (AGT-3) — feature groups, delegated scopes and the tool →
 * feature/scope table. ONE list for the consent request, the account status
 * (per-feature toggles + missing-permission state) and the tool precheck.
 *
 * LEAF MODULE — no imports. integration-tool-schema.ts (dependency-free) reads
 * it to decide which Microsoft tools exist on this instance, so it must never
 * pull config/env or prisma.
 *
 * LEAST PRIVILEGE. The consent request asks only for the scopes of the
 * feature groups being connected: `offline_access User.Read` always, plus
 *   mail      Mail.ReadWrite Mail.Send
 *   calendar  Calendars.ReadWrite
 *   teams     Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send Chat.ReadWrite
 *   files     Files.ReadWrite.All Sites.Read.All
 * The admin turns whole groups off with MS_GRAPH_FEATURES (comma list; unset =
 * all four). A user turns a group off for their own connection in Account →
 * Integrations → Microsoft 365 (stored on the token row); turning one back on
 * re-consents for that group's scopes only when they were never granted.
 *
 * Reading Teams CHANNEL messages needs ChannelMessage.Read.All, which always
 * needs tenant-admin consent in Entra ID. It is NOT requested by default; an
 * admin who has consented adds it with MS_GRAPH_EXTRA_SCOPES (allowlisted —
 * see MICROSOFT_OPTIONAL_SCOPES). Chat messages need only Chat.ReadWrite.
 *
 * Graph scope names are case-insensitive and token responses may carry them
 * as full resource URIs (https://graph.microsoft.com/Mail.Send) — everything
 * here compares on normalizeMicrosoftScope().
 */

export const MICROSOFT_FEATURES = ['mail', 'calendar', 'teams', 'files'] as const;
export type MicrosoftFeature = (typeof MICROSOFT_FEATURES)[number];

export const MICROSOFT_FEATURE_LABELS: Readonly<Record<MicrosoftFeature, string>> = Object.freeze({
  mail: 'Outlook mail',
  calendar: 'Outlook calendar',
  teams: 'Teams',
  files: 'OneDrive and SharePoint',
});

/** Always requested: a refresh token and the signed-in user's profile (email / name for display). */
export const MICROSOFT_BASE_SCOPES: readonly string[] = ['offline_access', 'User.Read'];

export const MICROSOFT_FEATURE_SCOPES: Readonly<Record<MicrosoftFeature, readonly string[]>> = Object.freeze({
  mail: ['Mail.ReadWrite', 'Mail.Send'],
  calendar: ['Calendars.ReadWrite'],
  teams: ['Team.ReadBasic.All', 'Channel.ReadBasic.All', 'ChannelMessage.Send', 'Chat.ReadWrite'],
  files: ['Files.ReadWrite.All', 'Sites.Read.All'],
});

/**
 * Admin-consent-only scopes an operator may add with MS_GRAPH_EXTRA_SCOPES,
 * mapped to the feature group they belong to (requested only while that group
 * is being connected). Anything else in the env var is ignored.
 */
export const MICROSOFT_OPTIONAL_SCOPES: Readonly<Record<string, MicrosoftFeature>> = Object.freeze({
  'ChannelMessage.Read.All': 'teams',
});

/**
 * AGT-8 work sync (docs/WORK_SYNC.md) — read-only scopes requested
 * INCREMENTALLY, only when the user turns "Sync my files" on (personal) or an
 * admin connects an org source (org), never at connect time. A broader grant
 * already on the connection (the files feature's Files.ReadWrite.All)
 * satisfies them, so most connections need no new consent at all. Group
 * membership for permission checks reads /me/transitiveMemberOf, which needs
 * only User.Read (always granted).
 */
export const MICROSOFT_WORK_SYNC_SCOPES: Readonly<Record<'personal' | 'org', readonly string[]>> = Object.freeze({
  personal: ['Files.Read'],
  org: ['Files.Read.All', 'Sites.Read.All'],
});

/** Every scope this integration can ever request (base + features + optional + work sync). */
export const MICROSOFT_ALL_SCOPES: readonly string[] = [
  ...MICROSOFT_BASE_SCOPES,
  ...MICROSOFT_FEATURES.flatMap((f) => MICROSOFT_FEATURE_SCOPES[f]),
  ...Object.keys(MICROSOFT_OPTIONAL_SCOPES),
  ...MICROSOFT_WORK_SYNC_SCOPES.personal,
  ...MICROSOFT_WORK_SYNC_SCOPES.org.filter((s) => s !== 'Sites.Read.All'),
];

const GRAPH_RESOURCE_PREFIX = /^https:\/\/graph\.microsoft\.com\//i;

/** "https://graph.microsoft.com/Mail.Send" / "mail.send" → "mail.send". */
export function normalizeMicrosoftScope(scope: string): string {
  return String(scope ?? '').trim().replace(GRAPH_RESOURCE_PREFIX, '').toLowerCase();
}

/** Split a token response's space-separated `scope` into normalized names (deduped, empties dropped). */
export function parseMicrosoftScopeString(scope: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const s of String(scope ?? '').split(/\s+/)) {
    const n = normalizeMicrosoftScope(s);
    if (n) out.add(n);
  }
  return [...out];
}

function isFeature(x: string): x is MicrosoftFeature {
  return (MICROSOFT_FEATURES as readonly string[]).includes(x);
}

/** Parse a comma/space list of feature names (unknown names dropped, order kept, deduped). */
export function parseMicrosoftFeatureList(raw: string | null | undefined): MicrosoftFeature[] {
  const out: MicrosoftFeature[] = [];
  for (const tok of String(raw ?? '').split(/[\s,]+/)) {
    const t = tok.trim().toLowerCase();
    if (isFeature(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * The feature groups the instance admin allows (MS_GRAPH_FEATURES). Unset or
 * blank = all four. A value with no recognised name ("none") = none.
 */
export function adminMicrosoftFeatures(env: NodeJS.ProcessEnv = process.env): MicrosoftFeature[] {
  const raw = env.MS_GRAPH_FEATURES;
  if (raw === undefined || String(raw).trim() === '') return [...MICROSOFT_FEATURES];
  return parseMicrosoftFeatureList(raw);
}

/** Optional (admin-consented) scopes the operator enabled with MS_GRAPH_EXTRA_SCOPES, canonical case. */
export function extraMicrosoftScopes(env: NodeJS.ProcessEnv = process.env): string[] {
  const wanted = new Set(parseMicrosoftScopeString(String(env.MS_GRAPH_EXTRA_SCOPES ?? '').replace(/,/g, ' ')));
  return Object.keys(MICROSOFT_OPTIONAL_SCOPES).filter((s) => wanted.has(normalizeMicrosoftScope(s)));
}

/**
 * The scope string for a consent request covering `features` (already
 * intersected with the admin's list by the caller): base scopes, each
 * feature's scopes, and any operator-enabled optional scope of those features.
 */
export function scopesForFeatures(features: readonly MicrosoftFeature[], env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [...MICROSOFT_BASE_SCOPES];
  for (const f of MICROSOFT_FEATURES) {
    if (!features.includes(f)) continue;
    for (const s of MICROSOFT_FEATURE_SCOPES[f]) if (!out.includes(s)) out.push(s);
  }
  for (const s of extraMicrosoftScopes(env)) {
    if (features.includes(MICROSOFT_OPTIONAL_SCOPES[s]) && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * Per-tool requirement: the feature group it belongs to and the scopes it
 * needs. `anyOf` groups: EVERY group must have at least one granted scope (a
 * broader grant — Files.ReadWrite.All for a read — satisfies a narrower need).
 * `human` = sends that need a human-attended turn (the gmail_send_email rule).
 */
export interface MicrosoftToolSpec {
  feature: MicrosoftFeature;
  anyOf: readonly (readonly string[])[];
  write: boolean;
  human?: boolean;
}

const MAIL_READ = ['Mail.Read', 'Mail.ReadWrite'];
const CAL_READ = ['Calendars.Read', 'Calendars.ReadWrite'];
const FILES_READ = ['Files.Read', 'Files.Read.All', 'Files.ReadWrite', 'Files.ReadWrite.All'];
const SITES_READ = ['Sites.Read.All', 'Sites.ReadWrite.All'];
const CHAT_READ = ['Chat.Read', 'Chat.ReadWrite'];

export const MICROSOFT_TOOL_SPECS: Readonly<Record<string, MicrosoftToolSpec>> = Object.freeze({
  // ── reads ──
  outlook_search_mail:       { feature: 'mail', anyOf: [MAIL_READ], write: false },
  outlook_read_mail:         { feature: 'mail', anyOf: [MAIL_READ], write: false },
  outlook_list_events:       { feature: 'calendar', anyOf: [CAL_READ], write: false },
  outlook_get_event:         { feature: 'calendar', anyOf: [CAL_READ], write: false },
  teams_list_teams:          { feature: 'teams', anyOf: [['Team.ReadBasic.All']], write: false },
  teams_list_channels:       { feature: 'teams', anyOf: [['Channel.ReadBasic.All']], write: false },
  teams_channel_messages:    { feature: 'teams', anyOf: [['ChannelMessage.Read.All']], write: false },
  teams_list_chats:          { feature: 'teams', anyOf: [['Chat.ReadBasic', ...CHAT_READ]], write: false },
  teams_chat_messages:       { feature: 'teams', anyOf: [CHAT_READ], write: false },
  onedrive_search_files:     { feature: 'files', anyOf: [FILES_READ], write: false },
  onedrive_read_file:        { feature: 'files', anyOf: [FILES_READ], write: false },
  sharepoint_search_files:   { feature: 'files', anyOf: [SITES_READ, ['Files.Read.All', 'Files.ReadWrite.All']], write: false },
  sharepoint_read_file:      { feature: 'files', anyOf: [['Files.Read.All', 'Files.ReadWrite.All', ...SITES_READ]], write: false },
  // ── writes ──
  outlook_send_mail:         { feature: 'mail', anyOf: [['Mail.Send']], write: true, human: true },
  outlook_reply:             { feature: 'mail', anyOf: [['Mail.Send']], write: true, human: true },
  outlook_create_draft:      { feature: 'mail', anyOf: [['Mail.ReadWrite']], write: true },
  outlook_create_event:      { feature: 'calendar', anyOf: [['Calendars.ReadWrite']], write: true },
  outlook_update_event:      { feature: 'calendar', anyOf: [['Calendars.ReadWrite']], write: true },
  teams_post_channel_message:{ feature: 'teams', anyOf: [['ChannelMessage.Send']], write: true, human: true },
  teams_send_chat_message:   { feature: 'teams', anyOf: [['ChatMessage.Send', 'Chat.ReadWrite']], write: true, human: true },
  onedrive_upload_file:      { feature: 'files', anyOf: [['Files.ReadWrite', 'Files.ReadWrite.All']], write: true },
});

export const MICROSOFT_TOOL_NAMES_ALL: readonly string[] = Object.keys(MICROSOFT_TOOL_SPECS);
export const MICROSOFT_READ_TOOL_NAMES: readonly string[] = MICROSOFT_TOOL_NAMES_ALL.filter((n) => !MICROSOFT_TOOL_SPECS[n].write);
export const MICROSOFT_WRITE_TOOL_NAMES: readonly string[] = MICROSOFT_TOOL_NAMES_ALL.filter((n) => MICROSOFT_TOOL_SPECS[n].write);
/** The Microsoft writes that need a human-attended turn (sends and posts). */
export const HUMAN_TURN_MICROSOFT_WRITES: ReadonlySet<string> = new Set(MICROSOFT_WRITE_TOOL_NAMES.filter((n) => MICROSOFT_TOOL_SPECS[n].human));

export function isMicrosoftToolName(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(MICROSOFT_TOOL_SPECS, name);
}

/**
 * Which scopes a tool still lacks on a connection ([] = ready). Each missing
 * entry names the scope THIS integration's consent would grant for it (what a
 * re-consent fixes), else the group's first option.
 */
export function missingMicrosoftScopesForTool(tool: string, granted: readonly string[] | null | undefined): string[] {
  const spec = MICROSOFT_TOOL_SPECS[tool];
  if (!spec) return [];
  const have = new Set((granted ?? []).map(normalizeMicrosoftScope));
  // What the FEATURE consent grants (AGT-8's work-sync scopes are requested only by the sync toggle, so never named here).
  const requestable = new Set([...MICROSOFT_BASE_SCOPES, ...MICROSOFT_FEATURES.flatMap((f) => MICROSOFT_FEATURE_SCOPES[f]), ...Object.keys(MICROSOFT_OPTIONAL_SCOPES)].map(normalizeMicrosoftScope));
  const missing: string[] = [];
  for (const group of spec.anyOf) {
    if (group.some((s) => have.has(normalizeMicrosoftScope(s)))) continue;
    missing.push(group.find((s) => requestable.has(normalizeMicrosoftScope(s))) ?? group[0]);
  }
  return missing;
}

/** True when every scope the feature group requests is granted on the connection. */
export function featureGranted(feature: MicrosoftFeature, granted: readonly string[] | null | undefined): boolean {
  const have = new Set((granted ?? []).map(normalizeMicrosoftScope));
  return MICROSOFT_FEATURE_SCOPES[feature].every((s) => have.has(normalizeMicrosoftScope(s)));
}

/** The feature group's scopes the connection lacks (canonical case). */
export function missingFeatureScopes(feature: MicrosoftFeature, granted: readonly string[] | null | undefined): string[] {
  const have = new Set((granted ?? []).map(normalizeMicrosoftScope));
  return MICROSOFT_FEATURE_SCOPES[feature].filter((s) => !have.has(normalizeMicrosoftScope(s)));
}

export interface MicrosoftFeatureState {
  id: MicrosoftFeature;
  label: string;
  /** The instance admin allows the group (MS_GRAPH_FEATURES). */
  adminEnabled: boolean;
  /** Every scope the group requests is granted on the connection. */
  granted: boolean;
  /** The user switched the group off for their connection. */
  userDisabled: boolean;
  /** Tools of this group run: admin-allowed, granted, not switched off. */
  enabled: boolean;
  missingScopes: string[];
}

/** Per-feature state for the status payload, the UI toggles and the integration-status block. Pure. */
export function microsoftFeatureView(
  granted: readonly string[],
  disabled: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): MicrosoftFeatureState[] {
  const admin = adminMicrosoftFeatures(env);
  return MICROSOFT_FEATURES.map((id) => {
    const adminEnabled = admin.includes(id);
    const isGranted = featureGranted(id, granted);
    const userDisabled = disabled.includes(id);
    return {
      id,
      label: MICROSOFT_FEATURE_LABELS[id],
      adminEnabled,
      granted: isGranted,
      userDisabled,
      enabled: adminEnabled && isGranted && !userDisabled,
      missingScopes: missingFeatureScopes(id, granted),
    };
  });
}

/** Canonical display form of a normalized scope ("mail.send" → "Mail.Send"); unknown names pass through. */
export function canonicalMicrosoftScope(scope: string): string {
  const n = normalizeMicrosoftScope(scope);
  return MICROSOFT_ALL_SCOPES.find((s) => normalizeMicrosoftScope(s) === n) ?? scope;
}
