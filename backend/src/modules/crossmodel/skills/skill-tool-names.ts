/**
 * ENG-6 — SKILL.md skills: the tool NAMES (a pure leaf, no imports).
 *
 * coding/tool-groups.ts maps these to the `skills` tool group, so they ride the
 * existing progressive-disclosure machinery (list_tool_groups / load_tools /
 * by-name auto-load) instead of a parallel loader. Kept in a leaf so the tool
 * groups module stays import-light.
 */

/** Load one skill's full instructions by name (repo or user scope). */
export const LOAD_SKILL_TOOL = 'load_skill';
/** Read one file shipped inside a REPOSITORY skill's folder (bounded, path-confined). */
export const READ_SKILL_FILE_TOOL = 'read_skill_file';

/** Every skill tool — what groupForTool sends to the `skills` group. */
export const SKILL_TOOL_NAMES: readonly string[] = [LOAD_SKILL_TOOL, READ_SKILL_FILE_TOOL];

export function isSkillToolName(name: string | undefined | null): boolean {
  return name === LOAD_SKILL_TOOL || name === READ_SKILL_FILE_TOOL;
}
