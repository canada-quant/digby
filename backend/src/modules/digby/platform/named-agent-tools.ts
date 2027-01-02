/**
 * Agent tools for creating and operating the user's dedicated Named Agents:
 *
 *   - `list_agents`   (READ, never gated)
 *   - `manage_agent`  (MUTATING, live-user-turn only; conditional confirmation card for
 *                      destructive lifecycle actions: `stop` and `archive`)
 *
 * Lets a plain Digby chat respond to "build me an agent..." / "create a dedicated
 * agent..." by creating a real `NamedAgent` with its own dedicated home conversation
 * (`homeChatId`), standing responsibilities, tool scope, private memory, optional
 * schedules attached to THAT agent's home conversation, optional proactive watch,
 * and optional immediate `initialTask` hand-off — rather than slapping schedules
 * onto the current chat.
 *
 * Import-light leaf: statically imports only types and pure leaves so keyless Jest
 * suites reaching `platform-tools.ts` never drag in Prisma/Redis/env.
 */

import type { ToolContext } from '../coding/tools';
import type { NamedAgentViewer } from '../named-agents/named-agents.service';
import { isOwnerLiveTurn } from './chat-capability-tools';
import { NAMED_AGENT_COLORS, NAMED_AGENT_LIMITS } from '../named-agents/named-agent-limits';
import { ASSISTANT_TOOL_GROUP_IDS } from '../assistants/assistant-tools';

export const NAMED_AGENT_TOOL_NAMES = ['list_agents', 'manage_agent'] as const;

const CONFIRMATION_ID_PARAM = {
  type: 'string',
  description: 'Omit on the first call. If the call returned needsConfirmation, re-call with just this confirmationId after the user confirms.',
};

export const NAMED_AGENT_TOOL_SCHEMA = [
  {
    type: 'function' as const,
    function: {
      name: 'list_agents',
      description: 'List the user\'s dedicated Named Agents (id, name, description, status, homeChatId, toolGroups, schedules, proactive watch, and links). Pass `agent` (id or name) to inspect one agent\'s full responsibilities, schedules, and proactive settings. Read-only, never gated.',
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Optional agent id or name to inspect in full detail (including instructions, schedules, and proactive config).' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'manage_agent',
      description: 'Create, configure, schedule, hand off tasks to, or manage a dedicated Named Agent with its own home session, standing responsibilities, tool scope, private memory, schedules, and optional proactive inbox/calendar/documents watch. Live user turn only. Use action "create" when the user asks to build a dedicated or autonomous agent (attaching optional schedule, proactive watch, and initialTask directly to the new agent\'s session). Pin per-agent skills with "pin_skill" / "unpin_skill", and move an agent between accounts with "export_pack" / "import_pack" / "clone" (versioned secret-free Agent Packs; imported schedules and watches start paused). Actions "stop" and "archive" stage a confirmation card.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'create',
              'update',
              'add_schedule',
              'toggle_schedule',
              'remove_schedule',
              'configure_proactive',
              'run_proactive',
              'handoff',
              'pause',
              'resume',
              'stop',
              'archive',
              'pin_skill',
              'unpin_skill',
              'export_pack',
              'import_pack',
              'clone',
            ],
            description: 'Operation to perform on a dedicated Named Agent.',
          },
          agent: { type: 'string', description: 'Target agent id or name from list_agents (required for every action except create).' },
          name: { type: 'string', description: 'Agent display name (required for create; max 80 chars, single line).' },
          description: { type: 'string', description: 'One-line summary of what the agent owns (max 200 chars).' },
          instructions: { type: 'string', description: 'Standing responsibilities, workflow steps, sources, output format, and hard guardrails for the agent.' },
          emoji: { type: 'string', description: 'Optional single emoji avatar.' },
          color: { type: 'string', enum: [...NAMED_AGENT_COLORS], description: 'Optional avatar colour.' },
          toolGroups: {
            type: 'array',
            items: { type: 'string', enum: [...ASSISTANT_TOOL_GROUP_IDS] },
            description: 'Optional list of tool groups to narrow this agent to. Omit to allow the default tool set.',
          },
          readsUserMemory: { type: 'boolean', description: 'Whether this agent may also read the owner\'s general memory (defaults to true on create).' },
          schedule: {
            type: 'object',
            description: 'Optional schedule attached to the agent\'s dedicated home session (for create or add_schedule).',
            properties: {
              prompt: { type: 'string', description: 'Standalone prompt the agent runs on each firing.' },
              kind: { type: 'string', enum: ['recurring', 'once'], description: 'Recurring or one-shot (default recurring).' },
              cronExpr: { type: 'string', description: '5-field cron expression (e.g. "0 8 * * *" for 8:00 AM daily).' },
              timezone: { type: 'string', description: 'IANA timezone for cronExpr (e.g. "America/Vancouver").' },
              intervalMinutes: { type: 'number', description: 'Cadence in minutes (minimum 15) when cronExpr is omitted.' },
              label: { type: 'string', description: 'Optional short display label for the schedule.' },
              maxRuns: { type: 'number', description: 'Optional runaway cap on total firings.' },
            },
          },
          scheduleId: { type: 'string', description: 'Schedule id on the target agent (for toggle_schedule / remove_schedule).' },
          enabled: { type: 'boolean', description: 'Target enabled state (for toggle_schedule or configure_proactive).' },
          proactive: {
            type: 'object',
            description: 'Optional proactive inbox/calendar/documents watch settings (for create or configure_proactive).',
            properties: {
              enabled: { type: 'boolean', description: 'Turn proactive watch on or off.' },
              sources: {
                type: 'object',
                description: 'Which connected sources to scan.',
                properties: {
                  mail: { type: 'boolean' },
                  calendar: { type: 'boolean' },
                  documents: { type: 'boolean' },
                },
              },
              cadenceHours: { type: 'number', enum: [2, 4, 8], description: 'Hours between working-hour passes (2, 4, or 8).' },
              morningPass: { type: 'boolean', description: 'Run a pass at the start of each working day.' },
              weekdaysOnly: { type: 'boolean', description: 'Run passes Monday–Friday only.' },
              autoDraftFollowUps: { type: 'boolean', description: 'Allow proactive passes to save follow-up drafts (default false).' },
            },
          },
          initialTask: { type: 'string', description: 'Optional first task handed off immediately to the new agent\'s dedicated session right after create.' },
          task: { type: 'string', description: 'Task prompt to deliver into the agent\'s dedicated session (required for handoff).' },
          skill: {
            type: 'object',
            description: 'For pin_skill: the SKILL.md definition to pin to THIS agent. Pass librarySkill (a built-in skill name from the skill library) OR skillMd (a complete SKILL.md text) OR name + description + body. Pinned skills appear as scope "agent" only in this agent\'s chats.',
            properties: {
              librarySkill: { type: 'string', description: 'Built-in library skill name to pin (snapshot of its SKILL.md definition).' },
              skillMd: { type: 'string', description: 'A complete SKILL.md definition (front-matter name + description, then the body).' },
              name: { type: 'string', description: 'Skill name (lowercase letters, digits, hyphens).' },
              description: { type: 'string', description: 'One-line description the agent reads to decide when to use it.' },
              body: { type: 'string', description: 'The skill instructions.' },
            },
          },
          skillName: { type: 'string', description: 'For unpin_skill: the pinned skill name to remove from the agent.' },
          pack: { type: 'string', description: 'For import_pack: the Agent Pack v1 document as a JSON string (the exact contents of an exported .agent-pack.json file).' },
          confirmationId: CONFIRMATION_ID_PARAM,
        },
        required: ['action'],
      },
    },
  },
];

// ── Pure helpers ─────────────────────────────────────────────────────────────

const j = (obj: unknown): string => JSON.stringify(obj, null, 1);
const refuse = (tool: string, reason: string, message: string, extra: Record<string, unknown> = {}): string =>
  j({ ok: false, tool, reason, message, ...extra });

function isAnonymous(ctx: ToolContext): boolean {
  return !ctx.userId || ctx.userId === 'anonymous' || ctx.userId.startsWith('anon-');
}

/**
 * Pure synchronous check used by `platform-tools.ts` gate: does this `manage_agent`
 * call require an explicit owner confirmation card (`NEVER_AUTONOMOUS_TOOLS`)?
 *
 * Cards when:
 *   - `stop`: cancels an active run and drops queued messages on the agent
 *   - `archive`: stops runs, cancels schedules, and archives the agent
 */
export function namedAgentMgmtNeedsCard(args: any): boolean {
  const action = String(args?.action ?? '').trim().toLowerCase();
  return action === 'stop' || action === 'archive';
}

/** Log-safe args summary — avoids dumping full instruction bodies into telemetry logs. */
export function namedAgentArgsForLog(args: any): string {
  return JSON.stringify({
    action: args?.action,
    agent: args?.agent,
    name: typeof args?.name === 'string' ? args.name.slice(0, 80) : undefined,
    hasInstructions: typeof args?.instructions === 'string' && args.instructions.trim().length > 0,
    hasSchedule: Boolean(args?.schedule && typeof args.schedule === 'object'),
    hasProactive: Boolean(args?.proactive && typeof args.proactive === 'object'),
    hasInitialTask: typeof args?.initialTask === 'string' && args.initialTask.trim().length > 0,
    hasTask: typeof args?.task === 'string' && args.task.trim().length > 0,
    scheduleId: args?.scheduleId,
    skillName: typeof args?.skillName === 'string' ? args.skillName.slice(0, 64) : undefined,
    hasSkill: Boolean(args?.skill && typeof args.skill === 'object'),
    hasPack: args?.pack !== undefined,
  });
}

async function db(): Promise<any> {
  return (await import('../../../config/database')).default;
}

async function loadViewer(userId: string): Promise<NamedAgentViewer | null> {
  try {
    const row = await (await db()).user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, email: true, isChild: true },
    });
    if (!row) return null;
    return { id: row.id, role: row.role, email: row.email ?? null, isChild: row.isChild === true };
  } catch {
    return null;
  }
}

async function audit(userId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await (await db()).activity.create({ data: { userId, action, resource: 'platform', metadata } });
  } catch { /* never break tool */ }
}

async function resolveAgentRef(viewer: NamedAgentViewer, ref: string): Promise<{ id: string; name: string } | null> {
  const needle = ref.trim();
  if (!needle) return null;
  const svc = await import('../named-agents/named-agents.service');
  const listed = await svc.listNamedAgents(viewer);
  const all = [...(listed.agents ?? []), ...(listed.teamAgents ?? [])];
  const exactId = all.find((a) => a.id === needle);
  if (exactId) return { id: exactId.id, name: exactId.name };
  const exactName = all.find((a) => a.name.toLowerCase() === needle.toLowerCase());
  if (exactName) return { id: exactName.id, name: exactName.name };
  const prefixMatches = all.filter((a) => a.id.startsWith(needle) || a.name.toLowerCase().includes(needle.toLowerCase()));
  if (prefixMatches.length === 1) return { id: prefixMatches[0].id, name: prefixMatches[0].name };
  return null;
}

function summarizeAgent(a: any) {
  return {
    id: a.id,
    name: a.name,
    description: a.description ?? '',
    emoji: a.emoji ?? null,
    color: a.color ?? null,
    status: a.status,
    homeChatId: a.homeChatId ?? null,
    readsUserMemory: a.readsUserMemory === true,
    toolGroups: a.toolGroups ?? null,
    schedulesCount: typeof a.schedulesCount === 'number' ? a.schedulesCount : Array.isArray(a.schedules) ? a.schedules.length : 0,
    lastHandoffAt: a.lastHandoffAt ?? null,
    agentUrl: `/digby/agents/${a.id}`,
    chatUrl: a.homeChatId ? `/digby?chat=${a.homeChatId}` : `/digby/agents/${a.id}`,
  };
}

function parseScheduleInput(raw: any): { ok: true; input: any } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'schedule must be an object with prompt and either cronExpr or intervalMinutes.' };
  }
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
  if (!prompt) return { ok: false, error: 'schedule.prompt is required.' };
  const kind: 'once' | 'recurring' = raw.kind === 'once' ? 'once' : 'recurring';
  const cronExpr = typeof raw.cronExpr === 'string' && raw.cronExpr.trim() ? raw.cronExpr.trim() : null;
  const timezone = typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 120) : null;
  const intervalMinutes = typeof raw.intervalMinutes === 'number' && Number.isFinite(raw.intervalMinutes) ? raw.intervalMinutes : undefined;
  const maxRuns = typeof raw.maxRuns === 'number' && Number.isFinite(raw.maxRuns) && raw.maxRuns > 0 ? Math.floor(raw.maxRuns) : undefined;
  if (!cronExpr && (intervalMinutes === undefined || intervalMinutes < 15)) {
    return { ok: false, error: 'schedule requires a 5-field cronExpr or intervalMinutes >= 15.' };
  }
  return {
    ok: true,
    input: {
      prompt,
      kind,
      ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
      ...(cronExpr ? { cronExpr } : {}),
      ...(timezone ? { timezone } : {}),
      ...(label ? { name: label } : {}),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
    },
  };
}

/** Confirmation-card staging for destructive `manage_agent` actions (`stop`, `archive`). */
export async function stageNamedAgentCard(
  ctx: ToolContext,
  args: any,
): Promise<{ ok: true; args: any; summary: string } | { ok: false; error: string }> {
  const tool = 'manage_agent';
  if (isAnonymous(ctx)) return { ok: false, error: refuse(tool, 'anonymous', 'Sign in to manage agents.') };
  if (!isOwnerLiveTurn(ctx)) {
    return { ok: false, error: refuse(tool, 'live_user_turn_required', 'Managing dedicated agents requires a live user turn.') };
  }
  const viewer = await loadViewer(ctx.userId);
  if (!viewer || viewer.isChild) {
    return { ok: false, error: refuse(tool, 'forbidden', 'Dedicated agents are unavailable on this account.') };
  }
  const action = String(args?.action ?? '').trim().toLowerCase();
  if (action === 'create') {
    const agentName = typeof args?.name === 'string' ? args.name.trim().replace(/[\r\n]+/g, ' ') : '';
    if (!agentName) {
      return { ok: false, error: refuse(tool, 'invalid', 'create requires "name" (1–80 chars, single line). Nothing was staged.') };
    }
    if (agentName.length > NAMED_AGENT_LIMITS.nameMax) {
      return { ok: false, error: refuse(tool, 'invalid', `Agent name must be at most ${NAMED_AGENT_LIMITS.nameMax} characters. Nothing was staged.`) };
    }
    return {
      ok: true,
      args: { ...(args ?? {}), action: 'create', name: agentName },
      summary: `Create dedicated agent "${agentName}" with its own home session, standing instructions, and configured schedules/watches.`,
    };
  }
  const ref = String(args?.agent ?? '').trim();
  if (!ref) {
    return { ok: false, error: refuse(tool, 'invalid', `${action} requires "agent" (id or name from list_agents). Nothing was staged.`) };
  }
  const found = await resolveAgentRef(viewer, ref);
  if (!found) {
    return { ok: false, error: refuse(tool, 'not_found', `No agent matching "${ref}" was found. Call list_agents first. Nothing was staged.`) };
  }
  const staged = { ...(args ?? {}), action, agent: found.id };
  const summary =
    action === 'archive'
      ? `Archive dedicated agent "${found.name}" — stops any active run, cancels its schedules, and archives its home conversation (transcript & memories are preserved).`
      : action === 'stop'
        ? `Stop dedicated agent "${found.name}" — cancels any active run, drops queued tasks, and leaves it stopped until resumed.`
        : `Run "${action}" on dedicated agent "${found.name}".`;
  return { ok: true, args: staged, summary };
}

/** Execute `list_agents` or `manage_agent`. Never throws. */
export async function executeNamedAgentTool(ctx: ToolContext, name: string, args: any): Promise<string> {
  try {
    if (isAnonymous(ctx)) return refuse(name, 'anonymous', 'Sign in to inspect or create dedicated agents.');
    const viewer = await loadViewer(ctx.userId);
    if (!viewer || viewer.isChild) {
      return refuse(name, 'forbidden', 'Dedicated agents are unavailable on this account.');
    }

    const svc = await import('../named-agents/named-agents.service');

    if (name === 'list_agents') {
      const ref = typeof args?.agent === 'string' ? args.agent.trim() : '';
      if (ref) {
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const detail = await svc.getNamedAgent(viewer, found.id);
        const { getProactive } = await import('../named-agents/proactive/proactive.service');
        const proactive = await getProactive(viewer, found.id).catch(() => null);
        return j({
          ok: true,
          tool: name,
          agent: {
            ...summarizeAgent(detail),
            instructions: detail.instructions,
            schedules: detail.schedules ?? [],
            proactive: proactive
              ? {
                  enabled: proactive.enabled,
                  cadenceHours: proactive.settings.cadenceHours,
                  sources: proactive.settings.sources,
                  available: proactive.available,
                  nextPassAt: proactive.nextPassAt,
                }
              : null,
          },
        });
      }
      const listed = await svc.listNamedAgents(viewer);
      const agents = (listed.agents ?? []).map(summarizeAgent);
      const teamAgents = (listed.teamAgents ?? []).map(summarizeAgent);
      return j({
        ok: true,
        tool: name,
        agents,
        teamAgents,
        limit: listed.limit ?? NAMED_AGENT_LIMITS.maxPerUser,
        remaining: Math.max(0, (listed.limit ?? NAMED_AGENT_LIMITS.maxPerUser) - agents.length),
        availableToolGroups: [...ASSISTANT_TOOL_GROUP_IDS],
      });
    }

    // manage_agent — live owner turn only
    if (!isOwnerLiveTurn(ctx)) {
      return refuse(
        name,
        'live_user_turn_required',
        'Creating or changing dedicated agents requires a live user turn (unattended machine runs cannot create or modify agents).',
      );
    }

    const action = String(args?.action ?? '').trim().toLowerCase();
    switch (action) {
      case 'create': {
        const agentName = typeof args?.name === 'string' ? args.name.trim().replace(/[\r\n]+/g, ' ') : '';
        if (!agentName) return refuse(name, 'invalid', 'create requires "name" (1–80 chars, single line).');
        if (agentName.length > NAMED_AGENT_LIMITS.nameMax) {
          return refuse(name, 'invalid', `Agent name must be at most ${NAMED_AGENT_LIMITS.nameMax} characters.`);
        }
        const description = typeof args?.description === 'string'
          ? args.description.trim().replace(/[\r\n]+/g, ' ').slice(0, NAMED_AGENT_LIMITS.descriptionMax)
          : '';
        const instructions = typeof args?.instructions === 'string' ? args.instructions : '';
        if (instructions.length > NAMED_AGENT_LIMITS.instructionsMax) {
          return refuse(name, 'invalid', `Instructions exceed the ${NAMED_AGENT_LIMITS.instructionsMax}-char limit.`);
        }
        const toolGroups = Array.isArray(args?.toolGroups) ? args.toolGroups : null;
        const readsUserMemory = args?.readsUserMemory === undefined ? true : args.readsUserMemory === true;

        // Pre-validate optional schedule BEFORE creating the agent so bad cron/interval fails cleanly.
        let parsedSchedule: any = null;
        if (args?.schedule !== undefined && args?.schedule !== null) {
          const check = parseScheduleInput(args.schedule);
          if (!check.ok) return refuse(name, 'invalid', check.error);
          parsedSchedule = check.input;
        }

        const created = await svc.createNamedAgent(viewer, {
          name: agentName,
          description,
          emoji: typeof args?.emoji === 'string' && args.emoji.trim() ? args.emoji.trim().slice(0, NAMED_AGENT_LIMITS.emojiMax) : null,
          color: typeof args?.color === 'string' ? (args.color as any) : null,
          instructions,
          toolGroups,
          readsUserMemory,
        });

        let createdSchedule: any = null;
        let scheduleError: string | null = null;
        if (parsedSchedule) {
          try {
            createdSchedule = await svc.addNamedAgentSchedule(viewer, created.id, parsedSchedule);
          } catch (err: any) {
            scheduleError = String(err?.message ?? err);
          }
        }

        let proactiveResult: any = null;
        let proactiveError: string | null = null;
        if (args?.proactive && typeof args.proactive === 'object') {
          try {
            const { updateProactive } = await import('../named-agents/proactive/proactive.service');
            proactiveResult = await updateProactive(viewer, created.id, args.proactive);
          } catch (err: any) {
            proactiveError = String(err?.message ?? err);
          }
        }

        let handoffResult: any = null;
        let handoffError: string | null = null;
        const initialTask = typeof args?.initialTask === 'string' ? args.initialTask.trim() : '';
        if (initialTask) {
          try {
            handoffResult = await svc.handOffToNamedAgent(viewer, created.id, { task: initialTask });
          } catch (err: any) {
            handoffError = String(err?.message ?? err);
          }
        }

        await audit(ctx.userId, 'platform.manage_agent.create', {
          agentId: created.id,
          homeChatId: created.homeChatId,
          withSchedule: Boolean(createdSchedule),
          withProactive: Boolean(proactiveResult?.enabled),
          withInitialTask: Boolean(handoffResult),
        });

        return j({
          ok: true,
          tool: name,
          action: 'create',
          agent: summarizeAgent(created),
          ...(createdSchedule ? { schedule: createdSchedule } : {}),
          ...(scheduleError ? { scheduleError } : {}),
          ...(proactiveResult ? { proactive: { enabled: proactiveResult.enabled, nextPassAt: proactiveResult.nextPassAt, sources: proactiveResult.settings.sources } } : {}),
          ...(proactiveError ? { proactiveError } : {}),
          ...(handoffResult ? { handoff: handoffResult } : {}),
          ...(handoffError ? { handoffError } : {}),
          message: `Created dedicated agent "${created.name}" with its own home session (${created.homeChatId ?? 'ready on first hand-off'}). Open it at /digby/agents/${created.id}${created.homeChatId ? ` or /digby?chat=${created.homeChatId}` : ''}.`,
        });
      }

      case 'update': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'update requires "agent" (id or name from list_agents).');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const patch: Record<string, unknown> = {};
        if (typeof args?.name === 'string' && args.name.trim()) patch.name = args.name.trim().replace(/[\r\n]+/g, ' ');
        if (typeof args?.description === 'string') patch.description = args.description.trim().replace(/[\r\n]+/g, ' ');
        if (typeof args?.instructions === 'string') patch.instructions = args.instructions;
        if (args?.emoji !== undefined) patch.emoji = typeof args.emoji === 'string' && args.emoji.trim() ? args.emoji.trim() : null;
        if (typeof args?.color === 'string') patch.color = args.color;
        if (args?.toolGroups !== undefined) patch.toolGroups = args.toolGroups;
        if (typeof args?.readsUserMemory === 'boolean') patch.readsUserMemory = args.readsUserMemory;
        if (Object.keys(patch).length === 0) return refuse(name, 'invalid', 'update requires at least one field to change.');
        const updated = await svc.updateNamedAgent(viewer, found.id, patch as any);
        await audit(ctx.userId, 'platform.manage_agent.update', { agentId: updated.id, fields: Object.keys(patch) });
        return j({ ok: true, tool: name, action: 'update', agent: summarizeAgent(updated), message: `Updated agent "${updated.name}".` });
      }

      case 'add_schedule': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'add_schedule requires "agent" (id or name from list_agents).');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const check = parseScheduleInput(args?.schedule ?? args);
        if (!check.ok) return refuse(name, 'invalid', check.error);
        const schedule = await svc.addNamedAgentSchedule(viewer, found.id, check.input);
        await audit(ctx.userId, 'platform.manage_agent.add_schedule', { agentId: found.id, scheduleId: schedule.id });
        return j({
          ok: true,
          tool: name,
          action: 'add_schedule',
          agentId: found.id,
          agentName: found.name,
          schedule,
          message: `Added schedule ${schedule.id} to agent "${found.name}"'s dedicated session.`,
        });
      }

      case 'toggle_schedule': {
        const ref = String(args?.agent ?? '').trim();
        const scheduleId = String(args?.scheduleId ?? '').trim();
        if (!ref || !scheduleId || typeof args?.enabled !== 'boolean') {
          return refuse(name, 'invalid', 'toggle_schedule requires agent, scheduleId, and enabled (boolean).');
        }
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const schedule = await svc.setNamedAgentScheduleEnabled(viewer, found.id, scheduleId, args.enabled);
        return j({ ok: true, tool: name, action: 'toggle_schedule', agentId: found.id, schedule });
      }

      case 'remove_schedule': {
        const ref = String(args?.agent ?? '').trim();
        const scheduleId = String(args?.scheduleId ?? '').trim();
        if (!ref || !scheduleId) return refuse(name, 'invalid', 'remove_schedule requires agent and scheduleId.');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        await svc.removeNamedAgentSchedule(viewer, found.id, scheduleId);
        return j({ ok: true, tool: name, action: 'remove_schedule', agentId: found.id, scheduleId, removed: true });
      }

      case 'configure_proactive': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'configure_proactive requires "agent".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const patch = args?.proactive && typeof args.proactive === 'object' ? args.proactive : { enabled: args?.enabled };
        const { updateProactive } = await import('../named-agents/proactive/proactive.service');
        const view = await updateProactive(viewer, found.id, patch);
        return j({
          ok: true,
          tool: name,
          action: 'configure_proactive',
          agentId: found.id,
          proactive: { enabled: view.enabled, cadenceHours: view.settings.cadenceHours, sources: view.settings.sources, nextPassAt: view.nextPassAt },
        });
      }

      case 'run_proactive': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'run_proactive requires "agent".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const { runProactiveNow } = await import('../named-agents/proactive/proactive.service');
        const started = await runProactiveNow(viewer, found.id);
        return j({ ok: true, tool: name, action: 'run_proactive', agentId: found.id, ...started });
      }

      case 'handoff': {
        const ref = String(args?.agent ?? '').trim();
        const task = typeof args?.task === 'string' ? args.task.trim() : '';
        if (!ref || !task) return refuse(name, 'invalid', 'handoff requires "agent" and "task".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const res = await svc.handOffToNamedAgent(viewer, found.id, { task });
        await audit(ctx.userId, 'platform.manage_agent.handoff', { agentId: found.id, chatId: res.chatId, delivery: res.delivery });
        return j({
          ok: true,
          tool: name,
          action: 'handoff',
          agentId: found.id,
          agentName: found.name,
          ...res,
          chatUrl: `/digby?chat=${res.chatId}`,
          message: `Handed off task to "${found.name}" (${res.delivery}) in its dedicated session (/digby?chat=${res.chatId}).`,
        });
      }

      case 'pause': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'pause requires "agent".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const res = await svc.pauseNamedAgent(viewer, found.id);
        return j({ ok: true, tool: name, action: 'pause', agent: summarizeAgent(res) });
      }

      case 'resume': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'resume requires "agent".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const res = await svc.resumeNamedAgent(viewer, found.id);
        return j({ ok: true, tool: name, action: 'resume', agent: summarizeAgent(res) });
      }

      case 'stop': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'stop requires "agent".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const res = await svc.stopNamedAgent(viewer, found.id);
        return j({ ok: true, tool: name, action: 'stop', agent: summarizeAgent(res), stopped: res.stopped });
      }

      case 'archive': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'archive requires "agent".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        await svc.archiveNamedAgent(viewer, found.id);
        return j({ ok: true, tool: name, action: 'archive', agentId: found.id, archived: true, message: `Archived agent "${found.name}".` });
      }

      case 'pin_skill': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'pin_skill requires "agent" and "skill".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const skillArgs = args?.skill && typeof args.skill === 'object' ? args.skill : {};
        if (!skillArgs.librarySkill && !skillArgs.skillMd && !(skillArgs.name && skillArgs.description && skillArgs.body)) {
          return refuse(name, 'invalid', 'pin_skill requires skill.librarySkill, skill.skillMd, or skill.name + skill.description + skill.body.');
        }
        const { pinAgentSkill } = await import('../named-agents/agent-skills/agent-skills.service');
        const res: any = await pinAgentSkill(viewer, found.id, skillArgs);
        await audit(ctx.userId, 'platform.manage_agent.pin_skill', { agentId: found.id, skill: res.skill?.name });
        return j({
          ok: true,
          tool: name,
          action: 'pin_skill',
          agentId: found.id,
          agentName: found.name,
          skill: { name: res.skill?.name, description: res.skill?.description },
          scan: res.scan,
          message: `Pinned skill "${res.skill?.name}" to agent "${found.name}". It is now available only in that agent\'s chats.`,
        });
      }

      case 'unpin_skill': {
        const ref = String(args?.agent ?? '').trim();
        const sk = String(args?.skillName ?? args?.skill?.name ?? '').trim();
        if (!ref || !sk) return refuse(name, 'invalid', 'unpin_skill requires "agent" and "skillName".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const { unpinAgentSkill } = await import('../named-agents/agent-skills/agent-skills.service');
        const res = await unpinAgentSkill(viewer, found.id, sk);
        await audit(ctx.userId, 'platform.manage_agent.unpin_skill', { agentId: found.id, skill: sk });
        return j({ ok: true, tool: name, action: 'unpin_skill', agentId: found.id, agentName: found.name, ...res, message: `Unpinned skill "${sk}" from agent "${found.name}".` });
      }

      case 'export_pack': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'export_pack requires "agent".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const { exportAgentPack } = await import('../named-agents/agent-pack/agent-pack.service');
        const result = await exportAgentPack(viewer, found.id);
        await audit(ctx.userId, 'platform.manage_agent.export_pack', { agentId: found.id, bytes: result.json.length });
        const downloadPath = `/api/digby/named-agents/${found.id}/pack`;
        if (result.json.length > 20_000) {
          return j({
            ok: true,
            tool: name,
            action: 'export_pack',
            agentId: found.id,
            agentName: found.name,
            packTooLarge: true,
            bytes: result.json.length,
            filename: result.filename,
            downloadPath,
            warnings: result.warnings,
            notes: result.notes,
            message: `The pack for "${found.name}" is ${result.json.length} bytes — too large to return inline. Download it at ${downloadPath} (Agent Packs are versioned, secret-free JSON).`,
          });
        }
        return j({
          ok: true,
          tool: name,
          action: 'export_pack',
          agentId: found.id,
          agentName: found.name,
          filename: result.filename,
          downloadPath,
          pack: result.pack,
          warnings: result.warnings,
          notes: result.notes,
          message: `Exported "${found.name}" as an Agent Pack v1 (${result.json.length} bytes, secret-free). The pack is in "pack"; the owner can also download it at ${downloadPath}.`,
        });
      }

      case 'import_pack': {
        if (args?.pack === undefined || args?.pack === null) {
          return refuse(name, 'invalid', 'import_pack requires "pack" (an Agent Pack v1 object or its JSON text).');
        }
        const { importAgentPack } = await import('../named-agents/agent-pack/agent-pack.service');
        const result = await importAgentPack(viewer, args.pack);
        await audit(ctx.userId, 'platform.manage_agent.import_pack', { agentId: result.agent.id });
        return j({
          ok: true,
          tool: name,
          action: 'import_pack',
          agent: summarizeAgent(result.agent),
          imported: result.imported,
          message: `Imported agent "${result.agent.name}" from the Agent Pack. ${result.imported.skills.length} pinned skill(s), ${result.imported.customTools.length} custom tool(s), ${result.imported.schedules.length} schedule template(s) — schedules and watches start paused; enable them from the agent when ready.`,
        });
      }

      case 'clone': {
        const ref = String(args?.agent ?? '').trim();
        if (!ref) return refuse(name, 'invalid', 'clone requires "agent".');
        const found = await resolveAgentRef(viewer, ref);
        if (!found) return refuse(name, 'not_found', `No agent matching "${ref}" was found.`);
        const { cloneNamedAgent } = await import('../named-agents/agent-pack/agent-pack.service');
        const result = await cloneNamedAgent(viewer, found.id);
        await audit(ctx.userId, 'platform.manage_agent.clone', { sourceAgentId: found.id, agentId: result.agent.id });
        return j({
          ok: true,
          tool: name,
          action: 'clone',
          sourceAgentId: found.id,
          agent: summarizeAgent(result.agent),
          imported: result.imported,
          message: `Cloned "${found.name}" to "${result.agent.name}" with ${result.imported.skills.length} pinned skill(s). Schedule templates start paused.`,
        });
      }

      default:
        return refuse(
          name,
          'invalid_action',
          `Unknown action "${action}". Use one of: create, update, add_schedule, toggle_schedule, remove_schedule, configure_proactive, run_proactive, handoff, pause, resume, stop, archive, pin_skill, unpin_skill, export_pack, import_pack, clone.`,
        );
    }
  } catch (err: any) {
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    const reason = status === 404 ? 'not_found' : status === 409 ? 'conflict' : status === 403 ? 'forbidden' : status < 500 ? 'invalid' : 'error';
    return refuse(name, reason, String(err?.message ?? err));
  }
}
