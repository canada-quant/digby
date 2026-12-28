/**
 * Unified agent tool for reading & editing the user's account settings collections:
 *   - `skill`         — User Skills (`Account → Skills`): list, create, update, delete (scanSkill fail-closed; hot-reloads runSkills)
 *   - `prompt`        — Saved Prompts (`Account → Prompts`): list, create, update, delete
 *   - `approval_rule` — Approval Rules (`Account → Approvals`): list, create (tighten-only immediate), update/delete/allow (confirmed card)
 *   - `credential`    — Coding Credentials (`Account → Coding → Credentials`): list (metadata only, never values), delete (confirmed card)
 *
 * Import-light leaf: statically imports only types and pure leaves.
 */

import type { ToolContext } from '../coding/tools';

const isOwnerLiveTurn = (ctx: ToolContext): boolean =>
  !!ctx.userTurnAt && ctx.machineTriggered !== true && ctx.ownerDispatch !== true;

export const ACCOUNT_SETTINGS_TOOL_NAMES = ['manage_account_settings'] as const;

const CONFIRMATION_ID_PARAM = {
  type: 'string',
  description: 'Omit on the first call. If the call returned needsConfirmation, re-call with just this confirmationId after the user confirms in a new message.',
};

export const ACCOUNT_SETTINGS_TOOL_SCHEMA = [
  {
    type: 'function' as const,
    function: {
      name: 'manage_account_settings',
      description: 'Read or edit the user\'s account settings across skills (Account → Skills), saved prompts (Account → Prompts), approval rules (Account → Approvals), and coding credentials (Account → Coding → Credentials). action:"list" is read-only. On a live user turn, creating/updating/deleting skills (hot-reloaded immediately) or saved prompts, and adding stricter approval rules (ask/handoff), run directly. Editing/deleting/loosening an approval rule or deleting a coding credential always stages an owner confirmation card. Never exposes raw credential values.',
      parameters: {
        type: 'object',
        properties: {
          section: { type: 'string', enum: ['skill', 'prompt', 'approval_rule', 'credential'], description: 'Which settings collection to inspect or edit.' },
          action: { type: 'string', enum: ['list', 'create', 'update', 'delete'], description: 'Operation (credential supports list and delete; use store_secret to save new credentials).' },
          id: { type: 'string', description: 'Record id (or skill name / prompt /command slug for update or delete).' },
          name: { type: 'string', description: 'Skill name (lowercase slug) or prompt display name.' },
          description: { type: 'string', description: 'Skill one-line description.' },
          body: { type: 'string', description: 'Skill Markdown instructions or prompt template text.' },
          command: { type: 'string', description: 'Saved prompt /command slug (without leading slash).' },
          scope: { type: 'string', enum: ['category', 'tool', 'custom'], description: 'Approval rule scope.' },
          match: { type: 'string', description: 'Approval rule category id, tool name, or plain-language custom rule.' },
          decision: { type: 'string', enum: ['allow', 'ask', 'handoff'], description: 'Approval rule decision (allow stages a confirmation card).' },
          note: { type: 'string', description: 'Optional note on an approval rule.' },
          confirmationId: CONFIRMATION_ID_PARAM,
        },
        required: ['section', 'action'],
      },
    },
  },
];

// ── Pure helpers ─────────────────────────────────────────────────────────────

const j = (obj: unknown): string => JSON.stringify(obj, null, 1);
const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}): string =>
  j({ ok: false, tool: 'manage_account_settings', reason, message, ...extra });

function isAnonymous(ctx: ToolContext): boolean {
  return !ctx.userId || ctx.userId === 'anonymous' || ctx.userId.startsWith('anon-');
}

/**
 * Pure synchronous gate check: does this `manage_account_settings` call require an
 * explicit owner confirmation card (`NEVER_AUTONOMOUS_TOOLS`)?
 *   - approval_rule update / delete / decision:'allow' -> YES (security posture)
 *   - credential delete -> YES (irreversible secret removal)
 *   - list / skill / prompt / tighten-only approval_rule create -> NO (live-turn gated)
 */
export function accountSettingsNeedsCard(args: any): boolean {
  const section = String(args?.section ?? '').trim().toLowerCase();
  const action = String(args?.action ?? '').trim().toLowerCase();
  if (action === 'list') return false;
  if (section === 'credential' && action === 'delete') return true;
  if (section === 'approval_rule') {
    if (action === 'update' || action === 'delete') return true;
    if (action === 'create' && String(args?.decision ?? '').trim().toLowerCase() === 'allow') return true;
  }
  return false;
}

export function accountSettingsArgsForLog(args: any): string {
  return JSON.stringify({
    section: args?.section,
    action: args?.action,
    id: args?.id,
    name: args?.name,
    command: args?.command,
    scope: args?.scope,
    decision: args?.decision,
  });
}

async function db(): Promise<any> {
  return (await import('../../../config/database')).default;
}

async function isChildAccount(userId: string): Promise<boolean> {
  try {
    const row = await (await db()).user.findUnique({ where: { id: userId }, select: { isChild: true } });
    return !row || row.isChild === true;
  } catch {
    return true;
  }
}

async function audit(userId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await (await db()).activity.create({ data: { userId, action, resource: 'platform', metadata } });
  } catch { /* non-fatal */ }
}

// ── Staging hook ─────────────────────────────────────────────────────────────

export async function stageAccountSettingsCard(
  ctx: ToolContext,
  args: any,
): Promise<{ ok: true; args: any; summary: string } | { ok: false; error: string }> {
  if (isAnonymous(ctx)) return { ok: false, error: refuse('anonymous', 'Account settings need a signed-in user.') };
  if (!isOwnerLiveTurn(ctx)) return { ok: false, error: refuse('no_user_turn', 'Account settings changes require a live user turn. Nothing was staged.') };
  if (await isChildAccount(ctx.userId)) return { ok: false, error: refuse('child_account', 'Account settings are not available on this account.') };

  const section = String(args?.section ?? '').trim().toLowerCase();
  const action = String(args?.action ?? '').trim().toLowerCase();

  if (section === 'credential' && action === 'delete') {
    const ref = String(args?.id ?? args?.name ?? '').trim();
    if (!ref) return { ok: false, error: refuse('invalid', 'credential delete requires id (or envKey) from manage_account_settings({section:"credential", action:"list"}). Nothing was staged.') };
    const creds = await import('../coding/credentials.service');
    const all = await creds.listCredentials(ctx.userId);
    const match = all.find((c) => c.id === ref || c.injectedKey.toUpperCase() === ref.toUpperCase() || c.envKey.toUpperCase() === ref.toUpperCase());
    if (!match) return { ok: false, error: refuse('not_found', `No coding credential matching "${ref}" was found. Nothing was staged.`) };
    return {
      ok: true,
      args: { ...args, id: match.id },
      summary: `Delete encrypted coding credential ${match.injectedKey} (provider ${match.provider}). Any MCP server, custom tool, or coding lane referencing it will stop receiving it.`,
    };
  }

  if (section === 'approval_rule') {
    const rulesSvc = await import('../action-rules/action-rules.service');
    if (action === 'delete' || action === 'update') {
      const id = String(args?.id ?? '').trim();
      if (!id) return { ok: false, error: refuse('invalid', `approval_rule ${action} requires id from manage_account_settings({section:"approval_rule", action:"list"}). Nothing was staged.`) };
      const all = await rulesSvc.listActionRules(ctx.userId);
      const existing = all.find((r) => r.id === id);
      if (!existing) return { ok: false, error: refuse('not_found', `No approval rule with id "${id}" was found. Nothing was staged.`) };
      const desc = `${existing.scope} "${existing.match}" (${existing.decision})`;
      const summary = action === 'delete'
        ? `Delete approval rule ${desc}.`
        : `Update approval rule ${desc} → decision=${args?.decision ?? existing.decision}.`;
      return { ok: true, args: { ...args, id: existing.id }, summary };
    }
    if (action === 'create') {
      return {
        ok: true,
        args,
        summary: `Add approval rule (${args?.scope} "${args?.match}" → ${args?.decision}).`,
      };
    }
  }

  return { ok: true, args, summary: `Update account setting (${section} · ${action}).` };
}

// ── Executor ─────────────────────────────────────────────────────────────────

export async function executeAccountSettingsTool(ctx: ToolContext, args: any): Promise<string> {
  if (isAnonymous(ctx)) return refuse('anonymous', 'manage_account_settings needs a signed-in user.');
  if (await isChildAccount(ctx.userId)) return refuse('child_account', 'Account settings are not available on this account.');

  const section = String(args?.section ?? '').trim().toLowerCase();
  const action = String(args?.action ?? '').trim().toLowerCase();

  if (action !== 'list' && !isOwnerLiveTurn(ctx)) {
    return refuse('no_user_turn', 'Editing account settings only runs on a live user turn — never on an unattended/scheduled run.');
  }

  try {
    switch (section) {
      case 'skill': {
        const skillsSvc = await import('../skills/user-skills.service');
        if (action === 'list') {
          const skills = await skillsSvc.listUserSkills(ctx.userId);
          return j({ ok: true, tool: 'manage_account_settings', section, action, count: skills.length, skills });
        }
        const { scanSkill } = await import('../skills/skill-scan');
        if (action === 'create') {
          const name = String(args?.name ?? '').trim().toLowerCase();
          const description = String(args?.description ?? '').trim();
          const body = String(args?.body ?? '').trim();
          if (!name || !description || !body) return refuse('invalid', 'skill create requires name, description, and body.');
          let scan;
          try { scan = scanSkill({ name, description, body }); } catch {
            return refuse('scan_failed', 'Skill safety scanner failed — refused (fail-closed).');
          }
          if (!scan || scan.verdict !== 'clean') {
            const rules = (scan?.findings ?? []).slice(0, 5).map((f: any) => f.rule).join(', ');
            return refuse('blocked_by_scan', `Skill refused by safety scan (${scan?.verdict ?? 'unknown'}${rules ? `: ${rules}` : ''}). Remove secrets or unsafe instructions and retry.`);
          }
          const created = await skillsSvc.createUserSkill(ctx.userId, { name, description, body });
          await audit(ctx.userId, 'skill.create', { skillId: created.id, name: created.name, via: 'tool', chatId: ctx.sessionId });
          return j({
            ok: true, tool: 'manage_account_settings', section, action, mutated: true, hotReloadHint: 'skills',
            skill: { id: created.id, name: created.name, description: created.description },
            message: `Created and activated skill "${created.name}" in Account → Skills. It is loaded immediately for this run and all future runs.`,
          });
        }
        if (action === 'update') {
          const ref = String(args?.id ?? args?.name ?? '').trim();
          if (!ref) return refuse('invalid', 'skill update requires id or name.');
          const all = await skillsSvc.listUserSkills(ctx.userId);
          const match = all.find((s) => s.id === ref || s.name.toLowerCase() === ref.toLowerCase());
          if (!match) return refuse('not_found', `No user skill matching "${ref}" was found.`);
          const current = await skillsSvc.getUserSkill(ctx.userId, match.id);
          const nextName = args?.name !== undefined ? String(args.name).trim().toLowerCase() : current.name;
          const nextDesc = args?.description !== undefined ? String(args.description).trim() : current.description;
          const nextBody = args?.body !== undefined ? String(args.body).trim() : current.body;
          let scan;
          try { scan = scanSkill({ name: nextName, description: nextDesc, body: nextBody }); } catch {
            return refuse('scan_failed', 'Skill safety scanner failed — refused (fail-closed).');
          }
          if (!scan || scan.verdict !== 'clean') {
            const rules = (scan?.findings ?? []).slice(0, 5).map((f: any) => f.rule).join(', ');
            return refuse('blocked_by_scan', `Updated skill refused by safety scan (${scan?.verdict ?? 'unknown'}${rules ? `: ${rules}` : ''}).`);
          }
          const updated = await skillsSvc.updateUserSkill(ctx.userId, match.id, {
            ...(args?.name !== undefined ? { name: nextName } : {}),
            ...(args?.description !== undefined ? { description: nextDesc } : {}),
            ...(args?.body !== undefined ? { body: nextBody } : {}),
          });
          await audit(ctx.userId, 'skill.update', { skillId: updated.id, name: updated.name, via: 'tool', chatId: ctx.sessionId });
          return j({
            ok: true, tool: 'manage_account_settings', section, action, mutated: true, hotReloadHint: 'skills',
            skill: { id: updated.id, name: updated.name, description: updated.description },
            message: `Updated skill "${updated.name}" and reloaded it for this run.`,
          });
        }
        if (action === 'delete') {
          const ref = String(args?.id ?? args?.name ?? '').trim();
          if (!ref) return refuse('invalid', 'skill delete requires id or name.');
          const all = await skillsSvc.listUserSkills(ctx.userId);
          const match = all.find((s) => s.id === ref || s.name.toLowerCase() === ref.toLowerCase());
          if (!match) return refuse('not_found', `No user skill matching "${ref}" was found.`);
          await skillsSvc.deleteUserSkill(ctx.userId, match.id);
          await audit(ctx.userId, 'skill.delete', { skillId: match.id, name: match.name, via: 'tool', chatId: ctx.sessionId });
          return j({
            ok: true, tool: 'manage_account_settings', section, action, mutated: true, hotReloadHint: 'skills',
            deletedId: match.id, name: match.name,
            message: `Deleted skill "${match.name}".`,
          });
        }
        return refuse('invalid_action', `Unsupported action "${action}" for skill.`);
      }

      case 'prompt': {
        const promptsSvc = await import('../prompts/prompt-templates.service');
        if (action === 'list') {
          const prompts = await promptsSvc.listPromptTemplates(ctx.userId);
          return j({ ok: true, tool: 'manage_account_settings', section, action, count: prompts.length, prompts });
        }
        if (action === 'create') {
          const command = String(args?.command ?? '').replace(/^\/+/, '').trim().toLowerCase();
          const body = String(args?.body ?? '');
          const name = String(args?.name ?? command).trim();
          if (!command || !body.trim()) return refuse('invalid', 'prompt create requires command and body.');
          const created = await promptsSvc.createPromptTemplate(ctx.userId, { name, command, body });
          await audit(ctx.userId, 'prompt.create', { promptId: created.id, command: created.command, via: 'tool', chatId: ctx.sessionId });
          return j({ ok: true, tool: 'manage_account_settings', section, action, prompt: created, message: `Saved prompt /${created.command}.` });
        }
        if (action === 'update') {
          const ref = String(args?.id ?? args?.command ?? '').replace(/^\/+/, '').trim();
          if (!ref) return refuse('invalid', 'prompt update requires id or command.');
          const all = await promptsSvc.listPromptTemplates(ctx.userId);
          const match = all.find((p) => p.id === ref || p.command.toLowerCase() === ref.toLowerCase());
          if (!match) return refuse('not_found', `No saved prompt matching "${ref}" was found.`);
          const updated = await promptsSvc.updatePromptTemplate(ctx.userId, match.id, {
            ...(args?.name !== undefined ? { name: String(args.name) } : {}),
            ...(args?.command !== undefined ? { command: String(args.command).replace(/^\/+/, '').trim().toLowerCase() } : {}),
            ...(args?.body !== undefined ? { body: String(args.body) } : {}),
          });
          await audit(ctx.userId, 'prompt.update', { promptId: updated.id, command: updated.command, via: 'tool', chatId: ctx.sessionId });
          return j({ ok: true, tool: 'manage_account_settings', section, action, prompt: updated, message: `Updated saved prompt /${updated.command}.` });
        }
        if (action === 'delete') {
          const ref = String(args?.id ?? args?.command ?? '').replace(/^\/+/, '').trim();
          if (!ref) return refuse('invalid', 'prompt delete requires id or command.');
          const all = await promptsSvc.listPromptTemplates(ctx.userId);
          const match = all.find((p) => p.id === ref || p.command.toLowerCase() === ref.toLowerCase());
          if (!match) return refuse('not_found', `No saved prompt matching "${ref}" was found.`);
          await promptsSvc.deletePromptTemplate(ctx.userId, match.id);
          await audit(ctx.userId, 'prompt.delete', { promptId: match.id, command: match.command, via: 'tool', chatId: ctx.sessionId });
          return j({ ok: true, tool: 'manage_account_settings', section, action, deletedId: match.id, command: match.command, message: `Deleted saved prompt /${match.command}.` });
        }
        return refuse('invalid_action', `Unsupported action "${action}" for prompt.`);
      }

      case 'approval_rule': {
        const rulesSvc = await import('../action-rules/action-rules.service');
        if (action === 'list') {
          const rules = await rulesSvc.listActionRules(ctx.userId);
          return j({ ok: true, tool: 'manage_account_settings', section, action, count: rules.length, rules });
        }
        if (action === 'create') {
          const created = await rulesSvc.createActionRule(ctx.userId, {
            scope: args?.scope,
            match: args?.match,
            decision: args?.decision,
            ...(args?.note !== undefined ? { note: args.note } : {}),
          });
          await audit(ctx.userId, 'approval_rule.create', { ruleId: created.id, scope: created.scope, decision: created.decision, via: 'tool', chatId: ctx.sessionId });
          return j({ ok: true, tool: 'manage_account_settings', section, action, rule: created, message: `Added approval rule (${created.scope} "${created.match}" → ${created.decision}).` });
        }
        if (action === 'update') {
          const id = String(args?.id ?? '').trim();
          if (!id) return refuse('invalid', 'approval_rule update requires id.');
          const updated = await rulesSvc.updateActionRule(ctx.userId, id, {
            ...(args?.scope !== undefined ? { scope: args.scope } : {}),
            ...(args?.match !== undefined ? { match: args.match } : {}),
            ...(args?.decision !== undefined ? { decision: args.decision } : {}),
            ...(args?.note !== undefined ? { note: args.note } : {}),
          });
          await audit(ctx.userId, 'approval_rule.update', { ruleId: updated.id, decision: updated.decision, via: 'tool', chatId: ctx.sessionId });
          return j({ ok: true, tool: 'manage_account_settings', section, action, rule: updated, message: `Updated approval rule (${updated.scope} "${updated.match}" → ${updated.decision}).` });
        }
        if (action === 'delete') {
          const id = String(args?.id ?? '').trim();
          if (!id) return refuse('invalid', 'approval_rule delete requires id.');
          await rulesSvc.deleteActionRule(ctx.userId, id);
          await audit(ctx.userId, 'approval_rule.delete', { ruleId: id, via: 'tool', chatId: ctx.sessionId });
          return j({ ok: true, tool: 'manage_account_settings', section, action, deletedId: id, message: 'Deleted approval rule.' });
        }
        return refuse('invalid_action', `Unsupported action "${action}" for approval_rule.`);
      }

      case 'credential': {
        const creds = await import('../coding/credentials.service');
        if (action === 'list') {
          const list = await creds.listCredentials(ctx.userId);
          return j({
            ok: true, tool: 'manage_account_settings', section, action, count: list.length,
            credentials: list.map((c) => ({
              id: c.id, envKey: c.envKey, label: c.label, injectedKey: c.injectedKey,
              provider: c.provider, preview: c.preview, updatedAt: c.updatedAt,
            })),
          });
        }
        if (action === 'delete') {
          const ref = String(args?.id ?? args?.name ?? '').trim();
          if (!ref) return refuse('invalid', 'credential delete requires id or envKey.');
          const all = await creds.listCredentials(ctx.userId);
          const match = all.find((c) => c.id === ref || c.injectedKey.toUpperCase() === ref.toUpperCase() || c.envKey.toUpperCase() === ref.toUpperCase());
          if (!match) return refuse('not_found', `No coding credential matching "${ref}" was found.`);
          await creds.deleteCredential(ctx.userId, match.id);
          await audit(ctx.userId, 'coding_credential.delete', { id: match.id, injectedKey: match.injectedKey, via: 'tool', chatId: ctx.sessionId });
          return j({ ok: true, tool: 'manage_account_settings', section, action, deletedId: match.id, injectedKey: match.injectedKey, message: `Deleted coding credential ${match.injectedKey}.` });
        }
        return refuse('invalid_action', 'credential supports list and delete (use store_secret to save a new credential from a user paste).');
      }

      default:
        return refuse('invalid_section', `Unknown section "${section}" — use skill, prompt, approval_rule, or credential.`);
    }
  } catch (err: any) {
    return refuse('error', String(err?.message ?? err).slice(0, 400));
  }
}
