/**
 * CHAT-11 — an assistant's tool groups can only NARROW (assistant-tools.ts).
 *
 * Pins:
 *  - the mapping: web / browser / images carved out of the core, account →
 *    memory, platform reads + actions (and the core's platform tools) →
 *    platform, connectors / skills / plugins by their own group, everything
 *    else the always-on base;
 *  - narrowing NEVER WIDENS: for every subset of groups (exhaustively over a
 *    representative list, and randomized), the result is a subset of the input
 *    in the input's order, never adds a name, and null is the identity;
 *  - unknown stored ids are dropped (they can only narrow further).
 */

import {
  ASSISTANT_TOOL_GROUP_IDS,
  assistantAllowsTool,
  assistantAllowsWeb,
  assistantGroupForTool,
  narrowToolSchemasForAssistant,
  normalizeAssistantToolGroups,
} from './assistant-tools';

const TOOLS = [
  // base (core, not platform)
  'create_document', 'read_document', 'list_files', 'ask_user', 'delegate', 'update_plan', 'search_memory', 'load_tools', 'list_tool_groups',
  // web / browser / images
  'search_engine', 'scrape_as_markdown', 'web_pipe', 'youtube_pipe', 'fetch_image', 'browser_task', 'computer_task', 'generate_image', 'generate_video',
  // account → memory
  'remember_fact', 'forget_fact', 'add_knowledge_url', 'set_chat_instructions',
  // platform (core platform tools + platform reads/actions)
  'list_chats', 'send_chat_message', 'schedule_message', 'goal_list', 'create_project', 'archive_chat',
  // connectors / skills / plugins
  'gmail_search', 'drive_search', 'github_search_code', 'slack_search', 'asana_list_tasks', 'x_search', 'xero_get_invoices', 'plaid_get_balances',
  'imessage_send', 'discord_send_message', 'mcp_notion_search', 'load_skill', 'plugin_audit_log_check',
  // CHAT-10 code interpreter, AGT-3 Microsoft 365 — narrowable like every other slice
  'run_python', 'outlook_send_mail', 'teams_post_channel_message', 'onedrive_search_files',
];
const schemas = TOOLS.map((name) => ({ type: 'function', function: { name } }));

describe('the mapping', () => {
  it.each([
    ['create_document', null], ['ask_user', null], ['delegate', null], ['load_tools', null],
    ['search_engine', 'web'], ['fetch_image', 'web'], ['youtube_pipe', 'web'],
    ['browser_task', 'browser'], ['computer_task', 'browser'],
    ['generate_image', 'images'], ['generate_video', 'images'],
    ['remember_fact', 'memory'], ['set_chat_instructions', 'memory'],
    ['recall_past_chats', 'memory'], ['list_learnings', 'memory'], ['manage_learning', 'memory'],
    ['query_knowledge_graph', 'memory'], ['get_document_outline', 'memory'],
    ['local_list_files', 'browser'], ['local_read_file', 'browser'], ['local_search_files', 'browser'], ['local_write_file', 'browser'],
    ['list_chats', 'platform'], ['send_chat_message', 'platform'], ['create_project', 'platform'],
    ['gmail_search', 'connector_google'], ['github_search_code', 'connector_github'], ['mcp_notion_search', 'connector_mcp'],
    ['load_skill', 'skills'], ['plugin_audit_log_check', 'plugins'],
    ['run_python', 'code'],
    ['outlook_send_mail', 'connector_microsoft'], ['teams_post_channel_message', 'connector_microsoft'], ['onedrive_search_files', 'connector_microsoft'],
    ['', null], ['some_future_unknown_tool', null],
  ])('%s → %s', (name, group) => {
    expect(assistantGroupForTool(name)).toBe(group);
  });
});

describe('narrowing never widens', () => {
  const allSubsets = (ids: readonly string[]): string[][] => {
    const out: string[][] = [];
    // Exhaustive over the first 10 groups (1,024 subsets), the rest fixed on/off.
    const head = ids.slice(0, 10);
    for (let mask = 0; mask < 1 << head.length; mask++) out.push(head.filter((_g, i) => mask & (1 << i)));
    return out;
  };

  it('null is the identity (the same array — no narrowing at all)', () => {
    expect(narrowToolSchemasForAssistant(schemas, null)).toBe(schemas);
    expect(narrowToolSchemasForAssistant(schemas, undefined)).toBe(schemas);
    for (const t of TOOLS) expect(assistantAllowsTool(t, null)).toBe(true);
  });

  it('every subset yields a subsequence of the input — never a new name, always the base', () => {
    const base = TOOLS.filter((t) => assistantGroupForTool(t) === null);
    for (const groups of [...allSubsets(ASSISTANT_TOOL_GROUP_IDS), [...ASSISTANT_TOOL_GROUP_IDS]]) {
      const out = narrowToolSchemasForAssistant(schemas, groups).map((s) => s.function.name);
      // subsequence of the input, in order
      let i = 0;
      for (const name of out) {
        while (i < TOOLS.length && TOOLS[i] !== name) i++;
        expect(i).toBeLessThan(TOOLS.length);
        i++;
      }
      for (const b of base) expect(out).toContain(b);
      for (const name of out) {
        const g = assistantGroupForTool(name);
        expect(g === null || groups.includes(g)).toBe(true);
      }
    }
  });

  it('all groups ⇒ exactly the input set; no groups ⇒ the base only', () => {
    expect(narrowToolSchemasForAssistant(schemas, [...ASSISTANT_TOOL_GROUP_IDS]).map((s) => s.function.name)).toEqual(TOOLS);
    expect(narrowToolSchemasForAssistant(schemas, []).map((s) => s.function.name)).toEqual(TOOLS.filter((t) => assistantGroupForTool(t) === null));
  });

  it('randomized: a narrowed list is always a subset of an ARBITRARY input list (it cannot add a tool the run did not have)', () => {
    let seed = 42;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    for (let n = 0; n < 500; n++) {
      const input = TOOLS.filter(() => rand() < 0.4).map((name) => ({ function: { name } }));
      const groups = ASSISTANT_TOOL_GROUP_IDS.filter(() => rand() < 0.5);
      const out = narrowToolSchemasForAssistant(input, groups);
      expect(out.every((t) => input.includes(t))).toBe(true);
      expect(out.length).toBeLessThanOrEqual(input.length);
    }
  });

  it('web is kept only when the web group is (workers inherit noWebTools from this)', () => {
    expect(assistantAllowsWeb(null)).toBe(true);
    expect(assistantAllowsWeb(['web'])).toBe(true);
    expect(assistantAllowsWeb(['memory'])).toBe(false);
    expect(assistantAllowsWeb([])).toBe(false);
  });
});

describe('stored values', () => {
  it('null stays null (default tools); unknown ids drop out; duplicates collapse; a non-array narrows to the base', () => {
    expect(normalizeAssistantToolGroups(null)).toBeNull();
    expect(normalizeAssistantToolGroups(undefined)).toBeNull();
    expect(normalizeAssistantToolGroups(['web', 'root_shell', 'web', 'memory'])).toEqual(['web', 'memory']);
    expect(normalizeAssistantToolGroups('web' as any)).toEqual([]);
  });
});
