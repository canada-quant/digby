/**
 * SUP-1 follow-up — the two categories added for AGT-4 saved logins and ENG-9
 * plugin tools, at the categories leaf.
 *
 * Pins:
 *  - SAVED LOGINS: the saved-login card's id (saved-login-consent.ts) maps to
 *    `saved_logins`; built-in Ask, Allow offered but never the default, NOT on
 *    the never-auto-approvable list, and the ONLY category whose Allow covers
 *    machine-triggered runs; the rules see the site, never the username;
 *  - PLUGIN TOOLS: every name plugins/plugin-tool-names.ts mints is
 *    rule-governed as `plugin_tools` (the inline pattern and the real one agree);
 *    a name that reads as a payment / deletion / access change goes to its
 *    never-auto-approvable class, like a user-MCP tool; by DECLARED EFFECT a
 *    read-only plugin tool is not rule-governed at all; built-in Allow (the
 *    permission mode decides, as today);
 *  - the plain-language vocabulary reaches both categories;
 *  - the Approvals listing carries both, with allowOnMachineRuns.
 */

import {
  ACTION_CATEGORIES,
  ACTION_CATEGORY_IDS,
  NEVER_AUTO_APPROVABLE_CATEGORIES,
  SAVED_LOGIN_REUSE_TOOL,
  TOOL_CATEGORY,
  categorizePluginTool,
  categorizeTool,
  categoryDef,
} from './action-categories';
import { describeAction, matchCustomRule, parseCustomRule } from './custom-rules';
import { pluginToolExposedName, isPluginToolName } from '../plugins/plugin-tool-names';
import { pluginToolSchema } from '../plugins/plugin-tools';
import { SAVED_LOGIN_REUSE_CATEGORY } from '../browser-agent/saved-login-consent';

jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));

describe('saved_logins — signing in with a saved login', () => {
  it('the saved-login card id is the rule-governed tool, in `saved_logins`', () => {
    expect(SAVED_LOGIN_REUSE_TOOL).toBe(SAVED_LOGIN_REUSE_CATEGORY);
    expect(TOOL_CATEGORY[SAVED_LOGIN_REUSE_TOOL]).toBe('saved_logins');
    expect(categorizeTool(SAVED_LOGIN_REUSE_TOOL)).toBe('saved_logins');
    // request_credentials itself (the private form, the person types) is not governed.
    expect(categorizeTool('request_credentials')).toBeNull();
  });

  it('built-in Ask; Allow is offered but never the default; not never-auto-approvable', () => {
    const def = categoryDef('saved_logins');
    expect(def.builtin).toBe('ask');
    expect(def.decisions).toEqual(['allow', 'ask', 'handoff']);
    expect(def.neverAutoApprovable).toBe(false);
    expect(NEVER_AUTO_APPROVABLE_CATEGORIES.has('saved_logins')).toBe(false);
    expect(def.builtinNote).toMatch(/Always for this site/);
    expect(def.builtinNote).toMatch(/Scheduled and automatic runs always ask/);
  });

  it('is the only category whose Allow reaches machine-triggered runs', () => {
    expect(ACTION_CATEGORIES.filter((c) => c.allowOnMachineRuns).map((c) => c.id)).toEqual(['saved_logins']);
  });

  it('the rules see the site, never the username or a secret', () => {
    const a = describeAction(SAVED_LOGIN_REUSE_TOOL, { origin: 'https://bank.example', host: 'bank.example' })!;
    expect(a).toEqual({ tool: SAVED_LOGIN_REUSE_TOOL, category: 'saved_logins', targets: ['bank.example'], subject: 'bank.example' });
  });

  it('plain-language rules about signing in reach it (and only tighten)', () => {
    const a = describeAction(SAVED_LOGIN_REUSE_TOOL, { origin: 'https://bank.example', host: 'bank.example' })!;
    for (const text of ['Always ask me before signing in anywhere', 'ask before using my saved logins', 'check with me before you log in to a site']) {
      const p = parseCustomRule(text);
      expect({ text, cats: p.categories }).toEqual({ text, cats: expect.arrayContaining(['saved_logins']) });
      expect(matchCustomRule(p, a)).toBe('yes');
    }
    expect(parseCustomRule("don't ask me before signing in").loosening).toBe(true);
  });
});

describe('plugin_tools — ENG-9 instance plugin tools', () => {
  it('every exposed plugin tool name is rule-governed as plugin_tools (the inline pattern = plugin-tool-names.ts)', () => {
    for (const [plugin, tool] of [['ticketing', 'close_ticket'], ['audit-log', 'write_entry'], ['a-very-long-plugin-name', 'x1'], ['crm', 'update_contact']]) {
      const name = pluginToolExposedName(plugin, tool);
      expect(isPluginToolName(name)).toBe(true);
      expect({ name, category: categorizeTool(name) }).toEqual({ name, category: 'plugin_tools' });
    }
    // Not plugin names: unchanged.
    expect(categorizeTool('plugin_')).toBeNull();
    expect(categorizeTool('plugin_UPPER_x')).toBeNull();
    expect(categorizeTool('mcp_linear_create_issue')).toBe('mcp_write');
  });

  it('a payment / deletion / access-shaped plugin tool goes to its never-auto-approvable class (the user-MCP heuristics)', () => {
    expect(categorizeTool(pluginToolExposedName('billing', 'create_payment'))).toBe('payments');
    expect(categorizeTool(pluginToolExposedName('files', 'delete_file'))).toBe('delete');
    expect(categorizeTool(pluginToolExposedName('admin', 'add_member'))).toBe('account_security');
    // The plugin's own name never counts (only the tool part after plugin_<slug>_).
    expect(categorizeTool(pluginToolExposedName('pay', 'list_notes'))).toBe('plugin_tools');
  });

  it('by DECLARED EFFECT: a read-only plugin tool (prompt, or mcp readOnly:true) is not rule-governed', () => {
    const prompt = { kind: 'prompt' as const, name: 'house_style', description: 'Style guide.', template: 'Be brief.' };
    const reader = { kind: 'mcp' as const, name: 'find_ticket', description: 'Find.', readOnly: true, endpoint: { url: 'https://t.example/mcp' } };
    const writer = { kind: 'mcp' as const, name: 'close_ticket', description: 'Close.', endpoint: { url: 'https://t.example/mcp' } };
    const readOnlyOf = (d: any) => (d.kind === 'prompt' ? true : d.readOnly === true); // plugin-tools.ts's own rule
    for (const d of [prompt, reader, writer]) {
      const name = pluginToolSchema('ticketing', d as any).function.name;
      expect({ name, category: categorizePluginTool(name, readOnlyOf(d)) }).toEqual({ name, category: d === writer ? 'plugin_tools' : null });
    }
    expect(categorizePluginTool('mcp_linear_create_issue', false)).toBeNull();
  });

  it('built-in Allow (the permission mode decides, as today); every decision offered', () => {
    const def = categoryDef('plugin_tools');
    expect(def.builtin).toBe('allow');
    expect(def.decisions).toEqual(['allow', 'ask', 'handoff']);
    expect(def.neverAutoApprovable).toBe(false);
    expect(def.builtinNote).toMatch(/not offered/);
  });

  it('plain-language rules about plugins reach it', () => {
    const name = pluginToolExposedName('ticketing', 'close_ticket');
    const p = parseCustomRule('ask before any plugin changes data');
    expect(p.categories).toContain('plugin_tools');
    expect(matchCustomRule(p, describeAction(name, { id: 't-1' })!)).toBe('yes');
  });
});

describe('the listing', () => {
  it('both new ids are listed, in display order, next to their neighbours', () => {
    expect(ACTION_CATEGORIES.map((c) => c.id)).toEqual([...ACTION_CATEGORY_IDS]);
    const ids = [...ACTION_CATEGORY_IDS];
    expect(ids.indexOf('saved_logins')).toBe(ids.indexOf('coding_work') + 1);
    expect(ids.indexOf('plugin_tools')).toBe(ids.indexOf('mcp_write') + 1);
  });
});
