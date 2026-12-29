/**
 * Unit tests for shared-chat participant tool allowlist & connector widening
 * (`shared-chats/shared-tools.ts`).
 */

import {
  OWNER_CONNECTOR_GROUPS,
  SHARED_SAFE_TOOL_NAMES,
  sharedPolicyAllowsTool,
  sharedPolicyKeepsGroup,
  sharedToolPolicyFor,
} from './shared-tools';

describe('shared-tools policy', () => {
  it('includes connector_microsoft in OWNER_CONNECTOR_GROUPS', () => {
    expect(OWNER_CONNECTOR_GROUPS).toContain('connector_microsoft');
  });

  it('blocks Microsoft 365 tools by default and allows them only when widened', () => {
    const safe = sharedToolPolicyFor(false);
    const widened = sharedToolPolicyFor(true);

    for (const tool of [
      'outlook_search_mail',
      'outlook_send_mail',
      'teams_list_chats',
      'teams_post_channel_message',
      'onedrive_search_files',
      'sharepoint_search_files',
    ]) {
      expect(sharedPolicyAllowsTool(tool, safe)).toBe(false);
      expect(sharedPolicyAllowsTool(tool, widened)).toBe(true);
    }

    expect(sharedPolicyKeepsGroup(safe, 'connector_microsoft')).toBe(false);
    expect(sharedPolicyKeepsGroup(widened, 'connector_microsoft')).toBe(true);
  });

  it('keeps shared-safe tools on both policies and never widens into owner memory/platform/skills/local tools', () => {
    const safe = sharedToolPolicyFor(false);
    const widened = sharedToolPolicyFor(true);

    for (const tool of SHARED_SAFE_TOOL_NAMES) {
      expect(sharedPolicyAllowsTool(tool, safe)).toBe(true);
      expect(sharedPolicyAllowsTool(tool, widened)).toBe(true);
    }
    for (const forbidden of [
      'remember_fact',
      'recall_past_chats',
      'local_read_file',
      'list_chats',
      'ctool_internal_api',
      'load_skill',
    ]) {
      expect(sharedPolicyAllowsTool(forbidden, safe)).toBe(false);
      expect(sharedPolicyAllowsTool(forbidden, widened)).toBe(false);
    }
  });
});
