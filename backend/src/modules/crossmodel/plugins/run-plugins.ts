/**
 * ENG-9 — the plugins of ONE agent run (the "extra source at run start"
 * pattern of the user's MCP tools and ENG-6 skills).
 *
 * coding/agent.ts calls loadRunPlugins() once per agentLoop when
 * DIGBY_PLUGINS_DIR is set:
 *   - HOOKS apply to every run — chat and coding, the lead and every worker,
 *     guests included: they are the instance's policy (an audit log, a deny
 *     rule), not a feature of one user;
 *   - TOOLS go to the orchestrator / chat lead of a signed-in, non-anonymous
 *     run only (workers keep their role's tool policy), and an unattended run
 *     is offered the read-only ones only. A Digby Kids (child) account is
 *     offered none, matching ENG-6 skills; if the account can't be looked up
 *     the tools are withheld (fail closed).
 * No active plugin ⇒ null, and the run is byte-identical to a run without
 * plugin support.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { activePlugins } from './plugin-registry';
import { PluginHookRunner } from './plugin-hooks';
import { executePluginTool, pluginToolEntries, type PluginToolEntry } from './plugin-tools';

export interface RunPluginTools {
  names: ReadonlySet<string>;
  schemas: PluginToolEntry['schema'][];
  /** false = the tool changes data (the permission mode applies). */
  isReadOnly(name: string): boolean | undefined;
  /** The plugin that offers a tool (for messages). */
  pluginOf(name: string): string | undefined;
  execute(name: string, args: unknown): Promise<string>;
}

export interface RunPlugins {
  /** Null when no active plugin declares a hook. */
  hooks: PluginHookRunner | null;
  /** Null when this run is offered no plugin tool. */
  tools: RunPluginTools | null;
  /** Names of the active plugins (for the run's progress line). */
  pluginNames: string[];
  statusLines: string[];
}

/** True only when the account is known NOT to be a child account. */
async function adultAccount(userId: string): Promise<boolean> {
  try {
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { isChild: true } });
    return !!row && !row.isChild;
  } catch (err: any) {
    logger.warn(`plugins: account lookup failed, plugin tools withheld this run: ${err?.message || err}`);
    return false;
  }
}

export async function loadRunPlugins(opts: { withTools: boolean; machine: boolean; userId?: string | null }): Promise<RunPlugins | null> {
  const set = await activePlugins();
  if (!set || (!set.plugins.length && !set.blockingHooks.length)) return null;
  // Digby Kids: hooks still apply (instance policy), but no plugin tools.
  if (opts.withTools && set.plugins.length && (!opts.userId || !(await adultAccount(opts.userId)))) opts = { ...opts, withTools: false };
  const hookList = [...set.blockingHooks, ...set.plugins.flatMap((p) => p.hooks)];
  const hooks = hookList.length ? new PluginHookRunner(hookList) : null;
  const statusLines: string[] = [];
  let tools: RunPluginTools | null = null;
  if (opts.withTools) {
    const { entries, statusLines: lines } = pluginToolEntries(set.plugins, { machine: opts.machine });
    statusLines.push(...lines);
    if (entries.length) {
      const byName = new Map(entries.map((e) => [e.exposed, e]));
      tools = {
        names: new Set(byName.keys()),
        schemas: entries.map((e) => e.schema),
        isReadOnly: (name) => byName.get(name)?.readOnly,
        pluginOf: (name) => byName.get(name)?.plugin,
        execute: async (name, args) => {
          const entry = byName.get(name);
          if (!entry) return JSON.stringify({ ok: false, tool: name, reason: 'not_available', message: `${name} is not offered on this run.` });
          return executePluginTool(entry, args);
        },
      };
    }
  }
  if (!hooks && !tools) return null;
  const pluginNames = set.plugins.map((p) => p.manifest.name);
  if (opts.withTools && pluginNames.length) statusLines.unshift(`Instance plugins on this run: ${pluginNames.join(', ')}`);
  if (set.blockingHooks.length) {
    statusLines.push(`Plugin check unavailable (${set.blockingHooks.map((h) => h.plugin).join(', ')}) — tool calls are blocked until an admin fixes it`);
  }
  return { hooks, tools, pluginNames, statusLines };
}
