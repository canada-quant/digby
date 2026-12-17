/**
 * ENG-6 — SKILL.md skills: the tool NAMES + the kill switches (a pure leaf, no imports).
 *
 * coding/tool-groups.ts maps these to the `skills` tool group, so they ride the
 * existing progressive-disclosure machinery (list_tool_groups / load_tools /
 * by-name auto-load) instead of a parallel loader. Kept in a leaf so the tool
 * groups module stays import-light.
 *
 * ENG-20 adds propose_skill: the agent drafts a skill from its own run for the
 * owner to review (Account → Skills → Suggested). It rides the same group and
 * the same per-run executor (skills/run-skills.ts), and exists only on an
 * attended adult run (never unattended, ghost, Digby Kids, a supervisor or a
 * worker).
 *
 * Ported from the public repo (canada-quant/digby b9dda22, PR #90 — ENG-6;
 * 3a57e9c, PR #132 — ENG-20).
 */

/** Load one skill's full instructions by name (repo, user, registry or built-in library scope). */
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

/**
 * Kill switch (private addition at port time; release kind in the switch
 * registry): SKILLS_DISABLED=1 ⇒ no run
 * reads skills at all (no user-skill DB read, no repository scan, no skill
 * tools, no index) — every run is byte-identical to before skills existed. The
 * Account → Skills library itself stays manageable. Read per call.
 */
export function skillsDisabled(): boolean {
  return process.env.SKILLS_DISABLED === '1';
}

/**
 * Kill switch for the BUILT-IN skill library (skills/skill-library.ts; release
 * kind): SKILLS_LIBRARY_DISABLED=1 ⇒ no run lists or loads a library skill (the
 * compact library line leaves every adult run's prompt), and Account → Skills
 * shows the library as switched off. User, repository and registry skills are
 * untouched. Read per call.
 */
export function skillLibraryDisabled(): boolean {
  return process.env.SKILLS_LIBRARY_DISABLED === '1';
}

/**
 * Kill switch for propose_skill (ENG-20; release kind): SKILL_PROPOSALS_DISABLED=1
 * ⇒ no run is offered the tool or the short "Proposing skills" prompt block.
 * Suggestions already saved stay reviewable in Account → Skills. Read per call.
 */
export function skillProposalsDisabled(): boolean {
  return process.env.SKILL_PROPOSALS_DISABLED === '1';
}
