/**
 * Chat peer tool policy — full research, read, and compute parity for
 * autonomous checker models (`consult_checkers`) and Dig deeper / deep-research
 * teammates (`runChatPeer`), without allowing duplicate side effects.
 *
 * Design:
 *   - Every peer receives FULL read, retrieval, web, sandbox Python compute
 *     (`run_python`), file/document/upload/work-file/local-file/note/canvas/KB/
 *     memory/past-chat reads, connector reads, read-only user MCP tools, and
 *     read-only skills.
 *   - ONLY irreversible side effects, external writes/sends, user-facing
 *     interaction (`ask_user` / `notify_user`), physical desktop contention
 *     (`computer_task`), expensive media generation (`generate_image` /
 *     `generate_video`), recursion (`delegate*` / `consult_checkers`), and
 *     supervisor-only tools stay lead-only.
 *
 * Pure leaf: imports only tool-name constants (no DB, no I/O).
 */

import { INTEGRATION_TOOL_NAMES, INTEGRATION_WRITE_TOOL_NAMES } from '../coding/integration-tool-schema';
import { PLATFORM_MUTATING_TOOLS, PLATFORM_READ_TOOLS } from '../platform/platform-tool-names';
import { WORK_FILES_TOOL_NAMES } from '../../crossmodel/work-sync/work-files-tool-schema';

/** Note tools a peer may call (read-only; writes stay with the lead). */
export const CHAT_PEER_NOTE_READ_TOOLS: ReadonlySet<string> = new Set(['list_notes', 'read_note']);

/** Tools explicitly blocked from every chat peer (side effects, user interaction, desktop contention, recursion). */
export const CHAT_PEER_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  // External integration writes / sends / mutations
  ...INTEGRATION_WRITE_TOOL_NAMES,
  // Mutating platform tools (except low-risk deduped file_feedback)
  ...PLATFORM_MUTATING_TOOLS.filter((n) => n !== 'file_feedback'),
  // Document / artifact mutations
  'create_document',
  'update_document',
  'fill_pdf_form',
  'capture_page_pdf',
  // Note mutations
  'create_note',
  'edit_note',
  // User interaction / blocking waits
  'ask_user',
  'wait_for_chat',
  // Physical desktop contention (multiple parallel models cannot share one mouse cursor)
  'computer_task',
  // Expensive media generation (lead owns final visual/video assets)
  'generate_image',
  'generate_video',
  // No nested delegation or recursion
  'delegate',
  'delegate_parallel',
  'delegate_status',
  'consult_checkers',
  'dispatch_colleagues',
  'call_in',
  // Skill mutation stays lead-only
  'propose_skill',
  // Supervisor-only / fleet-admin reads that don't belong in plain chat research
  'get_supervisor_state',
  'get_fleet_telemetry',
  'list_instances',
  'test_model_role',
  'get_decision_gate_status',
  'list_batch_trains',
  'deploy_wave_status',
  'list_infra_blockers',
  'get_platform_network_info',
  'topology_check',
  'get_chat_webhook',
  'get_session_diff',
  'get_run_receipts',
  'get_chat_autonomy',
  'list_owner_questions',
  'list_feedback',
  'get_feedback',
  'list_pending_confirmations',
  'list_drive_watches',
]);

/** Read-only integration tools (all connector reads). */
const CONNECTOR_READ_SET: ReadonlySet<string> = new Set(
  INTEGRATION_TOOL_NAMES.filter((n) => !INTEGRATION_WRITE_TOOL_NAMES.has(n)),
);

/** Read-only platform tools granted to chat peers (research + user context reads). */
const PEER_PLATFORM_READ_SET: ReadonlySet<string> = new Set(
  PLATFORM_READ_TOOLS.filter((n) => !CHAT_PEER_BLOCKED_TOOLS.has(n)),
);

/** Core research, compute, file-read, and retrieval tools granted to every chat peer. */
export const CHAT_PEER_CORE_TOOLS: ReadonlySet<string> = new Set([
  // Web & browser research
  'search_engine',
  'scrape_as_markdown',
  'web_pipe',
  'youtube_pipe',
  'browser_task',
  'fetch_image',
  // Sandboxed Python compute
  'run_python',
  // Memory & semantic retrieval
  'search_memory',
  'search_code_semantic',
  // Generated files & document reads
  'list_files',
  'read_document',
  // Client workspace local reads (read-only)
  'local_read_file',
  'local_list_files',
  'local_search_files',
  // Synced work files (M365 / Google Drive)
  ...WORK_FILES_TOOL_NAMES,
  // User notes (read-only)
  ...CHAT_PEER_NOTE_READ_TOOLS,
  // Low-risk bug reporting
  'file_feedback',
  // Autonomous research team coordination
  'send_note',
  'spawn_self',
  // Read-only platform/context tools (chat uploads, canvases, KB, memory, past chats, local files, batch reads...)
  ...PEER_PLATFORM_READ_SET,
  // All connector read tools
  ...CONNECTOR_READ_SET,
]);

/** Read-only skill tools loaded dynamically by run-skills. */
const PEER_SKILL_READ_TOOLS: ReadonlySet<string> = new Set(['load_skill', 'read_skill_file']);

/**
 * True when a tool name may be offered to and executed by a chat research peer
 * (`consult_checkers` or Dig deeper / deep-research teammate).
 * User-MCP read-only tools (`mcp_*`) and read-only skill tools are also permitted
 * once loaded by the harness. Pure.
 */
export function isChatPeerAllowedTool(toolName: string): boolean {
  const name = String(toolName ?? '').trim();
  if (!name || CHAT_PEER_BLOCKED_TOOLS.has(name)) return false;
  if (CHAT_PEER_CORE_TOOLS.has(name)) return true;
  if (PEER_SKILL_READ_TOOLS.has(name)) return true;
  return false;
}
