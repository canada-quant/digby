/**
 * Full-parity chat peer tool policy tests (2026-12-07):
 * Guarantees that autonomous checker/Dig-deeper peers (`runChatPeer`) get full
 * research, compute (`run_python`), file/upload/work-file/note-read/KB/canvas/
 * memory/local-read/connector-read/read-only-skill tools — while strictly
 * blocking external writes, mutating platform tools, doc/note writes,
 * `ask_user`, `computer_task`, media generation, and recursive delegation.
 */
import { isChatPeerAllowedTool, CHAT_PEER_BLOCKED_TOOLS, CHAT_PEER_CORE_TOOLS } from './peer-tools';
import { PLATFORM_MUTATING_TOOLS } from '../platform/platform-tool-names';
import { INTEGRATION_TOOL_NAMES, INTEGRATION_WRITE_TOOL_NAMES } from '../coding/integration-tool-schema';

describe('isChatPeerAllowedTool — full read/compute/research parity', () => {
  it('allows sandbox Python, web research, files/uploads, work files, read-only notes, KB/canvases, memory, local reads, and read-only skills', () => {
    const mustAllow = [
      'run_python',
      'search_engine',
      'scrape_as_markdown',
      'web_pipe',
      'youtube_pipe',
      'browser_task',
      'batch_read_tools',
      'list_files',
      'read_document',
      'list_chat_uploads',
      'read_chat_upload',
      'search_work_files',
      'list_notes',
      'read_note',
      'get_canvas',
      'list_knowledge_documents',
      'search_memory',
      'recall_past_chats',
      'search_chats',
      'local_read_file',
      'local_list_files',
      'local_search_files',
      'load_skill',
      'read_skill_file',
      'file_feedback',
      'send_note',
      'spawn_self',
    ];
    for (const tool of mustAllow) {
      expect({ tool, allowed: isChatPeerAllowedTool(tool) }).toEqual({ tool, allowed: true });
    }
    const readIntegrations = INTEGRATION_TOOL_NAMES.filter((n) => !INTEGRATION_WRITE_TOOL_NAMES.has(n));
    expect(readIntegrations.length).toBeGreaterThan(0);
    for (const tool of readIntegrations) {
      expect({ tool, allowed: isChatPeerAllowedTool(tool) }).toEqual({ tool, allowed: true });
    }
    for (const core of CHAT_PEER_CORE_TOOLS) {
      expect(isChatPeerAllowedTool(core)).toBe(true);
    }
  });

  it('strictly blocks ALL connector write/send tools', () => {
    expect(INTEGRATION_WRITE_TOOL_NAMES.size).toBeGreaterThan(0);
    for (const writeTool of INTEGRATION_WRITE_TOOL_NAMES) {
      expect({ writeTool, allowed: isChatPeerAllowedTool(writeTool) }).toEqual({ writeTool, allowed: false });
    }
  });

  it('strictly blocks ALL mutating platform tools except file_feedback', () => {
    expect(PLATFORM_MUTATING_TOOLS.length).toBeGreaterThan(0);
    for (const pt of PLATFORM_MUTATING_TOOLS) {
      if (pt === 'file_feedback') {
        expect(isChatPeerAllowedTool(pt)).toBe(true);
      } else {
        expect({ pt, allowed: isChatPeerAllowedTool(pt) }).toEqual({ pt, allowed: false });
      }
    }
  });

  it('strictly blocks user interaction, computer control, doc/note writes, media generation, recursive delegation, and workspace mutation', () => {
    const mustBlock = [
      'ask_user',
      'wait_for_chat',
      'computer_task',
      'generate_image',
      'generate_video',
      'create_document',
      'update_document',
      'create_note',
      'edit_note',
      'delete_note',
      'create_canvas',
      'update_canvas',
      'delegate',
      'delegate_parallel',
      'consult_checkers',
      'collect_research_reports',
      'call_in',
      'propose_skill',
      'write_file',
      'edit_file',
      'run_command',
      'write_chat_upload',
      'send_sms',
      'place_phone_call',
      'hand_off_to_agent',
      'github_create_issue',
      'gmail_send_email',
      'slack_post_message',
    ];
    for (const tool of mustBlock) {
      expect({ tool, allowed: isChatPeerAllowedTool(tool) }).toEqual({ tool, allowed: false });
    }
    for (const blocked of CHAT_PEER_BLOCKED_TOOLS) {
      expect(isChatPeerAllowedTool(blocked)).toBe(false);
    }
  });
});
