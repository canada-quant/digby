/**
 * SUP-2 named agents ("Agents") — router.
 *
 * AUTH IS APP-LEVEL: like assistants.routes.ts this router has NO internal
 * `authenticate` — app.ts's single guard covers it (guests never reach it) —
 * and it is mounted at the bare API prefix so it inherits that guard. Every
 * handler is OWNER-ONLY unless the agent is a SUP-6 team agent: then the
 * service's read-time team check admits its managers and collaborators (and
 * org admins, to see and unpublish it) per route — an agent the caller cannot
 * reach is a 404 either way.
 *
 * CHILD ACCOUNTS (Digby Kids) are refused on EVERY route (rejectChild, per
 * route — the chat-transfer idiom); the service refuses them again.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { ASSISTANT_TOOL_GROUP_IDS } from '../assistants/assistant-tools';
import { ACTION_DECISIONS } from '../action-rules/action-categories';
import { NAMED_AGENT_COLORS, NAMED_AGENT_LIMITS } from './named-agent-limits';
import { NAMED_AGENT_RULE_SCOPES } from './named-agent-rules';
import { CHANNEL_LIMITS, CHANNEL_MODES, CHANNEL_PROVIDERS } from '../channel-agents/channel-binding';
import { FINDING_STATUSES, PROACTIVE_CADENCE_HOURS, PROACTIVE_LIMITS } from './proactive/proactive-limits';
import { DEFAULT_ROLES, GRANT_ROLES, IDENTITY_APPS, IDENTITY_MODES, TEAM_LIMITS } from './team/team-limits';
import {
  addMember, analytics, createLearning, learnings, openThread, publish, removeLearning, removeMember, reviewLearning, team, unpublish, updateMember, updateTeam,
} from './team/team.controller';
import {
  activity, addChannel, addMemory, addSchedule, channels, create, findings, get, handoff, list, memories, meta, pause, proactive, remove, removeChannel,
  removeMemory, removeSchedule, resume, runProactive, shareMemory, stop, update, updateChannel, updateFinding, updateMemory, updateProactive, updateSchedule,
  widgetSummary,
} from './named-agents.controller';
import {
  clone as clonePack, exportPack, importPack, listSkills, pinSkill, templates, unpinSkill, updateSkill, useTemplate,
} from './agent-pack/agent-pack.controller';

// A NUL character cannot be stored in a Postgres TEXT column (it would surface
// as a 500); refuse it as a validation error instead.
const NO_NUL = (s: string) => !s.includes('\u0000');

const nameField = z
  .string()
  .trim()
  .min(1, 'Give the agent a name')
  .max(NAMED_AGENT_LIMITS.nameMax, `Name must be at most ${NAMED_AGENT_LIMITS.nameMax} characters`)
  .refine((s) => !/[\r\n]/.test(s), 'Name must be a single line')
  .refine(NO_NUL, 'Name contains an invalid character');

// One line — what the agent does.
const descriptionField = z
  .string()
  .trim()
  .max(NAMED_AGENT_LIMITS.descriptionMax, `Description must be at most ${NAMED_AGENT_LIMITS.descriptionMax} characters`)
  .refine((s) => !/[\r\n]/.test(s), 'Description must be a single line')
  .refine(NO_NUL, 'Description contains an invalid character');

const emojiField = z
  .string()
  .trim()
  .max(NAMED_AGENT_LIMITS.emojiMax, 'Use a single emoji')
  .refine((s) => !/[\r\n\u0000]/.test(s), 'Use a single emoji')
  .transform((s) => s || null)
  .nullable();

const colorField = z.enum(NAMED_AGENT_COLORS as unknown as [string, ...string[]], 'Unknown colour').nullable();

// Responsibilities keep their formatting (no trim of inner whitespace).
const instructionsField = z
  .string()
  .max(NAMED_AGENT_LIMITS.instructionsMax, `Responsibilities must be at most ${NAMED_AGENT_LIMITS.instructionsMax.toLocaleString('en-US')} characters`)
  .refine(NO_NUL, 'Responsibilities contain an invalid character');

// null = the default tool set; an array NARROWS the run to those groups.
const toolGroupsField = z
  .array(z.enum(ASSISTANT_TOOL_GROUP_IDS as unknown as [string, ...string[]], 'Unknown tool group'))
  .max(ASSISTANT_TOOL_GROUP_IDS.length)
  .nullable();

// Admin-only (the service refuses a non-admin's model with a 403).
const modelField = z.string().trim().max(200, 'Model id too long').refine(NO_NUL, 'Invalid model id').nullable();

// Tighten-only: the service refuses `allow` with the reason (Allow rules live in Account → Approvals).
const ruleField = z.object({
  id: z.string().trim().max(64).optional(),
  scope: z.enum(NAMED_AGENT_RULE_SCOPES),
  match: z.string().trim().min(1, 'A rule needs a category, an action or a sentence').max(NAMED_AGENT_LIMITS.ruleTextMax, `A rule must be at most ${NAMED_AGENT_LIMITS.ruleTextMax} characters`).refine(NO_NUL, 'A rule contains an invalid character'),
  decision: z.enum(ACTION_DECISIONS),
  note: z.string().trim().max(NAMED_AGENT_LIMITS.ruleNoteMax, `A note must be at most ${NAMED_AGENT_LIMITS.ruleNoteMax} characters`).refine(NO_NUL, 'A note contains an invalid character').nullable().optional(),
});
const rulesField = z.array(ruleField).max(NAMED_AGENT_LIMITS.rulesMax, `Up to ${NAMED_AGENT_LIMITS.rulesMax} rules`);

const agentBody = {
  name: nameField,
  description: descriptionField.optional(),
  emoji: emojiField.optional(),
  color: colorField.optional(),
  instructions: instructionsField.optional(),
  toolGroups: toolGroupsField.optional(),
  model: modelField.optional(),
  approvalRules: rulesField.optional(),
  readsUserMemory: z.boolean().optional(),
};

const idParams = z.object({ id: uuidString('Invalid agent ID') });

// Hermes-Plus (P1): pinned skill names are SKILL.md slugs (lowercase a-z0-9-).
const skillNameRe = /^[a-z0-9][a-z0-9-]{0,63}$/;
const skillNameParam = z.object({
  id: uuidString('Invalid agent ID'),
  name: z.string().trim().regex(skillNameRe, 'Invalid skill name'),
});

/** POST /named-agents/import — { pack: <Agent Pack v1 object or JSON string> }. */
export const importAgentPackSchema = z.object({
  body: z.object({ pack: z.union([z.record(z.string(), z.unknown()), z.string().min(2).max(400_000)]) }),
});

export const useAgentTemplateSchema = z.object({
  params: z.object({ templateId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'Invalid template id') }),
});

/** POST /named-agents/:id/skills — pin a SKILL.md definition or a built-in library skill. */
export const pinAgentSkillSchema = z.object({
  params: idParams,
  body: z.object({
    skillMd: z.string().min(10).max(70_000).optional(),
    librarySkill: z.string().trim().regex(skillNameRe, 'Invalid skill name').optional(),
    name: z.string().trim().regex(skillNameRe, 'Invalid skill name').optional(),
    description: z.string().trim().max(1024).optional(),
    body: z.string().max(70_000).optional(),
  }).refine((b) => b.skillMd !== undefined || b.librarySkill !== undefined || (b.name && b.description && b.body), 'Provide skillMd, librarySkill, or name + description + body'),
});

export const updateAgentSkillSchema = z.object({
  params: skillNameParam,
  body: z.object({
    description: z.string().trim().max(1024).optional(),
    body: z.string().max(70_000).optional(),
  }).refine((b) => b.description !== undefined || b.body !== undefined, 'Nothing to update'),
});

export const agentSkillNameSchema = z.object({ params: skillNameParam });

export const createNamedAgentSchema = z.object({ body: z.object(agentBody) });

export const updateNamedAgentSchema = z.object({
  params: idParams,
  body: z
    .object({ ...agentBody, name: nameField.optional() })
    .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update'),
});

export const namedAgentIdSchema = z.object({ params: idParams });

export const handoffSchema = z.object({
  params: idParams,
  body: z.object({
    task: z.string().trim().min(1, 'Describe the task').max(NAMED_AGENT_LIMITS.handoffMax, `A task must be at most ${NAMED_AGENT_LIMITS.handoffMax.toLocaleString('en-US')} characters`).refine(NO_NUL, 'The task contains an invalid character'),
  }),
});

/** 15 minutes (the schedule floor) … 30 days (the schedule lifetime). */
const SCHEDULE_MINUTES_MAX = 30 * 24 * 60;

export const addScheduleSchema = z.object({
  params: idParams,
  body: z.object({
    prompt: z.string().trim().min(1, 'Say what the agent should do each time').max(NAMED_AGENT_LIMITS.handoffMax, `At most ${NAMED_AGENT_LIMITS.handoffMax.toLocaleString('en-US')} characters`).refine(NO_NUL, 'The prompt contains an invalid character'),
    kind: z.enum(['once', 'recurring']),
    intervalMinutes: z.number().int().min(15, 'The shortest interval is 15 minutes').max(SCHEDULE_MINUTES_MAX, 'The longest interval is 30 days'),
  }),
});

const scheduleParams = z.object({ id: uuidString('Invalid agent ID'), scheduleId: uuidString('Invalid schedule ID') });

export const updateScheduleSchema = z.object({ params: scheduleParams, body: z.object({ enabled: z.boolean() }) });
export const scheduleIdSchema = z.object({ params: scheduleParams });

export const addMemorySchema = z.object({
  params: idParams,
  body: z.object({
    key: z.string().trim().min(1, 'Give the fact a short label').max(NAMED_AGENT_LIMITS.memoryKeyMax, `A label must be at most ${NAMED_AGENT_LIMITS.memoryKeyMax} characters`),
    value: z.string().trim().min(1, 'Write the fact').max(NAMED_AGENT_LIMITS.memoryValueMax, `A fact must be at most ${NAMED_AGENT_LIMITS.memoryValueMax} characters`),
  }),
});

const memoryParams = z.object({ id: uuidString('Invalid agent ID'), memoryId: uuidString('Invalid memory ID') });
export const memoryIdSchema = z.object({ params: memoryParams });

export const updateMemorySchema = z.object({
  params: memoryParams,
  body: z.object({ channelShareable: z.boolean() }),
});

// ── SUP-3 channel bindings ──
const bindingParams = z.object({
  id: uuidString('Invalid agent ID'),
  bindingId: z.string().trim().regex(/^[A-Za-z0-9-]{1,40}$/, 'Invalid binding ID'),
});
const channelAccessField = z.object({
  connectors: z.boolean().optional(),
  ownerMemory: z.boolean().optional(),
  coding: z.boolean().optional(),
}).strict();
const channelEditable = {
  channelName: z.string().trim().max(CHANNEL_LIMITS.channelNameMax, `A channel name must be at most ${CHANNEL_LIMITS.channelNameMax} characters`).refine(NO_NUL, 'Invalid channel name').nullable().optional(),
  mode: z.enum(CHANNEL_MODES).optional(),
  offerWork: z.boolean().optional(),
  allowedRequesters: z.array(z.string().trim().max(64)).max(CHANNEL_LIMITS.requestersMax, `Up to ${CHANNEL_LIMITS.requestersMax} people`).optional(),
  access: channelAccessField.optional(),
};

export const addChannelSchema = z.object({
  params: idParams,
  body: z.object({
    provider: z.enum(CHANNEL_PROVIDERS, 'Choose Slack or Microsoft Teams'),
    workspaceId: z.string().trim().min(1, 'Add the workspace id').max(64),
    channelId: z.string().trim().min(1, 'Add the channel id').max(220),
    ...channelEditable,
  }),
});

export const updateChannelSchema = z.object({
  params: bindingParams,
  body: z
    // provider / workspace / channel ride through so the service can explain that they cannot change.
    .object({ ...channelEditable, provider: z.unknown().optional(), workspaceId: z.unknown().optional(), channelId: z.unknown().optional() })
    .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update'),
});

export const channelBindingIdSchema = z.object({ params: bindingParams });

// ── SUP-5 proactive work ──
const hourField = (min: number, max: number, what: string) => z.number().int(`${what} must be a whole hour`).min(min, `${what} must be between ${min} and ${max}`).max(max, `${what} must be between ${min} and ${max}`);

export const proactiveUpdateSchema = z.object({
  params: idParams,
  body: z
    .object({
      enabled: z.boolean().optional(),
      sources: z.object({ mail: z.boolean().optional(), calendar: z.boolean().optional(), documents: z.boolean().optional() }).strict().optional(),
      cadenceHours: z.number().refine((n) => (PROACTIVE_CADENCE_HOURS as readonly number[]).includes(n), `Choose every ${PROACTIVE_CADENCE_HOURS.join(', ')} hours`).optional(),
      morningPass: z.boolean().optional(),
      weekdaysOnly: z.boolean().optional(),
      workStartHour: hourField(0, 23, 'The start of working hours').optional(),
      workEndHour: hourField(1, 24, 'The end of working hours').optional(),
      quietStartHour: hourField(0, 23, 'The start of quiet hours').optional(),
      quietEndHour: hourField(0, 23, 'The end of quiet hours').optional(),
      autoDraftFollowUps: z.boolean().optional(),
    })
    .strict()
    .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update'),
});

export const findingsQuerySchema = z.object({
  params: idParams,
  query: z.object({
    status: z.enum([...FINDING_STATUSES, 'all'] as [string, ...string[]]).optional(),
    before: z.string().trim().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(PROACTIVE_LIMITS.findingsPageMax).optional(),
  }),
});

export const findingActionSchema = z.object({
  params: z.object({ id: uuidString('Invalid agent ID'), findingId: uuidString('Invalid finding ID') }),
  body: z.object({
    status: z.enum(FINDING_STATUSES, 'Choose done, dismissed, snoozed or open'),
    snoozeHours: z.number().int().min(PROACTIVE_LIMITS.snoozeMinHours).max(PROACTIVE_LIMITS.snoozeMaxHours, 'Snooze for at most 14 days').optional(),
  }).strict(),
});

export const activitySchema = z.object({
  query: z.object({
    agentId: uuidString('Invalid agent ID').optional(),
    before: z.string().trim().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(NAMED_AGENT_LIMITS.activityPageMax).optional(),
  }),
});

// ── SUP-6 team agents ──
export const publishSchema = z.object({
  params: idParams,
  body: z.object({ organizationId: uuidString('Invalid team ID') }).strict(),
});

const identityModeField = z.enum(IDENTITY_MODES, 'Choose user, owner or bot');

export const teamSettingsSchema = z.object({
  params: idParams,
  body: z
    .object({
      defaultRole: z.enum(DEFAULT_ROLES, 'Choose none or collaborator').optional(),
      identities: z.partialRecord(z.enum(IDENTITY_APPS as unknown as [string, ...string[]], 'Unknown app'), identityModeField).optional(),
      acknowledgeOwnerAccounts: z.boolean().optional(),
    })
    .strict()
    .refine((b) => b.defaultRole !== undefined || b.identities !== undefined, 'Nothing to update'),
});

const grantRoleField = z.enum(GRANT_ROLES, 'Choose manager or collaborator');

export const addMemberSchema = z.object({
  params: idParams,
  body: z.object({
    identifier: z.string().trim().min(1, 'Add an email or a username').max(TEAM_LIMITS.identifierMax).refine(NO_NUL, 'Invalid email or username'),
    role: grantRoleField,
    acknowledgeManager: z.boolean().optional(),
  }).strict(),
});

const memberParams = z.object({ id: uuidString('Invalid agent ID'), userId: uuidString('Invalid user ID') });

export const updateMemberSchema = z.object({
  params: memberParams,
  body: z.object({ role: grantRoleField, acknowledgeManager: z.boolean().optional() }).strict(),
});

export const memberIdSchema = z.object({ params: memberParams });

export const learningsQuerySchema = z.object({
  params: idParams,
  query: z.object({
    status: z.enum(['proposed', 'approved', 'rejected', 'superseded', 'all']).optional(),
    limit: z.coerce.number().int().min(1).max(TEAM_LIMITS.learningsPageMax).optional(),
  }),
});

const learningKeyField = z.string().trim().min(1, 'Give the learning a short label').max(TEAM_LIMITS.learningKeyMax, `A label must be at most ${TEAM_LIMITS.learningKeyMax} characters`).refine(NO_NUL, 'Invalid label');
const learningValueField = z.string().trim().min(1, 'Write the learning').max(TEAM_LIMITS.learningValueMax, `A learning must be at most ${TEAM_LIMITS.learningValueMax} characters`).refine(NO_NUL, 'Invalid text');

export const addLearningSchema = z.object({
  params: idParams,
  body: z.object({ key: learningKeyField, value: learningValueField }).strict(),
});

const learningParams = z.object({ id: uuidString('Invalid agent ID'), learningId: uuidString('Invalid learning ID') });

export const reviewLearningSchema = z.object({
  params: learningParams,
  body: z.object({ action: z.enum(['approve', 'reject'], 'Choose approve or reject'), key: learningKeyField.optional(), value: learningValueField.optional() }).strict(),
});

export const learningIdSchema = z.object({ params: learningParams });

export const analyticsSchema = z.object({
  params: idParams,
  query: z.object({ days: z.coerce.number().int().refine((n) => (TEAM_LIMITS.analyticsWindows as readonly number[]).includes(n), 'Choose 7 or 30 days').optional() }),
});

const router = Router();

// GET /named-agents — List my agents with their status, schedules and what is waiting on me
router.get('/named-agents', rejectChild, list);

// GET /named-agents/meta — Agent form metadata: bounds, tool groups, colours, rule categories (+ models for admins)
router.get('/named-agents/meta', rejectChild, meta);

// GET /named-agents/activity — The activity feed across all my agents (filter by agentId; paginated by cursor)
router.get('/named-agents/activity', rejectChild, validate(activitySchema), activity);

// GET /named-agents/widget-summary — Counts only, for the mobile home-screen widgets: each agent's status, open findings, pending approvals and last activity (private; ETag-revalidated, so an unchanged summary is a 304)
router.get('/named-agents/widget-summary', rejectChild, widgetSummary);

// GET /named-agents/templates — Curated reusable-agent template gallery (Hermes-Plus; metadata only, no writes)
router.get('/named-agents/templates', rejectChild, templates);

// POST /named-agents/templates/:templateId/use — Create an agent from a curated template (pins its built-in skills; schedules/watches start paused)
router.post('/named-agents/templates/:templateId/use', rejectChild, validate(useAgentTemplateSchema), useTemplate);

// POST /named-agents/import — Import an Agent Pack v1 as a new agent (fail-closed scan; schedules/watches start paused)
router.post('/named-agents/import', rejectChild, validate(importAgentPackSchema), importPack);

// POST /named-agents — Create an agent and its home conversation (400 at the 10-agent cap; model is admin-only)
router.post('/named-agents', rejectChild, validate(createNamedAgentSchema), create);

// GET /named-agents/:id — Get one of my agents (responsibilities, rules, schedules)
router.get('/named-agents/:id', rejectChild, validate(namedAgentIdSchema), get);

// GET /named-agents/:id/pack — Export the agent as a versioned, secret-free Agent Pack (JSON download; Hermes-Plus)
router.get('/named-agents/:id/pack', rejectChild, validate(namedAgentIdSchema), exportPack);

// POST /named-agents/:id/clone — One-click clone of an owned agent (pinned skills + tool templates; schedules/watches start paused)
router.post('/named-agents/:id/clone', rejectChild, validate(namedAgentIdSchema), clonePack);

// GET /named-agents/:id/skills — The agent's pinned SKILL.md definitions (Hermes-Plus)
router.get('/named-agents/:id/skills', rejectChild, validate(namedAgentIdSchema), listSkills);

// POST /named-agents/:id/skills — Pin a SKILL.md definition (or a built-in library skill) to this agent
router.post('/named-agents/:id/skills', rejectChild, validate(pinAgentSkillSchema), pinSkill);

// PATCH /named-agents/:id/skills/:name — Edit a pinned skill's description or body (re-scanned)
router.patch('/named-agents/:id/skills/:name', rejectChild, validate(updateAgentSkillSchema), updateSkill);

// DELETE /named-agents/:id/skills/:name — Unpin a skill from this agent
router.delete('/named-agents/:id/skills/:name', rejectChild, validate(agentSkillNameSchema), unpinSkill);

// PATCH /named-agents/:id — Edit an agent (model is admin-only; rules may only tighten)
router.patch('/named-agents/:id', rejectChild, validate(updateNamedAgentSchema), update);

// DELETE /named-agents/:id — Delete an agent: archive it (stops it, cancels its schedules, keeps its history and memory)
router.delete('/named-agents/:id', rejectChild, validate(namedAgentIdSchema), remove);

// POST /named-agents/:id/handoff — Hand the agent a task now; it runs in the agent's home conversation (409 when paused or stopped)
router.post('/named-agents/:id/handoff', rejectChild, validate(handoffSchema), handoff);

// POST /named-agents/:id/pause — Pause: schedules stop firing and new tasks wait; a run in progress finishes
router.post('/named-agents/:id/pause', rejectChild, validate(namedAgentIdSchema), pause);

// POST /named-agents/:id/resume — Resume a paused or stopped agent; tasks that waited are delivered
router.post('/named-agents/:id/resume', rejectChild, validate(namedAgentIdSchema), resume);

// POST /named-agents/:id/stop — Stop: cancel the run in progress, drop waiting tasks and pause
router.post('/named-agents/:id/stop', rejectChild, validate(namedAgentIdSchema), stop);

// POST /named-agents/:id/schedules — Add a schedule (a recurring or one-time run in the agent's conversation)
router.post('/named-agents/:id/schedules', rejectChild, validate(addScheduleSchema), addSchedule);

// PATCH /named-agents/:id/schedules/:scheduleId — Pause or resume one of the agent's schedules
router.patch('/named-agents/:id/schedules/:scheduleId', rejectChild, validate(updateScheduleSchema), updateSchedule);

// DELETE /named-agents/:id/schedules/:scheduleId — Remove one of the agent's schedules
router.delete('/named-agents/:id/schedules/:scheduleId', rejectChild, validate(scheduleIdSchema), removeSchedule);

// GET /named-agents/:id/memories — What the agent remembers (its own memory, apart from yours)
router.get('/named-agents/:id/memories', rejectChild, validate(namedAgentIdSchema), memories);

// POST /named-agents/:id/memories — Add a fact to the agent's memory
router.post('/named-agents/:id/memories', rejectChild, validate(addMemorySchema), addMemory);

// DELETE /named-agents/:id/memories/:memoryId — Delete one fact from the agent's memory
router.delete('/named-agents/:id/memories/:memoryId', rejectChild, validate(memoryIdSchema), removeMemory);

// POST /named-agents/:id/memories/:memoryId/share — Copy one of the agent's facts into my general memory
router.post('/named-agents/:id/memories/:memoryId/share', rejectChild, validate(memoryIdSchema), shareMemory);

// PATCH /named-agents/:id/memories/:memoryId — Mark one of the agent's facts shareable (or not) in Slack / Teams channels
router.patch('/named-agents/:id/memories/:memoryId', rejectChild, validate(updateMemorySchema), updateMemory);

// GET /named-agents/:id/channels — The agent's Slack / Teams channel bindings, which providers are set up, and the limits
router.get('/named-agents/:id/channels', rejectChild, validate(namedAgentIdSchema), channels);

// POST /named-agents/:id/channels — Bind the agent to a Slack / Teams channel (configured providers only; one watcher per channel)
router.post('/named-agents/:id/channels', rejectChild, validate(addChannelSchema), addChannel);

// PATCH /named-agents/:id/channels/:bindingId — Change a binding: mode, offers, who may ask, and the channel-safe access switches
router.patch('/named-agents/:id/channels/:bindingId', rejectChild, validate(updateChannelSchema), updateChannel);

// DELETE /named-agents/:id/channels/:bindingId — Remove the agent from a channel
router.delete('/named-agents/:id/channels/:bindingId', rejectChild, validate(channelBindingIdSchema), removeChannel);

// GET /named-agents/:id/proactive — The agent's proactive setting, the sources it can read, the next and the last pass
router.get('/named-agents/:id/proactive', rejectChild, validate(namedAgentIdSchema), proactive);

// PUT /named-agents/:id/proactive — Turn proactive work on or off and choose its sources, cadence, working and quiet hours (connected sources only)
router.put('/named-agents/:id/proactive', rejectChild, validate(proactiveUpdateSchema), updateProactive);

// POST /named-agents/:id/proactive/run — Run a proactive pass now, in the background (409 when paused, stopped, off or already running)
router.post('/named-agents/:id/proactive/run', rejectChild, validate(namedAgentIdSchema), runProactive);

// GET /named-agents/:id/findings — What the agent's proactive passes found (filter by status; paginated by cursor)
router.get('/named-agents/:id/findings', rejectChild, validate(findingsQuerySchema), findings);

// PATCH /named-agents/:id/findings/:findingId — Mark a finding done, dismiss it, snooze it or reopen it
router.patch('/named-agents/:id/findings/:findingId', rejectChild, validate(findingActionSchema), updateFinding);

// POST /named-agents/:id/thread — Open my conversation with the agent (the owner's home, or a team member's own thread; created on first use)
router.post('/named-agents/:id/thread', rejectChild, validate(namedAgentIdSchema), openThread);

// GET /named-agents/:id/team — The agent's team: where it is published, who has a role, the team-wide default and each app's identity
router.get('/named-agents/:id/team', rejectChild, validate(namedAgentIdSchema), team);

// POST /named-agents/:id/publish — Publish the agent to a team you belong to (owner only; never a personal workspace)
router.post('/named-agents/:id/publish', rejectChild, validate(publishSchema), publish);

// POST /named-agents/:id/unpublish — Unpublish a team agent (its owner, or an admin of its team); access ends at once
router.post('/named-agents/:id/unpublish', rejectChild, validate(namedAgentIdSchema), unpublish);

// PATCH /named-agents/:id/team — Change the team-wide default role and each app's identity (only the owner can lend their own account)
router.patch('/named-agents/:id/team', rejectChild, validate(teamSettingsSchema), updateTeam);

// POST /named-agents/:id/team/members — Give a member of the team a role on the agent (managers only by the owner)
router.post('/named-agents/:id/team/members', rejectChild, validate(addMemberSchema), addMember);

// PATCH /named-agents/:id/team/members/:userId — Change someone's role on the agent
router.patch('/named-agents/:id/team/members/:userId', rejectChild, validate(updateMemberSchema), updateMember);

// DELETE /named-agents/:id/team/members/:userId — Remove someone's role on the agent
router.delete('/named-agents/:id/team/members/:userId', rejectChild, validate(memberIdSchema), removeMember);

// GET /named-agents/:id/learnings — The team learnings: the review queue for managers, the approved ones and your own proposals for collaborators
router.get('/named-agents/:id/learnings', rejectChild, validate(learningsQuerySchema), learnings);

// POST /named-agents/:id/learnings — Add a team learning directly (managers and the owner; approved at once)
router.post('/named-agents/:id/learnings', rejectChild, validate(addLearningSchema), createLearning);

// PATCH /named-agents/:id/learnings/:learningId — Approve (optionally edited) or reject a proposed team learning
router.patch('/named-agents/:id/learnings/:learningId', rejectChild, validate(reviewLearningSchema), reviewLearning);

// DELETE /named-agents/:id/learnings/:learningId — Remove a team learning
router.delete('/named-agents/:id/learnings/:learningId', rejectChild, validate(learningIdSchema), removeLearning);

// GET /named-agents/:id/analytics — Usage over 7 or 30 days: the team's for managers and the owner, your own for collaborators (counts only)
router.get('/named-agents/:id/analytics', rejectChild, validate(analyticsSchema), analytics);

export default router;
