/**
 * SUP-1 — the ACTION CATEGORIES a user's approval rules speak in.
 *
 * LEAF MODULE — no imports. agent.ts, platform-tools.ts and coding/tools.ts
 * reach it at the tool-dispatch seams, so it must stay import-light (the
 * machine-wake.ts discipline: a config/env import here would process.exit(1)
 * half the jest graph).
 *
 * WHAT A CATEGORY IS. Every tool that changes the world outside the chat is in
 * exactly one category (pinned by action-categories.test.ts against the real
 * tool tables: CONSEQUENTIAL_PLATFORM_TOOLS, the Google / connector write tools
 * and the ask-only destructive tools). A rule names a category (or one tool)
 * and a decision:
 *
 *   allow   — no confirmation on YOUR turn (the message you typed authorizes it)
 *   ask     — a confirm card; nothing happens until you click Confirm
 *   handoff — Digby prepares the draft and you do the final step yourself
 *
 * `builtin` is TODAY's behaviour on a human turn — what the account gets with
 * no rule at all (no-rules parity is pinned). `builtinNote` says the whole
 * built-in story in one line, including what scheduled runs do.
 *
 * NEVER-AUTO-APPROVABLE (`neverAutoApprovable`): payments, deleting data,
 * sharing publicly and changing account security / access. No rule — and no
 * instance setting — can make Digby do these without asking. The hard list is
 * NEVER_AUTO_APPROVABLE_CATEGORIES below; the resolver refuses `allow` for
 * them before it reads anything else.
 *
 * NOT on that list, on purpose: `saved_logins` (AGT-4's saved-login reuse).
 * Allow is permitted but never the default (builtin `ask`). A saved login is
 * the owner's own credential, typed only into the exact origin it was saved
 * for and never shown to the model, and signing in moves no money, deletes and
 * shares nothing and changes nobody's access: what the run does once signed in
 * is governed by its own categories. The product already lets the owner waive
 * the card per site ("Always for this site"); the hard list would take that
 * away. An admin who wants it always asked sets an instance floor.
 */

export const ACTION_DECISIONS = ['allow', 'ask', 'handoff'] as const;
export type ActionDecision = (typeof ACTION_DECISIONS)[number];
/** A custom (plain-language) rule can only make Digby MORE careful. */
export const CUSTOM_RULE_DECISIONS = ['ask', 'handoff'] as const;
export type CustomRuleDecision = (typeof CUSTOM_RULE_DECISIONS)[number];

export const ACTION_CATEGORY_IDS = [
  'email_send',
  'messages',
  'public_post',
  'calendar',
  'documents',
  'tasks',
  'agent_messages',
  'schedules',
  'coding_work',
  'saved_logins',
  'mcp_write',
  'plugin_tools',
  // SUP-7: phone calls and text messages Digby places (default ask; never auto-approved to a number never contacted before).
  'phone_call',
  'sms_send',
  'public_share',
  'account_security',
  'delete',
  'payments',
] as const;
export type ActionCategory = (typeof ACTION_CATEGORY_IDS)[number];

export interface ActionCategoryDef {
  id: ActionCategory;
  label: string;
  /** One line for Account → Approvals: what the category covers. */
  description: string;
  /** Today's decision on a human turn (no rule). */
  builtin: ActionDecision;
  /** Today's whole behaviour in one line (human turn AND scheduled runs). */
  builtinNote: string;
  /** Decisions a rule may choose for this category. */
  decisions: readonly ActionDecision[];
  /** Hard floor: no rule or setting can auto-approve it. */
  neverAutoApprovable: boolean;
  /** A content check runs before the action posts publicly. */
  contentCheck?: boolean;
  /**
   * An `allow` rule here also covers machine-triggered runs (schedules, hooks,
   * agent wakes). Every other category keeps the built-in rule on those runs.
   * Only `saved_logins`: an unattended run never signs in with a saved login
   * unless the owner's explicit Allow rule says so (a per-site "Always for this
   * site" does not reach it).
   */
  allowOnMachineRuns?: boolean;
}

/** The hard list. Never shrink it without an owner ruling. */
export const NEVER_AUTO_APPROVABLE_CATEGORIES: ReadonlySet<ActionCategory> = new Set<ActionCategory>([
  'payments',
  'delete',
  'public_share',
  'account_security',
]);

const ALL: readonly ActionDecision[] = ACTION_DECISIONS;
const TIGHT: readonly ActionDecision[] = ['ask', 'handoff'];

export const ACTION_CATEGORIES: readonly ActionCategoryDef[] = [
  {
    id: 'email_send', label: 'Sending email',
    description: 'Email Digby sends for you — from your Gmail or Outlook, or from Digby’s own address.',
    builtin: 'allow',
    builtinNote: 'Sends when you ask in chat. Scheduled and automatic runs never send from your Gmail or Outlook — they draft instead.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'messages', label: 'Direct messages',
    description: 'iMessages, Slack DMs, Discord DMs and Teams chat messages sent on your behalf.',
    builtin: 'allow',
    builtinNote: 'Sends when you ask in chat. Scheduled and automatic runs never send.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'public_post', label: 'Posting to channels and public feeds',
    description: 'Posts to Slack channels, Discord channels, Teams channels, X and meeting chats (an agent answering in a meeting). A content check runs first.',
    builtin: 'allow',
    builtinNote: 'Posts when you ask in chat, after a content check (secrets, personal data, anything inappropriate forces a confirm card). Scheduled runs never post.',
    decisions: ALL, neverAutoApprovable: false, contentCheck: true,
  },
  {
    id: 'calendar', label: 'Calendar changes',
    description: 'Creating Google Calendar events and creating or changing Outlook events (attendees get an invite).',
    builtin: 'allow',
    builtinNote: 'Creates the event when you ask, and in scheduled runs.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'documents', label: 'Documents and files',
    description: 'Creating or editing Google Docs, Sheets, Slides, Drive files, Gmail and Outlook drafts, OneDrive uploads, and Digby editing your notes.',
    builtin: 'allow',
    builtinNote: 'Writes when you ask, and in scheduled runs (your own files, reversible).',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'tasks', label: 'Tasks',
    description: 'Creating and updating Asana tasks.',
    builtin: 'allow',
    builtinNote: 'Creates or updates the task when you ask, and in scheduled runs.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'agent_messages', label: 'Messages to your other chats',
    description: 'Digby messaging, steering or stopping another of your chats, or a paired Digby instance.',
    builtin: 'ask',
    builtinNote: 'Asks with a confirm card, except a chat’s own sessions and chats you granted autonomy.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'schedules', label: 'Schedules',
    description: 'Creating, changing, pausing or cancelling scheduled runs.',
    builtin: 'ask',
    builtinNote: 'Runs at once for this chat when you ask; anything else asks with a confirm card.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'coding_work', label: 'Coding sessions',
    description: 'Starting coding sessions, importing repositories and setting up workspaces.',
    builtin: 'ask',
    builtinNote: 'Starts at once when you ask in chat; a scheduled run asks with a confirm card.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'saved_logins', label: 'Signing in with saved logins',
    description: 'Digby’s browser signing in to a site with a login you saved for it (Digby never sees the password). Hand off means you sign in yourself in the live browser.',
    builtin: 'ask',
    builtinNote: 'Asks with a card before each sign-in, unless you chose “Always for this site”. Scheduled and automatic runs always ask.',
    decisions: ALL, neverAutoApprovable: false, allowOnMachineRuns: true,
  },
  {
    id: 'mcp_write', label: 'Your MCP servers',
    description: 'Tools on MCP servers you added that change data.',
    builtin: 'allow',
    builtinNote: 'Follows the session’s permission mode: Auto runs them, Ask asks you, Plan blocks them.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'plugin_tools', label: 'Plugin tools',
    description: 'Tools from plugins your admin installed that change data. Plugin tools that only read are not affected.',
    builtin: 'allow',
    builtinNote: 'Follows the session’s permission mode: Auto runs them, Ask asks you, Plan blocks them. Scheduled and automatic runs are not offered them.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'phone_call', label: 'Phone calls',
    description: 'Calls Digby places from your Digby number (an agent’s number or your own): it says who it is, that it is an AI and that the call is transcribed.',
    builtin: 'ask',
    builtinNote: 'Asks with a card before every call. A call to a number you have never called or texted is never auto-approved, and emergency, N11, premium and short numbers are always blocked.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'sms_send', label: 'Text messages',
    description: 'Texts Digby sends from your Digby number, including replies to someone who texted it.',
    builtin: 'ask',
    builtinNote: 'Asks with a card before every new text (one recipient each). A first text to a number you never contacted is never auto-approved. Replies to someone who texted your Digby number are sent unless your rule says Ask.',
    decisions: ALL, neverAutoApprovable: false,
  },
  {
    id: 'public_share', label: 'Sharing publicly',
    description: 'Public share links for chats, canvases and projects.',
    builtin: 'ask',
    builtinNote: 'Always asks with a confirm card.',
    decisions: TIGHT, neverAutoApprovable: true,
  },
  {
    id: 'account_security', label: 'Access and account security',
    description: 'Autonomy grants, webhooks, project members and approving another chat’s requests.',
    builtin: 'ask',
    builtinNote: 'Always asks with a confirm card.',
    decisions: TIGHT, neverAutoApprovable: true,
  },
  {
    id: 'delete', label: 'Deleting data',
    description: 'Deleting chats, projects, files, canvases and knowledge documents.',
    builtin: 'ask',
    builtinNote: 'Always asks for your approval, even in Auto mode.',
    decisions: TIGHT, neverAutoApprovable: true,
  },
  {
    id: 'payments', label: 'Payments and purchases',
    description: 'Paying, buying, transferring or refunding money through a connected tool.',
    builtin: 'allow',
    builtinNote: 'Follows the session’s permission mode. A rule can only make Digby more careful here.',
    decisions: TIGHT, neverAutoApprovable: true,
  },
];

const CATEGORY_BY_ID = new Map<string, ActionCategoryDef>(ACTION_CATEGORIES.map((c) => [c.id, c]));

export function isActionCategory(x: unknown): x is ActionCategory {
  return typeof x === 'string' && CATEGORY_BY_ID.has(x);
}

export function categoryDef(id: ActionCategory): ActionCategoryDef {
  return CATEGORY_BY_ID.get(id)!;
}

export function isActionDecision(x: unknown): x is ActionDecision {
  return typeof x === 'string' && (ACTION_DECISIONS as readonly string[]).includes(x);
}

// ── Tool → category ──────────────────────────────────────────────────────────

/**
 * Every rule-governed built-in tool. Slack channel posts are refined per call
 * (a D… id is a DM → messages); the table holds the conservative class.
 */
export const TOOL_CATEGORY: Readonly<Record<string, ActionCategory>> = Object.freeze({
  // email
  gmail_send_email: 'email_send',
  send_email_as_digby: 'email_send',
  // direct messages
  imessage_send: 'messages',
  discord_send_dm: 'messages',
  // public posts (content check)
  x_post: 'public_post',
  slack_post_message: 'public_post',
  discord_send_message: 'public_post',
  signal_post_group_message: 'public_post',
  matrix_post_room_message: 'public_post',
  // calendar
  calendar_create_event: 'calendar',
  calendar_update_event: 'calendar',
  calendar_delete_event: 'calendar',
  calendar_rsvp_event: 'calendar',
  // documents / files
  gmail_create_draft: 'documents',
  gmail_manage_draft: 'documents',
  gmail_modify_labels: 'documents',
  gmail_trash_message: 'documents',
  gmail_insert_message: 'documents',
  docs_create_document: 'documents',
  docs_append_text: 'documents',
  sheets_create_spreadsheet: 'documents',
  sheets_write_values: 'documents',
  sheets_append_rows: 'documents',
  drive_upload_file: 'documents',
  drive_create_folder: 'documents',
  slides_create_presentation: 'documents',
  // Microsoft 365 (AGT-3) — every write maps (the categories pin covers MICROSOFT_WRITE_TOOL_NAMES
  // through INTEGRATION_WRITE_TOOL_NAMES). Teams channel posts are public posts (content check),
  // Teams chats are direct messages; drafts and uploads are documents, the gmail_create_draft rule.
  outlook_send_mail: 'email_send',
  outlook_reply: 'email_send',
  outlook_create_draft: 'documents',
  outlook_create_event: 'calendar',
  outlook_update_event: 'calendar',
  teams_post_channel_message: 'public_post',
  teams_send_chat_message: 'messages',
  // SUP-4: an agent's answer in a meeting's text chat (people outside the org may read it).
  meeting_chat_post: 'public_post',
  onedrive_upload_file: 'documents',
  // CHAT-15: Digby editing one of your notes in place (each edit is a revision you can undo).
  // create_note is not rule-governed — a new note is your own new content, like create_document.
  edit_note: 'documents',
  // Authorized local folders: writing a file inside an allowed local folder on the user's paired desktop.
  local_write_file: 'documents',
  // SUP-7 telephony: an outbound text / call (staged card id = the tool), and a reply to someone who texted the line.
  send_sms: 'sms_send',
  sms_reply: 'sms_send',
  place_phone_call: 'phone_call',
  // tasks
  asana_create_task: 'tasks',
  asana_update_task: 'tasks',
  // Digby-on-Digby: messages to other chats / instances
  send_chat_message: 'agent_messages',
  send_to_instance: 'agent_messages',
  dispatch_platform_task: 'agent_messages',
  set_chat_instructions: 'agent_messages',
  stop_run: 'agent_messages',
  answer_chat_question: 'agent_messages',
  // schedules
  schedule_message: 'schedules',
  update_schedule: 'schedules',
  cancel_schedule: 'schedules',
  pause_schedule: 'schedules',
  resume_schedule: 'schedules',
  // coding work
  start_coding_session: 'coding_work',
  configure_workspace: 'coding_work',
  import_repo: 'coding_work',
  // public sharing
  create_share_link: 'public_share',
  share_canvas: 'public_share',
  share_project: 'public_share',
  // access / account security
  set_chat_autonomy: 'account_security',
  // chat-capability-tools.ts: letting other people reach a chat; categorizeTool refines by kind.
  set_chat_capability: 'account_security',
  manage_agent: 'account_security',
  create_chat_webhook: 'account_security',
  add_project_member: 'account_security',
  remove_project_member: 'account_security',
  approve_request: 'account_security',
  set_model_role_fallback: 'account_security',
  gmail_manage_filter: 'account_security',
  gmail_update_vacation: 'account_security',
  gmail_manage_sharing_settings: 'account_security',
  manage_mcp_server: 'account_security',
  manage_custom_tool: 'account_security',
  manage_account_settings: 'account_security',
  // deleting data (the ask-only destructive tools)
  gmail_delete_message: 'delete',
  delete_chat: 'delete',
  delete_project: 'delete',
  remove_knowledge_document: 'delete',
  delete_canvas: 'delete',
  delete_document: 'delete',
  delete_chat_upload: 'delete',
  // AGT-4 saved-login reuse: the pending-confirmations `tool` id of its card
  // (browser-agent/saved-login-consent.ts SAVED_LOGIN_REUSE_CATEGORY).
  'browser.saved_login_reuse': 'saved_logins',
});

/** AGT-4: the action id a saved-login sign-in is evaluated (and its card staged) under. */
export const SAVED_LOGIN_REUSE_TOOL = 'browser.saved_login_reuse';

/**
 * Category of a `set_chat_capability` call by its change kind (mirrors
 * `chat-capabilities.types.ts` `chatCapabilityDirection`, kept inline so this
 * leaf has zero imports). Turning something off/pausing is never rule-governed
 * (`null`); letting other people in is `account_security`; templates are
 * `documents`; inbox watch / background resume are `schedules`.
 */
const CHAT_CAPABILITY_CATEGORY: Readonly<Record<string, ActionCategory | null>> = Object.freeze({
  'template.save': 'documents',
  'template.share': 'account_security',
  'reach.connect': 'account_security',
  'reach.disconnect': null,
  'inbox_watch.enable': 'schedules',
  'inbox_watch.disable': null,
  'team.publish': 'account_security',
  'team.unpublish': null,
  'background.pause': null,
  'background.resume': 'schedules',
  'identity.rename': null,
  'meeting.join': 'account_security',
});

/** The category of one `set_chat_capability` call (see `CHAT_CAPABILITY_CATEGORY`). */
export function chatCapabilityCategory(args: any): ActionCategory | null {
  let change = args?.change;
  if (typeof change === 'string') { try { change = JSON.parse(change); } catch { change = null; } }
  const kind = String(change?.kind ?? '');
  return Object.prototype.hasOwnProperty.call(CHAT_CAPABILITY_CATEGORY, kind) ? CHAT_CAPABILITY_CATEGORY[kind] : 'account_security';
}

/** User-added MCP tool names (`mcp_<server>_<tool>`). */
export function isUserMcpName(name: string): boolean {
  return /^mcp_[a-z0-9-]+_/i.test(name);
}

/**
 * ENG-9 instance plugin tool names (`plugin_<slug>_<tool>`). The same pattern
 * as plugins/plugin-tool-names.ts (kept inline: this file imports nothing);
 * action-categories.test.ts pins the two together.
 */
const PLUGIN_TOOL_RE = /^plugin_[a-z0-9]{1,12}_[a-z][a-z0-9_]*$/;
const CUSTOM_TOOL_RE = /^ctool_[a-z0-9][a-z0-9_]{0,47}$/;

// Name heuristics for MCP tools — CONSERVATIVE: a match only ever moves a tool
// INTO a never-auto-approvable class (more careful), never out of one.
const PAYMENT_RE = /(?:^|_)(pay|pays|payment|payments|payout|purchase|purchases|buy|checkout|charge|charges|refund|refunds|transfer|transfers|send_money|invoice_pay|subscribe|order|orders|place_order|withdraw|deposit)(?:_|$)/i;
const DELETE_RE = /(?:^|_)(delete|deletes|remove|removes|destroy|drop|purge|erase|wipe|truncate|archive_permanently)(?:_|$)/i;
const SECURITY_RE = /(?:^|_)(password|passwords|2fa|mfa|otp|security|permission|permissions|role|roles|credential|credentials|api_key|apikey|token|tokens|secret|secrets|grant|grants|revoke|invite_member|add_member|remove_member|share|sharing|acl)(?:_|$)/i;

/** The never-auto-approvable class a tool NAME reads as, else null. Conservative. */
function sensitiveClassOf(tail: string): ActionCategory | null {
  if (PAYMENT_RE.test(tail)) return 'payments';
  if (DELETE_RE.test(tail)) return 'delete';
  if (SECURITY_RE.test(tail)) return 'account_security';
  return null;
}

/**
 * The category of one tool call. Unknown tools → null (not rule-governed).
 * `args` refines per call: a Slack post to a D… id is a direct message.
 *
 * MCP and plugin tools are named by the tool's WRITE class: whether a call is
 * rule-governed at all is the tool's declared effect, read at the call site
 * (agent.ts gates only a tool whose MCP server / plugin manifest says it
 * changes data; a read-only one never reaches the rules). For a plugin tool
 * that is the manifest's `readOnly` flag (a `prompt` tool is read-only by
 * construction). See categorizePluginTool.
 */
export function categorizeTool(name: string, args?: any): ActionCategory | null {
  const n = String(name ?? '');
  if (n === 'slack_post_message') {
    const ch = String(args?.channel ?? '').trim();
    return /^D[A-Z0-9]{6,}$/.test(ch) ? 'messages' : 'public_post';
  }
  if (n === 'gmail_manage_draft' && args?.action === 'send') return 'email_send';
  if (n === 'set_chat_capability' && args && typeof args === 'object') return chatCapabilityCategory(args);
  const fixed = TOOL_CATEGORY[n];
  if (fixed) return fixed;
  if (isUserMcpName(n)) {
    return sensitiveClassOf(n.replace(/^mcp_[a-z0-9-]+_/i, '')) ?? 'mcp_write';
  }
  if (PLUGIN_TOOL_RE.test(n)) {
    return sensitiveClassOf(n.replace(/^plugin_[a-z0-9]{1,12}_/, '')) ?? 'plugin_tools';
  }
  if (CUSTOM_TOOL_RE.test(n)) {
    return sensitiveClassOf(n.replace(/^ctool_/, '')) ?? 'mcp_write';
  }
  return null;
}

/**
 * A plugin tool by its DECLARED EFFECT (the ENG-9 manifest): read-only → null
 * (not rule-governed — it changes nothing); changes data → its write class
 * (`plugin_tools`, or a never-auto-approvable class when the name reads as a
 * payment, a deletion or an access change, the user-MCP heuristics).
 */
export function categorizePluginTool(name: string, readOnly: boolean): ActionCategory | null {
  if (readOnly || !PLUGIN_TOOL_RE.test(String(name ?? ''))) return null;
  return categorizeTool(name);
}

/** Ordering by restrictiveness — a rule may only move a decision UP this scale unless it is an allowed `allow`. */
export const DECISION_RANK: Readonly<Record<ActionDecision | 'deny', number>> = Object.freeze({ allow: 0, ask: 1, handoff: 2, deny: 3 });

export const DECISION_LABEL: Readonly<Record<ActionDecision, string>> = Object.freeze({
  allow: 'Allow',
  ask: 'Ask',
  handoff: 'Hand off',
});
