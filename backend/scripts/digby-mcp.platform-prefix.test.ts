/**
 * Pins for `mcp/digby` platform API prefix, tool registrations, and docs parity.
 *
 * Ensures:
 *  1. `mcp/digby/src/tools/platform.ts` targets `${CANONICAL_API_PREFIX}/platform`
 *     (`/api/digby/platform`) and never reverts to `/api/crossmodel/platform`.
 *  2. `registerDigbyTools` registers all 56 platform, self-operation & chat-capability tools.
 *  3. `docs/DIGBY_MCP.md` and `frontend/content/help/digby-mcp.md` stay
 *     byte-identical and list every registered tool name.
 */

import fs from 'node:fs';
import path from 'node:path';
import { CANONICAL_API_PREFIX } from '../src/api-prefixes';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const CORE_PLATFORM_TOOLS = [
  'list_chats',
  'get_chat_status',
  'create_chat',
  'send_chat_message',
  'start_coding_session',
  'move_chat',
  'rename_chat',
  'archive_chat',
  'delete_chat',
  'list_folders',
  'create_folder',
  'update_folder',
  'move_folder',
  'delete_folder',
  'create_schedule',
  'list_schedules',
  'cancel_schedule',
] as const;

const SELF_OPERATION_TOOLS = [
  'get_account_overview',
  'get_instance_setup',
  'list_memory',
  'list_saved_prompts',
  'get_saved_prompt',
  'list_skills',
  'get_skill',
  'list_approval_rules',
  'list_connectors',
  'create_saved_prompt',
  'update_saved_prompt',
  'delete_saved_prompt',
  'add_approval_rule',
  'list_notes',
  'get_note',
  'create_note',
  'update_note',
  'get_chat_messages',
  'get_run_receipts',
  'export_chat',
  'list_chat_people',
  'branch_chat',
  'import_chats',
  'get_chat_autonomy',
  'list_hooks',
  'update_schedule',
  'archive_folder',
  'list_goals',
  'get_goal',
  'create_goal',
  'update_goal',
  'list_todos',
  'get_todo',
  'create_todo',
  'update_todo',
] as const;

const CHAT_CAPABILITY_TOOLS = [
  'get_chat_capabilities',
  'set_chat_capability',
  'list_templates',
  'start_chat_from_template',
] as const;

const ALL_EXPECTED_TOOLS = [
  ...CORE_PLATFORM_TOOLS,
  ...SELF_OPERATION_TOOLS,
  ...CHAT_CAPABILITY_TOOLS,
] as const;

describe('digby-mcp platform prefix & tool catalog pins', () => {
  it('targets CANONICAL_API_PREFIX (/api/digby/platform) and never /api/crossmodel', () => {
    const platformSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'mcp/digby/src/tools/platform.ts'),
      'utf8',
    );
    expect(platformSrc).toContain(`${CANONICAL_API_PREFIX}/platform`);
    expect(platformSrc).not.toContain('/api/crossmodel');
  });

  it('registers all 56 tools across digby.ts, self-operation.ts, and chat-capabilities.ts', () => {
    const digbySrc = fs.readFileSync(
      path.join(REPO_ROOT, 'mcp/digby/src/tools/digby.ts'),
      'utf8',
    );
    const selfOpSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'mcp/digby/src/tools/self-operation.ts'),
      'utf8',
    );
    const capsSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'mcp/digby/src/tools/chat-capabilities.ts'),
      'utf8',
    );

    const registered = [
      ...[...digbySrc.matchAll(/server\.tool\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]),
      ...[...selfOpSrc.matchAll(/server\.tool\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]),
      ...[...capsSrc.matchAll(/server\.tool\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]),
    ];

    expect(registered).toEqual([...ALL_EXPECTED_TOOLS]);
    expect(registered).toHaveLength(56);
    expect(digbySrc).toContain('registerSelfOperationTools');
  });

  it('keeps docs/DIGBY_MCP.md and frontend/content/help/digby-mcp.md byte-identical and listing all 56 tools', () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/DIGBY_MCP.md'), 'utf8');
    const helpDoc = fs.readFileSync(
      path.join(REPO_ROOT, 'frontend/content/help/digby-mcp.md'),
      'utf8',
    );
    expect(helpDoc).toBe(doc);
    expect(doc).toContain('56 tools');
    for (const tool of ALL_EXPECTED_TOOLS) {
      expect(doc).toContain(`\`${tool}\``);
    }
  });
});
