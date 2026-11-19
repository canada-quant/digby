/**
 * @digby/harness (owner gap audit #9, 2026-11-18) — the AGENT CORE's public
 * boundary.
 *
 * The loop lives in an 8.5k-line coding/agent.ts inside the app. This package
 * is the SEAM that makes the core usable on its own (and the mount point for
 * the extension surfaces the gap audit ordered: custom agent roles (#2), a
 * script runner over the tool context (#3b), and parallel code-writing
 * workers (#10)).
 *
 * The boundary follows the code's EXISTING seams — nothing is moved yet:
 *   - the run entrypoint:  runCodingAgent (coding/agent.ts)
 *   - the run contract:    AgentRunInput / AgentRunResult / MessagePart
 *   - the role contract:   RoleDef (coding/roles.ts) + the loader below
 *   - the tool contract:   ToolContext (coding/tools.ts) — what a tool sees
 *   - the durable state:   the checkpoint() contract (agent.ts's write-ahead)
 *
 * Downstream code imports FROM HERE, never from the internals — so the
 * internals can move into this package incrementally without touching a
 * caller. The re-exports are the package's API; adding a member here is the
 * reviewable act.
 */

// The run contract.
export type {
  AgentRunInput,
  AgentRunResult,
  MessagePart,
  ModelErrorKind,
} from '../modules/crossmodel/coding/agent';
export { runCodingAgent, FINAL_TURN_NOTICE, CHECKPOINT_TURN_NOTICE } from '../modules/crossmodel/coding/agent';

// The role contract + the loader (gap audit #2 — custom agents from files).
export type { RoleDef, CodingRole } from '../modules/crossmodel/coding/roles';
export { ROLES, type CodingRole as BuiltinCodingRole } from '../modules/crossmodel/coding/roles';
export { loadCustomAgentRoles, clearCustomAgentRolesCache, type CustomAgentRole } from './roles-loader';

// The tool contract.
export type { ToolContext } from '../modules/crossmodel/coding/tools';

// The read-only classification (gap audit #3 — parallel dispatch).
export { isReadOnlyToolName } from '../modules/crossmodel/coding/run-read-cache';
