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
  'mcp_write',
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
    description: 'Creating or editing Google Docs, Sheets, Slides, Drive files, Gmail and Outlook drafts, and OneDrive uploads.',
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
    id: 'mcp_write', label: 'Your MCP servers',
    description: 'Tools on MCP servers you added that change data.',
    builtin: 'allow',
    builtinNote: 'Follows the session’s permission mode: Auto runs them, Ask asks you, Plan blocks them.',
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
  // calendar
  calendar_create_event: 'calendar',
  // documents / files
  gmail_create_draft: 'documents',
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
  create_chat_webhook: 'account_security',
  add_project_member: 'account_security',
  remove_project_member: 'account_security',
  approve_request: 'account_security',
  set_model_role_fallback: 'account_security',
  // deleting data (the ask-only destructive tools)
  delete_chat: 'delete',
  delete_project: 'delete',
  remove_knowledge_document: 'delete',
  delete_canvas: 'delete',
  delete_document: 'delete',
  delete_chat_upload: 'delete',
});

/** User-added MCP tool names (`mcp_<server>_<tool>`). */
export function isUserMcpName(name: string): boolean {
  return /^mcp_[a-z0-9-]+_/i.test(name);
}

// Name heuristics for MCP tools — CONSERVATIVE: a match only ever moves a tool
// INTO a never-auto-approvable class (more careful), never out of one.
const PAYMENT_RE = /(?:^|_)(pay|pays|payment|payments|payout|purchase|purchases|buy|checkout|charge|charges|refund|refunds|transfer|transfers|send_money|invoice_pay|subscribe|order|orders|place_order|withdraw|deposit)(?:_|$)/i;
const DELETE_RE = /(?:^|_)(delete|deletes|remove|removes|destroy|drop|purge|erase|wipe|truncate|archive_permanently)(?:_|$)/i;
const SECURITY_RE = /(?:^|_)(password|passwords|2fa|mfa|otp|security|permission|permissions|role|roles|credential|credentials|api_key|apikey|token|tokens|secret|secrets|grant|grants|revoke|invite_member|add_member|remove_member|share|sharing|acl)(?:_|$)/i;

/**
 * The category of one tool call. Unknown tools → null (not rule-governed).
 * `args` refines per call: a Slack post to a D… id is a direct message.
 */
export function categorizeTool(name: string, args?: any): ActionCategory | null {
  const n = String(name ?? '');
  if (n === 'slack_post_message') {
    const ch = String(args?.channel ?? '').trim();
    return /^D[A-Z0-9]{6,}$/.test(ch) ? 'messages' : 'public_post';
  }
  const fixed = TOOL_CATEGORY[n];
  if (fixed) return fixed;
  if (isUserMcpName(n)) {
    const tail = n.replace(/^mcp_[a-z0-9-]+_/i, '');
    if (PAYMENT_RE.test(tail)) return 'payments';
    if (DELETE_RE.test(tail)) return 'delete';
    if (SECURITY_RE.test(tail)) return 'account_security';
    return 'mcp_write';
  }
  return null;
}

/** Ordering by restrictiveness — a rule may only move a decision UP this scale unless it is an allowed `allow`. */
export const DECISION_RANK: Readonly<Record<ActionDecision | 'deny', number>> = Object.freeze({ allow: 0, ask: 1, handoff: 2, deny: 3 });

export const DECISION_LABEL: Readonly<Record<ActionDecision, string>> = Object.freeze({
  allow: 'Allow',
  ask: 'Ask',
  handoff: 'Hand off',
});
