'use client';

/**
 * Lazy, TTL-cached loader for MCP server prompt templates surfaced in the chat
 * composer `/` slash menu (MCP 2026 parity). Fails open silently to `[]` when
 * unauthenticated, offline, or when no connected MCP server advertises prompts.
 */

import { useEffect, useState } from 'react';
import { mcpServersApi } from './api/mcp-servers';
import { sanitizeCommandInput, type SlashCommandItem } from './saved-prompts';

const CACHE_TTL_MS = 60_000;
let cachedAt = 0;
let cachedItems: SlashCommandItem[] = [];
let inflight: Promise<SlashCommandItem[]> | null = null;

async function fetchMcpPromptItems(): Promise<SlashCommandItem[]> {
  if (Date.now() - cachedAt < CACHE_TTL_MS && cachedAt > 0) return cachedItems;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const servers = await mcpServersApi.list();
      const promptServers = (Array.isArray(servers) ? servers : []).filter(
        (s) => s.enabled && s.health?.hasPrompts && (s.health.status === 'healthy' || s.health.status === 'degraded'),
      );
      if (!promptServers.length) {
        cachedItems = [];
        cachedAt = Date.now();
        return cachedItems;
      }
      const perServer = await Promise.all(
        promptServers.slice(0, 6).map(async (s) => {
          try {
            const res = await mcpServersApi.listPrompts(s.id);
            return (res.prompts ?? []).slice(0, 20).map((pr): SlashCommandItem => {
              const cmd = sanitizeCommandInput(`${s.slug}-${pr.name}`) || sanitizeCommandInput(pr.name) || 'mcp';
              const argPlaceholders = (pr.arguments ?? [])
                .map((a) => `${a.name}: {{${a.name}}}`)
                .join('\n');
              const fallbackBody = argPlaceholders
                ? `${pr.title || pr.name}\n${argPlaceholders}`
                : (pr.description || pr.title || pr.name);
              return {
                key: `mcp-${s.id}-${pr.name}`,
                command: cmd,
                name: pr.title || pr.name,
                body: fallbackBody,
                description: pr.description || `Prompt from ${s.name}`,
                source: 'mcp',
                mcpServerId: s.id,
                mcpServerName: s.name,
                mcpPromptName: pr.name,
              };
            });
          } catch {
            return [];
          }
        }),
      );
      cachedItems = perServer.flat();
      cachedAt = Date.now();
      return cachedItems;
    } catch {
      cachedItems = [];
      cachedAt = Date.now() - Math.floor(CACHE_TTL_MS * 0.75);
      return [];
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Resolve an MCP prompt's rendered text on pick; falls back cleanly to its placeholder body. */
export async function resolveMcpPromptBody(item: SlashCommandItem): Promise<string> {
  if (item.source !== 'mcp' || !item.mcpServerId || !item.mcpPromptName) return item.body;
  // If the prompt expects `{{placeholder}}` args, insert the placeholder template directly so the user fills them first.
  if (/\{\{[^}]+\}\}/.test(item.body)) return item.body;
  try {
    const res = await mcpServersApi.getPrompt(item.mcpServerId, item.mcpPromptName);
    const rendered = (res.messages ?? [])
      .map((m) => {
        const c = m.content as Record<string, unknown>;
        return typeof c?.text === 'string' ? c.text : '';
      })
      .filter(Boolean)
      .join('\n\n')
      .trim();
    return rendered || item.body;
  } catch {
    return item.body;
  }
}

export function useMcpSlashPrompts(enabled: boolean): SlashCommandItem[] {
  const [items, setItems] = useState<SlashCommandItem[]>(() => (Date.now() - cachedAt < CACHE_TTL_MS ? cachedItems : []));
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void fetchMcpPromptItems().then((next) => {
      if (!cancelled && next.length > 0) setItems(next);
    });
    return () => { cancelled = true; };
  }, [enabled]);
  return enabled ? items : [];
}

/** Tests only. */
export function __resetMcpSlashPromptsForTests(): void {
  cachedAt = 0;
  cachedItems = [];
  inflight = null;
}
