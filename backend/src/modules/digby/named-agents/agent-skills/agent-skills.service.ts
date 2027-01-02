/**
 * Hermes-Plus (P1) — PER-AGENT SKILL PINNING (`named_agent_skills`).
 *
 * A Named Agent can carry its own pinned SKILL.md definitions. They are:
 *   - listed in the run's skill index ONLY in that agent's chats, as scope
 *     `agent` (precedence: repo > agent > user > registry > library), and
 *     loaded by `load_skill` with the same untrusted-content framing the other
 *     scopes get;
 *   - exported/imported inside an Agent Pack (`skills: [{name, skillMd}]`);
 *   - the target of agent-scoped `propose_skill` patches (a patch proposed in
 *     an agent chat can update the agent's pinned skill without touching the
 *     owner's account-wide skills).
 *
 * BOUNDS + SAFETY. Owner-only (team capabilities do not grant skill writes):
 * every read/write goes through `ownedAgentForViewer` (404 on anyone else's
 * agent, child accounts refused). Content passes the same SKILL.md parser and
 * ENG-20 scanner as Account → Skills: a blocking finding is refused (422), a
 * warning is saved and surfaced. Declared capability requirements
 * (`requires_*`) are refused here — pinned skills are plain definitions (the
 * Agent Pack format enforces the same rule, so a pinned skill always
 * round-trips).
 */
import prisma from '../../../../config/database';
import { AppError } from '../../../../middleware/app-error';
import logger from '../../../../utils/logger';
import { parseSkillMd, SKILL_LIMITS, SKILL_NAME_RE } from '../../skills/skill-md';
import { scanSkill, scanSummaryLine, type ScanResult, type ScanVerdict } from '../../skills/skill-scan';
import { librarySkillByName } from '../../skills/skill-library';

/** The viewer shape these helpers need (structurally the named-agents viewer; avoids a heavy import cycle). */
export interface AgentSkillViewer {
  id: string;
  isChild?: boolean;
}

/**
 * Resolve an agent the viewer OWNS (archived agents are excluded) — 404 for
 * anyone else's agent, 403 for a child account. Local to this module so the
 * run seam (`run-skills.ts`) can import it without pulling the whole
 * named-agents service graph into keyless test suites.
 */
async function ownedAgent(viewer: AgentSkillViewer, agentId: string): Promise<{ id: string; ownerId: string }> {
  if (viewer.isChild) throw new AppError(403, 'Agents are unavailable on this account.');
  const row = await prisma.namedAgent.findFirst({
    where: { id: agentId, ownerId: viewer.id, archivedAt: null },
    select: { id: true, ownerId: true },
  }) as { id: string; ownerId: string } | null;
  if (!row) throw new AppError(404, 'Agent not found');
  return row;
}

export const NAMED_AGENT_SKILL_LIMITS = Object.freeze({
  /** Pinned skills on one agent (matches AGENT_PACK_LIMITS.maxSkills). */
  maxPerAgent: 20,
  /** Characters in the one-line description (the SKILL.md parser bound). */
  descriptionMax: SKILL_LIMITS.descriptionMax,
  /** Whole SKILL.md bytes (the parser bound, 64 KB). */
  bodyMaxBytes: SKILL_LIMITS.fileMaxBytes,
});

export interface AgentSkillDto {
  id: string;
  agentId: string;
  name: string;
  description: string;
  body: string;
  /** The complete SKILL.md definition (what an Agent Pack exports). */
  skillMd: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSkillScanDto {
  verdict: ScanVerdict;
  warnings: number;
  blocks: number;
  summary: string;
}

export interface AgentSkillInput {
  name: string;
  description: string;
  body: string;
}

const notFound = () => new AppError(404, 'Skill not found');

function scanDto(result: ScanResult): AgentSkillScanDto {
  return {
    verdict: result.verdict,
    warnings: result.counts.warn,
    blocks: result.counts.block,
    summary: result.verdict === 'clean' ? '' : scanSummaryLine(result),
  };
}

function scanForSave(input: { name: string; description: string; body: string }, what = 'This skill'): ScanResult {
  const result = scanSkill(input);
  if (result.verdict === 'block') {
    throw new AppError(422, `${what} was not saved: the safety scan blocked it (${scanSummaryLine(result)}).`);
  }
  return result;
}

function publicFields(row: any): AgentSkillDto {
  const name = String(row.name);
  const description = String(row.description ?? '');
  const body = String(row.body ?? '');
  return {
    id: String(row.id),
    agentId: String(row.agentId),
    name,
    description,
    body,
    skillMd: buildSkillMdText({ name, description, body }),
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt ?? ''),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt ?? ''),
  };
}

/**
 * Serialize a pinned skill back to a SKILL.md definition (front-matter + body).
 * Pure. The description is emitted as a JSON double-quoted scalar, which the
 * SKILL.md parser reads back byte-for-byte.
 */
export function buildSkillMdText(input: { name: string; description: string; body: string }): string {
  const name = String(input.name ?? '').trim();
  const description = String(input.description ?? '').replace(/\s+/g, ' ').trim();
  const body = String(input.body ?? '');
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.replace(/^\n+/, '')}`;
}

/** Validate + normalize one SKILL.md definition into the stored triple. Pure (throws AppError 400). */
export function parsePinnedSkillMd(skillMd: unknown): AgentSkillInput {
  const parsed = parseSkillMd(skillMd);
  if (!parsed.ok) throw new AppError(400, parsed.error);
  // OSS adaptation: no HSP-2 requirements parser here — requirement-shaped keys land in ignoredKeys.
  if (parsed.skill.ignoredKeys.some((k) => /^(?:requires|fallback_for)_/.test(k))) {
    throw new AppError(400, 'Pinned skills must be plain SKILL.md definitions — declared capability requirements (requires_* / fallback_for_*) are not supported on an agent.');
  }
  const name = parsed.skill.name;
  if (!SKILL_NAME_RE.test(name)) throw new AppError(400, 'Skill name is invalid.');
  return { name, description: parsed.skill.description, body: parsed.skill.body };
}

function validateInput(input: { name?: unknown; description?: unknown; body?: unknown }): AgentSkillInput {
  const name = String(input.name ?? '').trim();
  if (!SKILL_NAME_RE.test(name)) {
    throw new AppError(400, 'Name must be 1–64 characters of lowercase letters, digits and hyphens, starting with a letter or digit.');
  }
  const description = String(input.description ?? '').replace(/\s+/g, ' ').trim();
  if (!description) throw new AppError(400, 'Give the skill a one-line description — it is what the agent reads to decide when to use it.');
  if (description.length > NAMED_AGENT_SKILL_LIMITS.descriptionMax) {
    throw new AppError(400, `Description must be at most ${NAMED_AGENT_SKILL_LIMITS.descriptionMax.toLocaleString('en-US')} characters.`);
  }
  const body = String(input.body ?? '');
  if (!body.trim()) throw new AppError(400, 'Write the skill body.');
  if (body.includes('\u0000')) throw new AppError(400, 'The skill body contains an invalid character.');
  if (Buffer.byteLength(body, 'utf8') > NAMED_AGENT_SKILL_LIMITS.bodyMaxBytes) {
    throw new AppError(400, `The skill is too large (max ${Math.round(NAMED_AGENT_SKILL_LIMITS.bodyMaxBytes / 1024)} KB).`);
  }
  return { name, description, body };
}

// ── Owner-scoped reads/writes (API) ──────────────────────────────────────────

export async function listAgentSkills(viewer: AgentSkillViewer, agentId: string): Promise<{ skills: AgentSkillDto[]; limit: number }> {
  const agent = await ownedAgent(viewer, agentId);
  const rows = await prisma.namedAgentSkill.findMany({
    where: { agentId: agent.id, ownerId: viewer.id },
    orderBy: [{ name: 'asc' }],
    take: NAMED_AGENT_SKILL_LIMITS.maxPerAgent,
  }).catch((err: any) => { throw err; });
  return { skills: (rows as any[]).map(publicFields), limit: NAMED_AGENT_SKILL_LIMITS.maxPerAgent };
}

export async function pinAgentSkill(
  viewer: AgentSkillViewer,
  agentId: string,
  input: { skillMd?: unknown; librarySkill?: unknown; name?: unknown; description?: unknown; body?: unknown },
): Promise<{ skill: AgentSkillDto; scan: AgentSkillScanDto }> {
  const agent = await ownedAgent(viewer, agentId);
  let parsedSkill: AgentSkillInput;
  if (typeof input.skillMd === 'string') {
    parsedSkill = parsePinnedSkillMd(input.skillMd);
  } else if (typeof input.librarySkill === 'string' && input.librarySkill.trim()) {
    const lib = librarySkillByName(input.librarySkill.trim().toLowerCase());
    if (!lib) throw new AppError(404, `Built-in skill "${input.librarySkill.slice(0, 60)}" was not found.`);
    parsedSkill = { name: lib.name, description: lib.description, body: lib.body };
  } else {
    parsedSkill = validateInput(input);
  }
  const scan = scanForSave(parsedSkill);
  const existing = await prisma.namedAgentSkill.findFirst({ where: { agentId: agent.id, ownerId: viewer.id, name: parsedSkill.name }, select: { id: true } }) as { id: string } | null;
  if (existing) throw new AppError(409, `"${parsedSkill.name}" is already pinned to this agent. Unpin it first or edit it.`);
  const count = await prisma.namedAgentSkill.count({ where: { agentId: agent.id, ownerId: viewer.id } });
  if (count >= NAMED_AGENT_SKILL_LIMITS.maxPerAgent) {
    throw new AppError(400, `An agent can have up to ${NAMED_AGENT_SKILL_LIMITS.maxPerAgent} pinned skills. Unpin one to add another.`);
  }
  const row = await prisma.namedAgentSkill.create({
    data: { agentId: agent.id, ownerId: viewer.id, name: parsedSkill.name, description: parsedSkill.description, body: parsedSkill.body },
  }).catch((err: any) => {
    if (err?.code === 'P2002') throw new AppError(409, `"${parsedSkill.name}" is already pinned to this agent.`);
    throw err;
  });
  await audit(viewer.id, 'agent.skill_pinned', { agentId: agent.id, name: parsedSkill.name });
  return { skill: publicFields(row), scan: scanDto(scan) };
}

export async function updateAgentSkill(
  viewer: AgentSkillViewer,
  agentId: string,
  name: string,
  patch: { description?: unknown; body?: unknown },
): Promise<{ skill: AgentSkillDto; scan: AgentSkillScanDto }> {
  const agent = await ownedAgent(viewer, agentId);
  const current = await prisma.namedAgentSkill.findFirst({ where: { agentId: agent.id, ownerId: viewer.id, name } }) as any;
  if (!current) throw notFound();
  const next = validateInput({
    name: current.name,
    description: patch.description !== undefined ? patch.description : current.description,
    body: patch.body !== undefined ? patch.body : current.body,
  });
  const scan = scanForSave(next, 'This edit');
  const row = await prisma.namedAgentSkill.update({
    where: { id: current.id },
    data: { description: next.description, body: next.body },
  });
  await audit(viewer.id, 'agent.skill_updated', { agentId: agent.id, name });
  return { skill: publicFields(row), scan: scanDto(scan) };
}

export async function unpinAgentSkill(viewer: AgentSkillViewer, agentId: string, name: string): Promise<{ removed: true; name: string }> {
  const agent = await ownedAgent(viewer, agentId);
  const row = await prisma.namedAgentSkill.findFirst({ where: { agentId: agent.id, ownerId: viewer.id, name }, select: { id: true } }) as { id: string } | null;
  if (!row) throw notFound();
  await prisma.namedAgentSkill.delete({ where: { id: row.id } });
  await audit(viewer.id, 'agent.skill_unpinned', { agentId: agent.id, name });
  return { removed: true, name };
}

async function audit(userId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    const { auditNamedAgent } = await import('../named-agent-ops');
    await auditNamedAgent(userId, action, metadata);
  } catch (err: any) {
    logger.warn(`agent-skills: audit ${action} failed (non-fatal): ${err?.message || err}`);
  }
}

// ── Service-to-service (Agent Pack import/clone + propose_skill) ───────────────

/**
 * Insert one pinned skill for an already-validated owner + agent (Agent Pack
 * import / clone). The caller has already scanned the definition; this
 * re-checks the scanner fail-closed (block refuses) and the per-agent cap.
 * Returns 'exists' when the name is taken (the pack importer reports it).
 */
export async function importAgentSkill(
  ownerId: string,
  agentId: string,
  input: AgentSkillInput,
): Promise<{ ok: true; skill: AgentSkillDto } | { ok: false; reason: 'exists' | 'limit' | 'blocked'; message: string }> {
  const scan = scanSkill(input);
  if (scan.verdict === 'block') {
    return { ok: false, reason: 'blocked', message: `the safety scan blocked "${input.name}" (${scanSummaryLine(scan)})` };
  }
  const existing = await prisma.namedAgentSkill.findFirst({ where: { agentId, ownerId, name: input.name }, select: { id: true } });
  if (existing) return { ok: false, reason: 'exists', message: `"${input.name}" is already pinned to this agent` };
  const count = await prisma.namedAgentSkill.count({ where: { agentId, ownerId } });
  if (count >= NAMED_AGENT_SKILL_LIMITS.maxPerAgent) return { ok: false, reason: 'limit', message: `the agent already has ${NAMED_AGENT_SKILL_LIMITS.maxPerAgent} pinned skills` };
  const row = await prisma.namedAgentSkill.create({
    data: { agentId, ownerId, name: input.name, description: input.description, body: input.body },
  });
  return { ok: true, skill: publicFields(row) };
}

/** A pinned SKILL.md definition (for pack export), scoped to one agent. */
export async function listAgentSkillDefinitions(ownerId: string, agentId: string): Promise<AgentSkillDto[]> {
  const rows = await prisma.namedAgentSkill.findMany({
    where: { agentId, ownerId },
    orderBy: [{ name: 'asc' }],
    take: NAMED_AGENT_SKILL_LIMITS.maxPerAgent,
  });
  return (rows as any[]).map(publicFields);
}

/**
 * Agent-scoped propose_skill CREATE target: pin a NEW skill to the agent from
 * an attended run of THAT agent. Clean-scan only (a warning is refused — the
 * run's proposal path only auto-approves clean content).
 */
export async function createAgentSkillFromRun(
  ownerId: string,
  agentId: string,
  input: { name: string; description: string; body: string },
): Promise<{ ok: true; skill: AgentSkillDto; scan: AgentSkillScanDto } | { ok: false; reason: string; message: string }> {
  const agent = await prisma.namedAgent.findFirst({ where: { id: agentId, ownerId, archivedAt: null }, select: { id: true } });
  if (!agent) return { ok: false, reason: 'not_found', message: 'This agent is no longer available.' };
  if (!SKILL_NAME_RE.test(input.name)) return { ok: false, reason: 'invalid', message: 'The skill name is invalid.' };
  const next = { name: input.name, description: String(input.description ?? '').replace(/\s+/g, ' ').trim(), body: String(input.body ?? '') };
  if (!next.description || !next.body.trim()) return { ok: false, reason: 'invalid', message: 'A skill needs a one-line description and a body.' };
  const result = scanSkill(next);
  if (result.verdict !== 'clean') {
    return { ok: false, reason: 'blocked', message: `The skill was not saved: the safety scan flagged it (${scanSummaryLine(result)}).` };
  }
  const existing = await prisma.namedAgentSkill.findFirst({ where: { agentId, ownerId, name: input.name }, select: { id: true } });
  if (existing) return { ok: false, reason: 'exists', message: `A skill named "${input.name}" is already pinned to this agent — propose a patch (mode "patch") instead.` };
  const count = await prisma.namedAgentSkill.count({ where: { agentId, ownerId } });
  if (count >= NAMED_AGENT_SKILL_LIMITS.maxPerAgent) {
    return { ok: false, reason: 'limit', message: `The agent already has ${NAMED_AGENT_SKILL_LIMITS.maxPerAgent} pinned skills — the limit.` };
  }
  const row = await prisma.namedAgentSkill.create({
    data: { agentId, ownerId, name: next.name, description: next.description, body: next.body },
  });
  await audit(ownerId, 'agent.skill_proposed', { agentId, name: input.name });
  return { ok: true, skill: publicFields(row), scan: scanDto(result) };
}

/**
 * Agent-scoped propose_skill patch target: update one pinned skill from an
 * attended run of THAT agent. Fail-closed: ownership + agent + name must match;
 * a blocking scan refuses; a warning is refused here too (the run's proposal
 * path only auto-approves clean content — the same rule as account skills).
 */
export async function patchAgentSkillFromRun(
  ownerId: string,
  agentId: string,
  input: { name: string; description: string; body: string },
): Promise<{ ok: true; skill: AgentSkillDto; scan: AgentSkillScanDto } | { ok: false; reason: string; message: string }> {
  const existing = await prisma.namedAgentSkill.findFirst({ where: { agentId, ownerId, name: input.name } }) as any;
  if (!existing) return { ok: false, reason: 'not_found', message: `No pinned skill named "${input.name}" on this agent.` };
  const next = { name: String(existing.name), description: input.description, body: input.body };
  const result = scanSkill(next);
  if (result.verdict !== 'clean') {
    return { ok: false, reason: 'blocked', message: `The update was not saved: the safety scan flagged it (${scanSummaryLine(result)}).` };
  }
  const row = await prisma.namedAgentSkill.update({ where: { id: existing.id }, data: { description: next.description, body: next.body } });
  await audit(ownerId, 'agent.skill_patched', { agentId, name: input.name });
  return { ok: true, skill: publicFields(row), scan: scanDto(result) };
}

// ── Run seam (skills/run-skills.ts) ──────────────────────────────────────────

/** The agent's pinned skill index for a run — one bounded read, never throws. */
export async function agentSkillIndexForRun(agentId: string): Promise<Array<{ name: string; description: string }>> {
  try {
    const rows = await prisma.namedAgentSkill.findMany({
      where: { agentId },
      orderBy: [{ name: 'asc' }],
      select: { name: true, description: true },
      take: NAMED_AGENT_SKILL_LIMITS.maxPerAgent,
    });
    return (rows as Array<{ name: string; description: string }>) ?? [];
  } catch (err: any) {
    logger.warn(`skills: agent pinned skills unavailable this run (non-fatal): ${err?.code || err?.message || err}`);
    return [];
  }
}

/** The body of one pinned skill (load_skill / read_skill_file scope check). */
export async function agentSkillBodyForRun(agentId: string, name: string): Promise<{ name: string; description: string; body: string } | null> {
  const row = await prisma.namedAgentSkill.findFirst({ where: { agentId, name }, select: { name: true, description: true, body: true } }) as { name: string; description: string; body: string } | null;
  return row ?? null;
}

/** Resolve the Named Agent a run's chat belongs to (owner-scoped, non-archived) — null for a plain chat. */
export async function agentIdForRunChat(userId: string, sessionId: string): Promise<string | null> {
  try {
    const chat = await prisma.crossModelChat.findFirst({ where: { id: sessionId, userId }, select: { namedAgentId: true, ghostMode: true } });
    if (!chat?.namedAgentId || chat.ghostMode === true) return null;
    const agent = await prisma.namedAgent.findFirst({ where: { id: chat.namedAgentId, ownerId: userId, archivedAt: null }, select: { id: true } });
    return agent?.id ?? null;
  } catch (err: any) {
    logger.warn(`skills: agent scope lookup failed (non-fatal): ${err?.code || err?.message || err}`);
    return null;
  }
}
