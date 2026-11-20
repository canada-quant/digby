/**
 * ENG-6 — SKILL.md skills: the tool NAMES (a pure leaf, no imports).
 *
 * coding/tool-groups.ts maps these to the `skills` tool group, so they ride the
 * existing progressive-disclosure machinery (list_tool_groups / load_tools /
 * by-name auto-load) instead of a parallel loader. Kept in a leaf so the tool
 * groups module stays import-light.
 *
 * ENG-20 adds propose_skill: the agent drafts a skill from its own run for the
 * owner to review (Account → Skills → Suggested). It rides the same group and
 * the same per-run executor (skills/run-skills.ts), and exists only on an
 * attended adult run (never unattended, ghost, Digby Kids or a worker).
 */

/** Load one skill's full instructions by name (repo, user or registry scope). */
export const LOAD_SKILL_TOOL = 'load_skill';
/** Read one file shipped inside a REPOSITORY skill's folder (bounded, path-confined). */
export const READ_SKILL_FILE_TOOL = 'read_skill_file';
/** ENG-20: draft a skill from this run as a suggestion the owner reviews (never live until accepted). */
export const PROPOSE_SKILL_TOOL = 'propose_skill';

/** Every skill tool — what groupForTool sends to the `skills` group. */
export const SKILL_TOOL_NAMES: readonly string[] = [LOAD_SKILL_TOOL, READ_SKILL_FILE_TOOL, PROPOSE_SKILL_TOOL];

/** Routed to the run's skill executor (ctx.skills). */
export function isSkillToolName(name: string | undefined | null): boolean {
  return name === LOAD_SKILL_TOOL || name === READ_SKILL_FILE_TOOL || name === PROPOSE_SKILL_TOOL;
}
