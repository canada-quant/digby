/**
 * Integration tool schemas + names — DEPENDENCY-FREE module.
 *
 * Split out of coding-integrations.ts so policy modules (roles.ts) and tests can
 * import the tool names without dragging in the env-dependent MCP wrapper chain
 * (github-mcp → token-manager → config/env throws without DATABASE_URL/REDIS_URL
 * in jest). The executor stays in coding-integrations.ts.
 */

/**
 * github_get_file_contents (fs-code-knowledge, 2026-10-22): github_search_code's
 * description has always said "use github_get_file_contents for a known path",
 * but no such tool was exposed — the pointer dangled, and a supervisor with no
 * worktree had no way to read a file on main before telling the owner a feature
 * did not exist. The read-only executor (github-mcp getFileContents → the
 * MCP server's octokit repos.getContent) already existed.
 * GITHUB_FILE_READ_TOOL_DISABLED=1 removes the tool AND the pointer to it.
 */
export function githubFileReadToolDisabled(): boolean { return process.env.GITHUB_FILE_READ_TOOL_DISABLED === '1'; }

/**
 * GitHub answers 404 both for a path that is missing AND for a repo / branch the
 * token cannot see (review 2026-10-22). github-mcp renders it as the text
 * "Error getting file <p>: Not Found - https://docs.github.com/…". Anchored on
 * the WHOLE answer (an optional "[GitHub File: …]" header line first) — a real
 * file's body never starts with it, so reading a file that merely quotes the
 * phrase is never mistaken for a miss.
 */
const GITHUB_FILE_NOT_FOUND_RE = /^\s*(?:\[GitHub File: [^\n]*\]\n)?\s*Error getting file\b[^\n]*\bNot Found\b/i;
export function isGitHubFileNotFoundText(text: string | null | undefined): boolean {
  return typeof text === 'string' && GITHUB_FILE_NOT_FOUND_RE.test(text);
}

/**
 * The line a github_get_file_contents 404 carries: the tool is THE existence
 * check, so a 404 must say it is not proof of absence and name the cheap
 * follow-up (list the parent directory — a readable listing proves the repo is
 * visible, so the miss is then about the path). null when the answer is no 404.
 */
export function githubFileNotFoundNote(answer: string, filePath: string): string | null {
  if (!isGitHubFileNotFoundText(answer)) return null;
  const p = String(filePath ?? '').replace(/\/+$/, '');
  const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
  return `[NOT PROOF OF ABSENCE] GitHub answers 404 both for a missing path and for a repo or branch the connected account(s) cannot see — NOT proof the code does not exist; list the parent directory (path "${parent}"${parent ? '' : ' — the repo root'}) to confirm the repo is readable, or search by content.`;
}

const GITHUB_FILE_READ_TOOL_SCHEMA = {
  type: 'function' as const,
  function: {
    name: 'github_get_file_contents', description: 'Read ONE file (or list a directory) from a GitHub repo the user\'s connected accounts can see — read-only. owner + repo + path; ref = branch / tag / sha (omit for the repo\'s default branch). The direct existence check: read the file on main before saying any code or feature does not exist — a code-search miss is never proof of absence, and neither is a 404 alone (GitHub answers 404 for a repo the account cannot see too; list the parent directory to tell them apart).',
    parameters: { type: 'object', properties: { owner: { type: 'string', description: 'GitHub owner or organization (user/org login, e.g. "acme").' }, repo: { type: 'string', description: 'Repository name WITHOUT the owner prefix (e.g. "app", not "acme/app").' }, path: { type: 'string', description: 'Repo-relative path ("" or "/" lists the root).' }, ref: { type: 'string', description: 'Branch, tag or commit sha. Omit for the default branch.' } }, required: ['owner', 'repo', 'path'] },
  },
};

export const INTEGRATION_TOOL_SCHEMA = [
  {
    type: 'function' as const,
    function: {
      name: 'github_search_code', description: 'Search code across the user\'s connected GitHub accounts. Plain queries are auto-scoped to the connected accounts\' repos (user + orgs, incl. forks); add explicit repo:/org:/user: qualifiers to target specific repos. GitHub\'s code-search index covers each repo\'s default branch only and does not include every private repo — a 0-result response can mean "not indexed"' + (githubFileReadToolDisabled() ? '.' : '; use github_get_file_contents for a known path.'),
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  ...(githubFileReadToolDisabled() ? [] : [GITHUB_FILE_READ_TOOL_SCHEMA]),
  {
    type: 'function' as const,
    function: {
      name: 'github_list_issues', description: 'List issues in a GitHub repo (owner/repo). Total is the TRUE match count; when more entries match than shown, the output marks "(showing first N of M — TRUNCATED)" — GitHub\'s issue list interleaves pull-request entries (skipped from the rows), so an issue absent from a truncated listing is NOT evidence it closed or vanished (check github_get_issue). perPage widens the window (default 10, max 30).',
      parameters: { type: 'object', properties: { owner: { type: 'string', description: 'GitHub owner or organization (user/org login, e.g. "acme").' }, repo: { type: 'string', description: 'Repository name WITHOUT the owner prefix (e.g. "app", not "acme/app").' }, state: { type: 'string', enum: ['open', 'closed', 'all'] }, perPage: { type: 'number', description: 'Rows to show (window size; default 10, max 30 — Total always reports the true match count)' } }, required: ['owner', 'repo'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'github_get_issue', description: 'Read one GitHub issue (owner/repo + number).',
      parameters: { type: 'object', properties: { owner: { type: 'string', description: 'GitHub owner or organization (user/org login, e.g. "acme").' }, repo: { type: 'string', description: 'Repository name WITHOUT the owner prefix (e.g. "app", not "acme/app").' }, number: { type: 'number' } }, required: ['owner', 'repo', 'number'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'github_list_prs', description: 'List pull requests in a GitHub repo (owner/repo). Total is the TRUE match count; when more PRs match than shown, the output marks "(showing first N of M — TRUNCATED)" — a PR absent from a truncated listing is NOT evidence it closed, merged or vanished (check github_get_pull_request / github_get_issue). perPage widens the window (default 10, max 30).',
      parameters: { type: 'object', properties: { owner: { type: 'string', description: 'GitHub owner or organization (user/org login, e.g. "acme").' }, repo: { type: 'string', description: 'Repository name WITHOUT the owner prefix (e.g. "app", not "acme/app").' }, state: { type: 'string', enum: ['open', 'closed', 'all'] }, perPage: { type: 'number', description: 'Rows to show (window size; default 10, max 30 — Total always reports the true match count)' } }, required: ['owner', 'repo'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'gmail_search', description: 'Search the user\'s Gmail (e.g. a thread describing the task). PAGINATED: every answer is marked [COMPLETE …] or [INCOMPLETE — N match(es) NOT shown]; resend the SAME query with offset=<the one the marker names> to retrieve the rest. An [INCOMPLETE] answer is a PARTIAL sample — never report "no email" / "inbox quiet" / "nothing new" from it; an absence claim needs either a [COMPLETE] answer or a real "No messages found". With several connected Google accounts an unlabeled search fans out across ALL of them (one section per account; offsets are per-account) — pass `label` to scope the search to the matching account(s).',
      parameters: {
        type: 'object',
        properties: {
          query:  { type: 'string' },
          limit:  { type: 'number', description: 'Max messages to return in this page (default 25, max 300). The total match count is always reported.' },
          offset: { type: 'number', description: 'Skip this many matches and return the next `limit` (default 0) — the pagination handle an [INCOMPLETE] answer names.' },
          label:  { type: 'string', description: 'Connected Google account to search — the bare label, the email, or the "Label (email)" shown in gmail_search section headers (case-insensitive). Omit to search every connected account.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'drive_search', description: 'Search the user\'s Google Drive for docs/specs. Searches every connected account (results labeled "--- Label (email) ---") unless a label narrows it to one.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, label: { type: 'string', description: 'Connected Google account to search — the bare label, the email, or the "Label (email)" shown in section headers (case-insensitive). Omit to search all accounts.' } }, required: ['query'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'slack_search', description: 'Search the user\'s Slack messages for context (a thread/spec).',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'asana_search', description: 'Search the user\'s Asana tasks (the ticket for this work).',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'gmail_get_message', description: 'Read one Gmail message by ID (IDs come from gmail_search). The read also reports thread direction — who sent the LAST message on the thread — and warns explicitly when the user\'s own reply is the latest (awaiting the counterparty): do not draft another outbound message on that thread unless the user explicitly asks for one.',
      parameters: { type: 'object', properties: { messageId: { type: 'string' }, label: { type: 'string', description: 'Connected Google account to read from — the bare label, the email, or the "Label (email)" shown in gmail_search section headers (case-insensitive). Omit to try every connected account (message IDs are account-specific).' } }, required: ['messageId'] },
    },
  },
  {
    // Ticket 3cb07f6e: the raw-HTML half of the messageId→PDF route. The result
    // is the HTML document verbatim — the agent passes it to capture_page_pdf's
    // `html` input. A READ tool (quota-retry + wait-bound membership are both
    // derived from this registry's read set).
    type: 'function' as const,
    function: {
      name: 'gmail_get_message_html', description: 'Retrieve the RAW HTML body of one Gmail message (the text/html part the sender\'s mail client renders — tables, styling, layout; IDs come from gmail_search). On success the ENTIRE tool result IS the raw HTML document, verbatim — feed it straight to capture_page_pdf\'s `html` input to get a PDF fileId, or to any other renderer. gmail_get_message returns extracted TEXT instead: use that for reading, use THIS when the rendered layout matters (email receipts, invoices, confirmations). Plain-text-only messages and bodies over the ~2MB cap return a plain-text error line instead, never a truncated document.',
      parameters: { type: 'object', properties: { messageId: { type: 'string' }, label: { type: 'string', description: 'Connected Google account to read from — the bare label, the email, or the "Label (email)" shown in gmail_search section headers (case-insensitive). Omit to try every connected account (message IDs are account-specific).' } }, required: ['messageId'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'gmail_get_attachment', description: 'Download a Gmail attachment. Prefer filename (the stable handle — attachmentIds rotate on every fetch and expire within ~2 minutes, so an attachmentId listed earlier usually fails). Text files return inline text; PDF/DOCX return extracted text; image attachments (HEIC/JPG/PNG…) return a vision-model description of what they show; other binaries return base64 JSON. With saveTo:"file" the ORIGINAL bytes are instead saved server-side as a Digby generated file (owner-scoped, on the Files page) and only the fileId is returned — use that fileId with the Gmail write tools\' attachments {fileId} form, add_knowledge_file, fill_pdf_form and update_document (the saved row holds the original bytes, not extracted text); no base64 enters the conversation.',
      parameters: { type: 'object', properties: { messageId: { type: 'string' }, filename: { type: 'string', description: 'Attachment filename exactly as listed by gmail_search / gmail_get_message — the preferred, stable handle.' }, attachmentId: { type: 'string', description: 'Only works immediately (within ~2 minutes) after the fetch that listed it.' }, saveTo: { type: 'string', enum: ['file'], description: 'Save the ORIGINAL attachment bytes as a Digby generated file and return its fileId (instead of inlining text/base64). Binary attachments only — a text-like answer refuses with guidance. Use this when the document itself must be attached, merged into a bundle, or shown on the Files page.' }, label: { type: 'string', description: 'Connected Google account to read from — the bare label, the email, or the "Label (email)" from section headers (case-insensitive). Omit to try every connected account.' } }, required: ['messageId'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'gmail_list_drafts', description: 'List Gmail drafts across connected accounts, or read one full draft when draftId is given.',
      parameters: { type: 'object', properties: { maxResults: { type: 'number', description: 'Max drafts to return (default 20, max 50).' }, draftId: { type: 'string', description: 'Optional draftId to read one draft in full.' }, label: { type: 'string', description: 'Connected Google account (bare label or email). Omit for all connected accounts.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'gmail_list_labels', description: 'List all Gmail system and user labels (with labelIds for gmail_modify_labels / gmail_manage_filter).',
      parameters: { type: 'object', properties: { label: { type: 'string', description: 'Connected Google account (bare label or email). Omit for all connected accounts.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'gmail_list_filters', description: 'List all Gmail inbox filters (matching criteria, actions, and filterIds).',
      parameters: { type: 'object', properties: { label: { type: 'string', description: 'Connected Google account (bare label or email). Omit for all connected accounts.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'gmail_get_settings', description: 'Read Gmail account settings: vacation auto-responder, Send-As aliases, forwarding addresses, auto-forwarding config, and email delegates.',
      parameters: { type: 'object', properties: { section: { type: 'string', enum: ['all', 'vacation', 'send_as', 'forwarding', 'auto_forwarding', 'delegates'], description: 'Which settings section to read (default all).' }, label: { type: 'string', description: 'Connected Google account (bare label or email). Omit for all connected accounts.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'calendar_list_events', description: 'List upcoming Google Calendar events (default: next 7 days).',
      parameters: { type: 'object', properties: { daysAhead: { type: 'number' }, maxResults: { type: 'number' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'calendar_free_busy', description: 'Check Google Calendar free/busy availability for a time window (busy intervals and free slots across connected accounts, or a single labeled account).',
      parameters: {
        type: 'object',
        properties: {
          timeMin:     { type: 'string', description: 'Window start (ISO 8601 datetime).' },
          timeMax:     { type: 'string', description: 'Window end (ISO 8601 datetime).' },
          calendarIds: { type: 'array', items: { type: 'string' }, description: 'Calendar IDs to check (defaults to ["primary"]).' },
          timeZone:    { type: 'string', description: 'Optional IANA timezone (e.g. "America/New_York") for interval formatting.' },
          label:       { type: 'string', description: 'Connected Google account to check (bare label or email). Omit to check all connected accounts.' },
        },
        required: ['timeMin', 'timeMax'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      // Mac-agent calendar read (ticket 1ea9a120) — DISTINCT from the Google
      // connector above on purpose: the agent dispatch command it carries is
      // 'calendar_list_events' (the macos-app 0.7.0 command name), but the
      // LLM-facing name must not collide with the Google tool.
      name: 'mac_calendar_list_events', description: 'List upcoming macOS Calendar.app events (default: next 7 days) from the user\'s paired Mac — Apple Calendar / EventKit, NOT Google Calendar. Optional device picks which paired Mac when several are paired.',
      parameters: { type: 'object', properties: { daysAhead: { type: 'number', description: 'Days lookback from today (default 7).' }, device: { type: 'string', description: 'Which paired Mac to read from (its label, e.g. "MacBook Pro"), when several Macs are paired. Omit to use the default Mac.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'drive_get_doc', description: 'Read the text content of a Google Doc (IDs come from drive_search).',
      parameters: { type: 'object', properties: { documentId: { type: 'string' }, label: { type: 'string', description: 'Connected Google account to read from — the bare label, the email, or the "Label (email)" from section headers (case-insensitive). Omit to try every connected account.' } }, required: ['documentId'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'sheets_get_data', description: 'Read data from a Google Sheet (optional A1 range).',
      parameters: { type: 'object', properties: { spreadsheetId: { type: 'string' }, range: { type: 'string' }, label: { type: 'string', description: 'Connected Google account to read from — the bare label, the email, or the "Label (email)" from section headers (case-insensitive). Omit to try every connected account.' } }, required: ['spreadsheetId'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'slack_list_channels', description: 'List the user\'s Slack channels AND DMs/group-DMs (IDs come from here). Follows Slack pagination to the end of the workspace; the output ends with per-type counts and a [COMPLETE]/[INCOMPLETE] marker.',
      parameters: { type: 'object', properties: { types: { type: 'string', description: 'Comma-separated Slack conversation types to list. Default: public_channel,private_channel,im,mpim (everything). Use e.g. "im,mpim" for DMs only.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'slack_get_channel_history', description: 'Read recent messages from a Slack channel (name or ID).',
      parameters: { type: 'object', properties: { channel: { type: 'string' }, limit: { type: 'number' } }, required: ['channel'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'discord_list_guilds', description: 'List Discord servers (guilds) the bot is a member of — start here, then discord_list_channels.',
      parameters: { type: 'object', properties: { limit: { type: 'number', description: 'Max guilds to return (default 50, max 200).' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'discord_list_channels', description: 'List channels in a Discord server with types and topics (guildId from discord_list_guilds).',
      parameters: { type: 'object', properties: { guildId: { type: 'string', description: 'Guild (server) ID.' } }, required: ['guildId'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'discord_channel_history', description: 'Read recent messages in a Discord channel (newest first); `before` (a snowflake message ID) paginates older.',
      parameters: { type: 'object', properties: { channelId: { type: 'string', description: 'Channel ID from discord_list_channels.' }, limit: { type: 'number', description: 'Max messages (default 20, max 100).' }, before: { type: 'string', description: 'Snowflake message ID: return messages older than it.' } }, required: ['channelId'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'discord_list_dms', description: 'List DM channels open with the Discord bot (a user must DM the bot first to open one).',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'discord_scrape_channel', description: 'Scrape up to 2000 messages of full Discord channel history (paginated, rate-limit aware) — for bulk context gathering.',
      parameters: { type: 'object', properties: { channelId: { type: 'string' }, maxMessages: { type: 'number', description: 'Max messages to collect (default 500, hard cap 2000).' }, before: { type: 'string', description: 'Snowflake message ID: only collect messages older than it.' } }, required: ['channelId'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'asana_list_tasks', description: 'List the user\'s assigned Asana tasks.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'asana_list_projects', description: 'List the user\'s Asana projects.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'x_search', description: 'Search X (Twitter) posts.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'x_get_user_profile', description: 'Read an X (Twitter) user profile.',
      parameters: { type: 'object', properties: { username: { type: 'string' } }, required: ['username'] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'x_get_trends', description: 'Get trending topics on X (Twitter).',
      parameters: { type: 'object', properties: { woeid: { type: 'string' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'xero_get_organisation', description: 'Get the user\'s Xero organisation info.',
      parameters: { type: 'object', properties: { label: { type: 'string', description: 'Connected Xero account to use — the bare label, the org name, or the "Label (Org name)" shown in account lists. Omit to use the first-connected (default) account.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'xero_get_contacts', description: 'List Xero contacts (customers/suppliers).',
      parameters: { type: 'object', properties: { search: { type: 'string' }, label: { type: 'string', description: 'Connected Xero account to read from — the bare label, the org name, or the "Label (Org name)" shown in account lists. Omit to use the first-connected (default) account.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'xero_get_invoices', description: 'List Xero sales invoices (optional status filter, e.g. DRAFT / AUTHORISED / PAID).',
      parameters: { type: 'object', properties: { status: { type: 'string' }, label: { type: 'string', description: 'Connected Xero account to read from — the bare label, the org name, or the "Label (Org name)" shown in account lists. Omit to use the first-connected (default) account.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'plaid_get_accounts', description: 'List the user\'s linked bank accounts.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'plaid_get_balances', description: 'Get balances for the user\'s linked bank accounts.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'plaid_get_transactions', description: 'Get bank transactions for the user\'s linked accounts. Optional `days` lookback (default 30). Paginate with `offset` (items to skip, default 0) and `limit` (page size, default 50, max 500) — each institution\'s header reports its own window `total` plus the `offset`/`limit` used, so request successive pages until you have collected each institution\'s `total`. A count-only summary is available with `limit: 0`.',
      parameters: { type: 'object', properties: { days: { type: 'number', description: 'Days lookback, default 30.' }, offset: { type: 'number', description: 'Items to skip before the returned page (default 0). Use with limit to page through history beyond the newest items.' }, limit: { type: 'number', description: 'Page size: default 50, max 500. Use 0 for a count-only summary (total in window) with no transaction rows.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'imessage_list_chats', description: 'List recent iMessage/SMS chats (needs the paired Mac bridge online). Optional `device` names which paired Mac to use (label like "MacBook Pro") when several are paired.',
      parameters: { type: 'object', properties: { limit: { type: 'number' }, device: { type: 'string', description: 'Which paired Mac to read from (its label), when several Macs are paired. Omit to use the default Mac.' } } },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'imessage_get_messages', description: 'Read messages from an iMessage/SMS chat (needs the paired Mac bridge online). Optional `device` names which paired Mac to use when several are paired.',
      parameters: { type: 'object', properties: { chat: { type: 'string' }, limit: { type: 'number' }, device: { type: 'string', description: 'Which paired Mac to read from (its label), when several Macs are paired. Omit to use the default Mac.' } }, required: ['chat'] },
    },
  },
];

// ── Google WRITE tools (2026-09-23, owner: "add all of that") ─────────────────
// Every write takes an optional `label` (which connected Google account); with
// several accounts and no label the executor refuses and lists them. Results
// come back as a JSON envelope {ok, tool, ids, message} so the action verifier
// and receipts can vouch for "I created the sheet" claims. Machine-triggered
// runs may NOT send email (human-turn anchor, see coding-integrations.ts).
// GOOGLE_WRITE_TOOLS_DISABLED=1 removes them from every schema.
const LABEL = { label: { type: 'string', description: 'Which connected Google account (bare label or email). Required when more than one is connected.' } };
const ROWS = { type: 'array', items: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } }, description: 'Rows of cells (first row may be a header).' };
// Gmail attachments (ticket 0b5808cf): each item uses EXACTLY ONE source form —
// { messageId, filename } fetches an existing Gmail attachment from the user's
// mailbox server-side (the usual case — the docs are already in Gmail), { fileId }
// / { chatFileId } attach a Digby generated file or chat upload, { filename, base64 }
// carries inline bytes. The backend resolves every form before the write; one
// unresolvable item refuses the whole call (an email never promises attachments
// it does not carry). Max 10 attachments, 25MB per item / 24MB total.
const GMAIL_ATTACHMENTS = { type: 'array', description: 'Files to attach (multipart/mixed). Each item is ONE of: { messageId, filename } (a Gmail attachment fetched server-side — messageId from gmail_search / gmail_get_message), { fileId } (Digby generated-file id), { chatFileId } (chat upload id), or { filename, base64, mimeType? } (raw bytes). All items must resolve or the whole write is refused.', items: { type: 'object', properties: { messageId: { type: 'string', description: 'Gmail message id that holds the attachment' }, filename: { type: 'string', description: 'Attachment filename (mailbox form: the filename as listed by gmail_get_message; inline form: the name to give the file)' }, attachmentId: { type: 'string', description: 'Optional Gmail attachment id (more precise than filename)' }, fileId: { type: 'string', description: 'Digby generated-file id' }, chatFileId: { type: 'string', description: 'Digby chat-upload id' }, base64: { type: 'string', description: 'Raw base64 content (inline form only)' }, mimeType: { type: 'string', description: 'Optional MIME type' } } } };
export function googleWriteToolsDisabled(): boolean { return process.env.GOOGLE_WRITE_TOOLS_DISABLED === '1'; }
export const GOOGLE_WRITE_TOOL_SCHEMA = [
  { type: 'function' as const, function: { name: 'gmail_send_email', description: 'Send an email from the user\'s connected Gmail account. Only on a human-attended turn — the user asked for this send in THIS conversation. Confirm recipient + intent in your reply.', parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string', description: 'Plain-text body' }, cc: { type: 'string' }, bcc: { type: 'string' }, attachments: GMAIL_ATTACHMENTS, ...LABEL }, required: ['to', 'subject', 'body'] } } },
  { type: 'function' as const, function: { name: 'gmail_create_draft', description: 'Create a Gmail DRAFT (not sent) and return its exact draftId. Prefer this over [SEND_EMAIL] cards whenever Gmail is connected and the user asks to draft an email. For sensitive personal, medical, financial, or legal absences, use neutral wording ("a prior commitment" / "an unavoidable conflict") — never name the sensitive category unless the user explicitly asks to disclose it.', parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, attachments: GMAIL_ATTACHMENTS, ...LABEL }, required: ['to', 'subject', 'body'] } } },
  { type: 'function' as const, function: { name: 'gmail_manage_draft', description: 'Update, send, or delete an existing Gmail draft by draftId (from gmail_list_drafts / gmail_create_draft). On action="update", omitted to/subject/body preserve existing draft values. Sending requires a human-attended turn.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['update', 'send', 'delete'] }, draftId: { type: 'string' }, to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, cc: { type: 'string' }, bcc: { type: 'string' }, attachments: GMAIL_ATTACHMENTS, ...LABEL }, required: ['action', 'draftId'] } } },
  { type: 'function' as const, function: { name: 'gmail_modify_labels', description: 'Add or remove labels on a Gmail message (e.g. remove INBOX to archive, remove UNREAD to mark read, add STARRED), or create/delete a user label.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['modify_message', 'create_label', 'delete_label'] }, messageId: { type: 'string' }, addLabelIds: { type: 'array', items: { type: 'string' } }, removeLabelIds: { type: 'array', items: { type: 'string' } }, name: { type: 'string', description: 'New label name (for create_label).' }, labelId: { type: 'string', description: 'Label ID to delete (for delete_label).' }, ...LABEL }, required: ['action'] } } },
  { type: 'function' as const, function: { name: 'gmail_trash_message', description: 'Move a Gmail message to Trash, or restore it from Trash when untrash is true.', parameters: { type: 'object', properties: { messageId: { type: 'string' }, untrash: { type: 'boolean' }, ...LABEL }, required: ['messageId'] } } },
  { type: 'function' as const, function: { name: 'gmail_delete_message', description: 'Permanently delete a Gmail message by ID (immediately bypasses Trash; irreversible). Only on a human-attended turn where the user explicitly requested permanent deletion.', parameters: { type: 'object', properties: { messageId: { type: 'string' }, ...LABEL }, required: ['messageId'] } } },
  { type: 'function' as const, function: { name: 'gmail_insert_message', description: 'Insert/import an email directly into the user\'s Gmail mailbox without sending over SMTP (e.g. filing a digest or archiving a record).', parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, from: { type: 'string' }, cc: { type: 'string' }, bcc: { type: 'string' }, labelIds: { type: 'array', items: { type: 'string' } }, internalDateSource: { type: 'string', enum: ['receivedTime', 'dateHeader'] }, attachments: GMAIL_ATTACHMENTS, ...LABEL }, required: ['to', 'subject', 'body'] } } },
  { type: 'function' as const, function: { name: 'gmail_manage_filter', description: 'Create or delete a Gmail inbox filter (criteria + actions). Only on a human-attended turn.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['create', 'delete'] }, filterId: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, subject: { type: 'string' }, query: { type: 'string' }, negatedQuery: { type: 'string' }, hasAttachment: { type: 'boolean' }, addLabelIds: { type: 'array', items: { type: 'string' } }, removeLabelIds: { type: 'array', items: { type: 'string' } }, forward: { type: 'string' }, ...LABEL }, required: ['action'] } } },
  { type: 'function' as const, function: { name: 'gmail_update_vacation', description: 'Enable, update, or disable the Gmail out-of-office vacation auto-responder. Only on a human-attended turn.', parameters: { type: 'object', properties: { enableAutoReply: { type: 'boolean' }, responseSubject: { type: 'string' }, responseBodyPlainText: { type: 'string' }, restrictToContacts: { type: 'boolean' }, restrictToDomain: { type: 'boolean' }, startTime: { type: 'string' }, endTime: { type: 'string' }, ...LABEL }, required: ['enableAutoReply'] } } },
  { type: 'function' as const, function: { name: 'gmail_manage_sharing_settings', description: 'Manage sensitive Gmail sharing/routing settings: Send-As aliases, forwarding addresses, auto-forwarding, and email delegates. Only on a human-attended turn where the user explicitly asked for the change.', parameters: { type: 'object', properties: { resource: { type: 'string', enum: ['send_as', 'forwarding_address', 'auto_forwarding', 'delegate'] }, action: { type: 'string', enum: ['create', 'update', 'delete'] }, sendAsEmail: { type: 'string' }, displayName: { type: 'string' }, replyToAddress: { type: 'string' }, signature: { type: 'string' }, isDefault: { type: 'boolean' }, treatAsAlias: { type: 'boolean' }, forwardingEmail: { type: 'string' }, enabled: { type: 'boolean' }, disposition: { type: 'string', enum: ['leaveInInbox', 'archive', 'trash', 'markRead'] }, delegateEmail: { type: 'string' }, ...LABEL }, required: ['resource', 'action'] } } },
  { type: 'function' as const, function: { name: 'calendar_create_event', description: 'Create a Google Calendar event (ISO 8601 datetimes, or YYYY-MM-DD for all-day).', parameters: { type: 'object', properties: { summary: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, description: { type: 'string' }, location: { type: 'string' }, attendees: { type: 'array', items: { type: 'string' } }, ...LABEL }, required: ['summary', 'start', 'end'] } } },
  { type: 'function' as const, function: { name: 'calendar_update_event', description: 'Update an existing Google Calendar event by eventId (from calendar_list_events). Pass only fields to change; ISO 8601 datetimes or YYYY-MM-DD for all-day.', parameters: { type: 'object', properties: { eventId: { type: 'string' }, calendarId: { type: 'string', description: 'Calendar ID (default "primary").' }, summary: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, description: { type: 'string' }, location: { type: 'string' }, attendees: { type: 'array', items: { type: 'string' } }, sendUpdates: { type: 'string', enum: ['all', 'externalOnly', 'none'], description: 'Who receives update notifications.' }, ...LABEL }, required: ['eventId'] } } },
  { type: 'function' as const, function: { name: 'calendar_delete_event', description: 'Delete or cancel a Google Calendar event by eventId (from calendar_list_events). Only on a human-attended turn where the user asked to delete or cancel it.', parameters: { type: 'object', properties: { eventId: { type: 'string' }, calendarId: { type: 'string', description: 'Calendar ID (default "primary").' }, sendUpdates: { type: 'string', enum: ['all', 'externalOnly', 'none'], description: 'Who receives cancellation notices.' }, ...LABEL }, required: ['eventId'] } } },
  { type: 'function' as const, function: { name: 'calendar_rsvp_event', description: 'Respond (RSVP) to a Google Calendar invitation as accepted, declined, or tentative, preserving all other attendees.', parameters: { type: 'object', properties: { eventId: { type: 'string' }, responseStatus: { type: 'string', enum: ['accepted', 'declined', 'tentative'] }, calendarId: { type: 'string', description: 'Calendar ID (default "primary").' }, comment: { type: 'string', description: 'Optional response note.' }, sendUpdates: { type: 'string', enum: ['all', 'externalOnly', 'none'], description: 'Who receives RSVP notifications.' }, ...LABEL }, required: ['eventId', 'responseStatus'] } } },
  { type: 'function' as const, function: { name: 'docs_create_document', description: 'Create a new Google Doc with a title and optional plain-text body; returns documentId + link.', parameters: { type: 'object', properties: { title: { type: 'string' }, bodyText: { type: 'string' }, ...LABEL }, required: ['title'] } } },
  { type: 'function' as const, function: { name: 'docs_append_text', description: 'Append plain text to the end of an existing Google Doc (documentId from drive_search / docs_create_document).', parameters: { type: 'object', properties: { documentId: { type: 'string' }, text: { type: 'string' }, ...LABEL }, required: ['documentId', 'text'] } } },
  { type: 'function' as const, function: { name: 'sheets_create_spreadsheet', description: 'Create a new Google Sheet with optional initial rows written from A1; returns spreadsheetId + link.', parameters: { type: 'object', properties: { title: { type: 'string' }, rows: ROWS, sheetTitle: { type: 'string' }, ...LABEL }, required: ['title'] } } },
  { type: 'function' as const, function: { name: 'sheets_write_values', description: 'Overwrite an A1 range of an existing Google Sheet with rows (e.g. range "Sheet1!A1:C10").', parameters: { type: 'object', properties: { spreadsheetId: { type: 'string' }, range: { type: 'string' }, rows: ROWS, ...LABEL }, required: ['spreadsheetId', 'range', 'rows'] } } },
  { type: 'function' as const, function: { name: 'sheets_append_rows', description: 'Append rows after the last data row of a sheet (range = sheet name, e.g. "Sheet1").', parameters: { type: 'object', properties: { spreadsheetId: { type: 'string' }, range: { type: 'string' }, rows: ROWS, ...LABEL }, required: ['spreadsheetId', 'rows'] } } },
  { type: 'function' as const, function: { name: 'drive_upload_file', description: 'Upload text content to Google Drive as a file (optionally into a folder; convertTo doc|sheet|slides makes a native Google file).', parameters: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' }, mimeType: { type: 'string', description: 'text/plain (default), text/markdown, text/csv, text/html…' }, folderId: { type: 'string' }, convertTo: { type: 'string', enum: ['doc', 'sheet', 'slides'] }, ...LABEL }, required: ['name', 'content'] } } },
  { type: 'function' as const, function: { name: 'drive_create_folder', description: 'Create a Google Drive folder (optionally inside a parent folder).', parameters: { type: 'object', properties: { name: { type: 'string' }, parentId: { type: 'string' }, ...LABEL }, required: ['name'] } } },
  { type: 'function' as const, function: { name: 'slides_create_presentation', description: 'Create a Google Slides deck from a title and slides (each: title, body and/or bullets).', parameters: { type: 'object', properties: { title: { type: 'string' }, slides: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' }, bullets: { type: 'array', items: { type: 'string' } } } } }, ...LABEL }, required: ['title'] } } },
];
export const GOOGLE_WRITE_TOOL_NAMES = GOOGLE_WRITE_TOOL_SCHEMA.map(t => t.function.name);
/** Google writes that require a human-attended turn (never run unattended on a machine trigger). */
export const HUMAN_TURN_GOOGLE_WRITES: ReadonlySet<string> = new Set([
  'gmail_send_email',
  'gmail_delete_message',
  'gmail_manage_filter',
  'gmail_update_vacation',
  'gmail_manage_sharing_settings',
  'calendar_delete_event',
]);
if (!googleWriteToolsDisabled()) INTEGRATION_TOOL_SCHEMA.push(...(GOOGLE_WRITE_TOOL_SCHEMA as any));

// ── Connector WRITE tools (capability gap audit #26, 2026-09-24) ─────────────
// Outbound writes on the non-Google connectors. imessage_send / slack_post_message /
// x_post keep the gmail_send_email rule (human-attended turn required; NOT
// grantable to machine runs) — the audit's CONSEQUENTIAL / NEVER-AUTONOMOUS
// classes map onto the connector layer's ONE anchor, ctx.userTurnAt.
// asana_create_task / asana_update_task are reversible edits in the user's own
// workspace and run unattended. CONNECTOR_WRITE_TOOLS_DISABLED=1 removes them.
export function connectorWriteToolsDisabled(): boolean { return process.env.CONNECTOR_WRITE_TOOLS_DISABLED === '1'; }
export const CONNECTOR_WRITE_TOOL_SCHEMA = [
  { type: 'function' as const, function: { name: 'imessage_send', description: "Send an iMessage/SMS from the user's paired Mac to a phone number or email handle (`to`) — the same send the UI's confirm card performs. Only on a human-attended turn where the user asked for THIS send in THIS conversation; never from a scheduled/automatic run. Capped per user per day. Resolve a contact name to a handle first with imessage_list_chats. Optional `device` picks the Mac when several are paired.", parameters: { type: 'object', properties: { to: { type: 'string', description: 'Phone number or email handle (not a display name).' }, text: { type: 'string' }, device: { type: 'string' } }, required: ['to', 'text'] } } },
  { type: 'function' as const, function: { name: 'slack_post_message', description: "Post a message to a Slack channel or DM AS THE USER (channel id or #name; optional thread_ts to reply in a thread). Only on a human-attended turn where the user asked for the post; never from a scheduled/automatic run. A missing chat:write permission means the user reconnects Slack in Account → Integrations — say so, never retry.", parameters: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' }, thread_ts: { type: 'string' } }, required: ['channel', 'text'] } } },
  { type: 'function' as const, function: { name: 'asana_create_task', description: "Create an Asana task in the user's workspace (optionally in a project gid from asana_list_projects; dueOn YYYY-MM-DD; assignee gid or 'me'). Reversible edit in the user's own workspace — allowed unattended. Returns taskId + link.", parameters: { type: 'object', properties: { name: { type: 'string' }, notes: { type: 'string' }, project: { type: 'string' }, workspace: { type: 'string' }, dueOn: { type: 'string' }, assignee: { type: 'string' } }, required: ['name'] } } },
  { type: 'function' as const, function: { name: 'asana_update_task', description: "Update an Asana task (taskId gid from asana_search / asana_list_tasks): name, notes, completed, dueOn (YYYY-MM-DD or null to clear). Reversible; allowed unattended.", parameters: { type: 'object', properties: { taskId: { type: 'string' }, name: { type: 'string' }, notes: { type: 'string' }, completed: { type: 'boolean' }, dueOn: { type: ['string', 'null'] } }, required: ['taskId'] } } },
  { type: 'function' as const, function: { name: 'x_post', description: "Post on X (Twitter) as the user — a new post, a reply (replyToTweetId) or a quote (quoteTweetId). PUBLIC posture: only on a human-attended turn where the user asked for THIS post with THIS text; never from a scheduled/automatic run; confirm the exact text in your reply. ≤ 280 chars unless the account is premium. Needs the user's connected X account (label picks one when several are connected).", parameters: { type: 'object', properties: { text: { type: 'string' }, replyToTweetId: { type: 'string' }, quoteTweetId: { type: 'string' }, label: { type: 'string' } }, required: ['text'] } } },
  { type: 'function' as const, function: { name: 'discord_send_message', description: "Send a message to a Discord channel as the Discord bot (NOT the user — one shared bot token). Only on a human-attended turn where the user asked for this send in this conversation; never from a scheduled/automatic run. The bot must have permission to post in the target channel; find channelId via discord_list_channels.", parameters: { type: 'object', properties: { channelId: { type: 'string', description: 'Channel ID from discord_list_channels.' }, text: { type: 'string' } }, required: ['channelId', 'text'] } } },
  { type: 'function' as const, function: { name: 'discord_send_dm', description: "Send a Discord DM to a user from the bot. A DM channel must already exist (the user must have DM'd the bot first) — resolve userId via discord_list_dms. Only on a human-attended turn where the user asked for this send; never from a scheduled/automatic run.", parameters: { type: 'object', properties: { userId: { type: 'string', description: 'User ID from discord_list_dms.' }, text: { type: 'string' } }, required: ['userId', 'text'] } } },
];
export const CONNECTOR_WRITE_TOOL_NAMES = CONNECTOR_WRITE_TOOL_SCHEMA.map(t => t.function.name);
/** The connector writes that need a human-attended turn (the gmail_send_email rule). */
export const HUMAN_TURN_CONNECTOR_WRITES: ReadonlySet<string> = new Set(['imessage_send', 'slack_post_message', 'x_post', 'discord_send_message', 'discord_send_dm']);
if (!connectorWriteToolsDisabled()) INTEGRATION_TOOL_SCHEMA.push(...(CONNECTOR_WRITE_TOOL_SCHEMA as any));

// ── Microsoft 365 tools (AGT-3 — public 4196ccb / #107, port wave B) ─────────
// Outlook mail + calendar, Teams, OneDrive and SharePoint over Microsoft Graph
// (microsoft/microsoft-graph.ts). OFF unless MS_GRAPH_CLIENT_ID is set — the
// Entra ID app registration is an owner step (docs/MICROSOFT_365.md): the
// schemas are pushed only then, and only for the feature groups the admin
// allows (MS_GRAPH_FEATURES). One connection per user, so no `label` arg.
// WRITES (production adaptation): EVERY Microsoft write needs a human-attended
// turn — machine runs (schedules, hooks, supervisor wakes, continuation
// rounds) get the READ-ONLY Microsoft tools: agent.ts leaves the write schemas
// off a machine run, the action-rules builtin answers 'deny' there, and the
// executor refuses a by-name call (coding-integrations.ts). Sends and posts
// (HUMAN_TURN_MICROSOFT_WRITES) are also the gmail_send_email class for claim
// detection. On a human turn every write passes the user's approval rules
// (action-rules/action-gate.ts gateIntegrationWrite) first.
// The names are ALWAYS in INTEGRATION_WRITE_TOOL_NAMES (worker denial, claim
// detection, approval-rule categories) whether or not the instance offers them.
import {
  MICROSOFT_TOOL_SPECS, MICROSOFT_WRITE_TOOL_NAMES as MS_WRITE_NAMES, HUMAN_TURN_MICROSOFT_WRITES as MS_HUMAN_WRITES, adminMicrosoftFeatures,
} from '../microsoft/microsoft-scopes';
/** True when this instance offers the Microsoft 365 tools at all (the client id is set). */
export function microsoftGraphToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!String(env.MS_GRAPH_CLIENT_ID ?? '').trim();
}
const MS_LIMIT = (def: number, max: number) => ({ type: 'number', description: `Max results (default ${def}, max ${max}).` });
const MS_HUMAN_ONLY = 'Only on a human-attended turn (scheduled / automatic runs get read-only Microsoft tools).';
export const MICROSOFT_TOOL_SCHEMA = [
  // Outlook mail
  { type: 'function' as const, function: { name: 'outlook_search_mail', description: "Search the user's Outlook / Microsoft 365 mail (KQL keywords such as from:ann subject:invoice, or plain words). No query = the newest messages. A capped page says so — never claim 'no email' from a page marked MORE exist.", parameters: { type: 'object', properties: { query: { type: 'string' }, folder: { type: 'string', enum: ['inbox', 'sentitems', 'drafts', 'archive', 'deleteditems', 'junkemail'] }, unreadOnly: { type: 'boolean' }, limit: MS_LIMIT(15, 50) } } } },
  { type: 'function' as const, function: { name: 'outlook_read_mail', description: 'Read one Outlook message (messageId from outlook_search_mail): headers, plain-text body and its attachments listed by name, type and size.', parameters: { type: 'object', properties: { messageId: { type: 'string' } }, required: ['messageId'] } } },
  // Outlook calendar
  { type: 'function' as const, function: { name: 'outlook_list_events', description: "List the user's Outlook calendar events in a window (default: the next 7 days), times in UTC.", parameters: { type: 'object', properties: { daysAhead: { type: 'number' }, startDateTime: { type: 'string', description: 'ISO 8601 (default now).' }, endDateTime: { type: 'string', description: 'ISO 8601 (default start + daysAhead).' }, limit: MS_LIMIT(25, 100) } } } },
  { type: 'function' as const, function: { name: 'outlook_get_event', description: 'Read one Outlook calendar event (eventId from outlook_list_events): time, location, attendees and their responses, body, join link.', parameters: { type: 'object', properties: { eventId: { type: 'string' } }, required: ['eventId'] } } },
  // Teams
  { type: 'function' as const, function: { name: 'teams_list_teams', description: 'List the Microsoft Teams teams the user has joined (teamIds for teams_list_channels).', parameters: { type: 'object', properties: {} } } },
  { type: 'function' as const, function: { name: 'teams_list_channels', description: 'List the channels of one Teams team (teamId from teams_list_teams).', parameters: { type: 'object', properties: { teamId: { type: 'string' } }, required: ['teamId'] } } },
  { type: 'function' as const, function: { name: 'teams_channel_messages', description: 'Read recent messages in a Teams channel, newest first. Needs the admin-consented ChannelMessage.Read.All permission — when it is missing the answer says so; chat messages work without it.', parameters: { type: 'object', properties: { teamId: { type: 'string' }, channelId: { type: 'string' }, limit: MS_LIMIT(20, 50) }, required: ['teamId', 'channelId'] } } },
  { type: 'function' as const, function: { name: 'teams_list_chats', description: "List the user's Teams chats (1:1, group and meeting chats) with members — chatIds for teams_chat_messages.", parameters: { type: 'object', properties: { limit: MS_LIMIT(20, 50) } } } },
  { type: 'function' as const, function: { name: 'teams_chat_messages', description: 'Read recent messages in one Teams chat (chatId from teams_list_chats), newest first.', parameters: { type: 'object', properties: { chatId: { type: 'string' }, limit: MS_LIMIT(20, 50) }, required: ['chatId'] } } },
  // OneDrive / SharePoint
  { type: 'function' as const, function: { name: 'onedrive_search_files', description: "Search the user's OneDrive by file name and content (itemIds for onedrive_read_file).", parameters: { type: 'object', properties: { query: { type: 'string' }, limit: MS_LIMIT(15, 50) }, required: ['query'] } } },
  { type: 'function' as const, function: { name: 'onedrive_read_file', description: 'Read a OneDrive file as text (docx, xlsx, pptx, pdf, plain text) or list a folder: itemId (+ driveId when the search gave one), or a path inside the user\'s OneDrive.', parameters: { type: 'object', properties: { itemId: { type: 'string' }, driveId: { type: 'string' }, path: { type: 'string', description: 'e.g. "Documents/Plan.docx"' } } } } },
  { type: 'function' as const, function: { name: 'sharepoint_search_files', description: 'Search files across the SharePoint sites (and OneDrive) the user can access — Microsoft Search. Results carry driveId + itemId for sharepoint_read_file.', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: MS_LIMIT(15, 50) }, required: ['query'] } } },
  { type: 'function' as const, function: { name: 'sharepoint_read_file', description: 'Read a SharePoint document library file as text (docx, xlsx, pptx, pdf, plain text) or list a folder — driveId and itemId from sharepoint_search_files.', parameters: { type: 'object', properties: { driveId: { type: 'string' }, itemId: { type: 'string' } }, required: ['driveId', 'itemId'] } } },
  // writes — human-attended turns only (see the header)
  { type: 'function' as const, function: { name: 'outlook_send_mail', description: "Send an email from the user's connected Outlook / Microsoft 365 account. Only on a human-attended turn where the user asked for THIS send in THIS conversation; never from a scheduled/automatic run. Confirm recipients and intent in your reply.", parameters: { type: 'object', properties: { to: { type: 'string', description: 'Comma-separated addresses.' }, subject: { type: 'string' }, body: { type: 'string', description: 'Plain-text body.' }, cc: { type: 'string' }, bcc: { type: 'string' } }, required: ['to', 'subject', 'body'] } } },
  { type: 'function' as const, function: { name: 'outlook_reply', description: 'Reply (or reply all) to an Outlook message (messageId from outlook_search_mail) with a plain-text body. Same human-attended-turn rule as outlook_send_mail.', parameters: { type: 'object', properties: { messageId: { type: 'string' }, body: { type: 'string' }, replyAll: { type: 'boolean' } }, required: ['messageId', 'body'] } } },
  { type: 'function' as const, function: { name: 'outlook_create_draft', description: `Save an email as a DRAFT (not sent) in the user's Outlook Drafts for them to review and send. ${MS_HUMAN_ONLY}`, parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, cc: { type: 'string' }, bcc: { type: 'string' } }, required: ['subject', 'body'] } } },
  { type: 'function' as const, function: { name: 'outlook_create_event', description: `Create an Outlook calendar event (ISO 8601 datetimes, or YYYY-MM-DD for all-day; a datetime without an offset is read in timeZone, default UTC). Attendees receive an invitation. onlineMeeting adds a Teams link. ${MS_HUMAN_ONLY}`, parameters: { type: 'object', properties: { subject: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, timeZone: { type: 'string', description: 'IANA or Windows time zone name for offset-less datetimes.' }, body: { type: 'string' }, location: { type: 'string' }, attendees: { type: 'array', items: { type: 'string' } }, onlineMeeting: { type: 'boolean' } }, required: ['subject', 'start', 'end'] } } },
  { type: 'function' as const, function: { name: 'outlook_update_event', description: `Change an Outlook calendar event (eventId from outlook_list_events): pass only the fields to change; send start AND end together to move it. Attendees are notified of changes. ${MS_HUMAN_ONLY}`, parameters: { type: 'object', properties: { eventId: { type: 'string' }, subject: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, timeZone: { type: 'string' }, body: { type: 'string' }, location: { type: 'string' }, attendees: { type: 'array', items: { type: 'string' } } }, required: ['eventId'] } } },
  { type: 'function' as const, function: { name: 'teams_post_channel_message', description: 'Post a plain-text message to a Teams channel AS THE USER (optionally as a reply in a thread with replyToMessageId). Only on a human-attended turn where the user asked for this post; never from a scheduled/automatic run.', parameters: { type: 'object', properties: { teamId: { type: 'string' }, channelId: { type: 'string' }, text: { type: 'string' }, replyToMessageId: { type: 'string' } }, required: ['teamId', 'channelId', 'text'] } } },
  { type: 'function' as const, function: { name: 'teams_send_chat_message', description: 'Send a plain-text message in a Teams chat AS THE USER (chatId from teams_list_chats). Only on a human-attended turn where the user asked for this send; never from a scheduled/automatic run.', parameters: { type: 'object', properties: { chatId: { type: 'string' }, text: { type: 'string' } }, required: ['chatId', 'text'] } } },
  { type: 'function' as const, function: { name: 'onedrive_upload_file', description: `Upload text content as a file to the user's OneDrive (optionally into folderPath; an existing name is renamed unless conflictBehavior says otherwise). Up to 4 MB. ${MS_HUMAN_ONLY}`, parameters: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' }, folderPath: { type: 'string' }, mimeType: { type: 'string', description: 'text/plain (default), text/markdown, text/csv, text/html…' }, conflictBehavior: { type: 'string', enum: ['rename', 'replace', 'fail'] } }, required: ['name', 'content'] } } },
];
export const MICROSOFT_TOOL_NAMES = MICROSOFT_TOOL_SCHEMA.map(t => t.function.name);
export const MICROSOFT_WRITE_TOOL_NAMES: readonly string[] = MS_WRITE_NAMES;
const MICROSOFT_WRITE_SET: ReadonlySet<string> = new Set(MS_WRITE_NAMES);
/** True for any Microsoft 365 WRITE (send / post / draft / event / upload). */
export function isMicrosoftWriteTool(name: string): boolean { return MICROSOFT_WRITE_SET.has(name); }
/** The Microsoft sends / posts (the gmail_send_email class; every Microsoft write is human-turn-only here). */
export const HUMAN_TURN_MICROSOFT_WRITES: ReadonlySet<string> = MS_HUMAN_WRITES;
if (microsoftGraphToolsEnabled()) {
  const allowed = new Set(adminMicrosoftFeatures());
  INTEGRATION_TOOL_SCHEMA.push(...(MICROSOFT_TOOL_SCHEMA.filter(t => allowed.has(MICROSOFT_TOOL_SPECS[t.function.name].feature)) as any));
}

/** Every connector WRITE (Google + the #26 set + Microsoft 365) — worker roles never receive these (roles.ts). */
export const INTEGRATION_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([...GOOGLE_WRITE_TOOL_NAMES, ...CONNECTOR_WRITE_TOOL_NAMES, ...MICROSOFT_WRITE_TOOL_NAMES]);

export const INTEGRATION_TOOL_NAMES = INTEGRATION_TOOL_SCHEMA.map(t => t.function.name);
const NAME_SET = new Set(INTEGRATION_TOOL_NAMES);
export function isIntegrationTool(name: string): boolean { return NAME_SET.has(name); }
