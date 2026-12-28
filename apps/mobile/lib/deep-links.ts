/**
 * Deep links (SUP-8) — pure, unit-tested (deep-links.test.ts).
 *
 * Every notification type, widget and shortcut opens one of these digby://
 * URLs (the backend builds the same shapes in push/mobile-push.ts
 * mobilePushUrl):
 *
 *   digby://agent/<id>[?tab=activity|findings]   an agent's detail
 *   digby://agents                               the Agents tab
 *   digby://inbox[?chat=<chatId>]                the Inbox (scrolled to a chat's cards)
 *   digby://chat/<id>                            a chat
 *   digby://chats                                the Chats tab
 *   digby://new-chat                             a new chat
 *   digby://share[?url=&text=&title=&handoff=]   share sheet / Side Chat intake
 *   digby://intent/<id>                          finish a Shortcuts action (iOS App Intents)
 *   digby://settings[/notifications|/server]     Settings
 *
 * hrefFromUrl turns one into an expo-router path, refusing anything else
 * (another scheme, an id with path characters) — a link never navigates
 * somewhere unexpected, and NO link performs an action by itself: approving
 * always takes a tap in the app behind device authentication.
 */

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const SCHEME = 'digby:';

export type AgentTab = 'activity' | 'findings';

function parse(url: string): { path: string[]; query: Record<string, string> } | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  let rest: string;
  if (trimmed.toLowerCase().startsWith(`${SCHEME}//`)) rest = trimmed.slice(SCHEME.length + 2);
  else if (trimmed.startsWith('/')) rest = trimmed.slice(1);
  else return null;
  const [pathPart, queryPart = ''] = rest.split('?', 2);
  const path = pathPart.split('#')[0].split('/').filter(Boolean);
  const query: Record<string, string> = {};
  for (const pair of queryPart.split('#')[0].split('&')) {
    if (!pair) continue;
    const [k, v = ''] = pair.split('=', 2);
    try {
      query[decodeURIComponent(k)] = decodeURIComponent(v);
    } catch {
      return null;
    }
  }
  return { path, query };
}

/** The expo-router path for a digby:// URL (or an app path), or null when it is not one of ours. */
export function hrefFromUrl(url: string): string | null {
  const p = parse(url);
  if (!p) return null;
  const [head, id, extra] = p.path;
  switch (head) {
    case 'agent': {
      if (!id || !ID.test(id) || extra) return null;
      const tab = p.query.tab === 'findings' || p.query.tab === 'activity' ? p.query.tab : null;
      return tab ? `/agent/${id}?tab=${tab}` : `/agent/${id}`;
    }
    case 'agents':
      return id ? null : '/agents';
    case 'inbox': {
      if (id) return null;
      const chat = p.query.chat;
      return chat && ID.test(chat) ? `/inbox?chat=${chat}` : '/inbox';
    }
    case 'chat':
      return id && ID.test(id) && !extra ? `/chat/${id}` : null;
    case 'finding':
      return id && ID.test(id) && !extra ? `/finding/${id}` : null;
    case 'chats':
      return id ? null : '/chats';
    case 'new-chat':
      return id ? null : '/new-chat';
    case 'share': {
      if (id || extra) return null;
      const allowedKeys = ['url', 'text', 'title', 'handoff', 'fileUri', 'mimeType', 'fileName', 'fileSize'] as const;
      const qs: string[] = [];
      for (const k of allowedKeys) {
        const val = p.query[k];
        if (val) qs.push(`${k}=${encodeURIComponent(val)}`);
      }
      return qs.length ? `/share?${qs.join('&')}` : '/share';
    }
    case 'intent':
      return id && ID.test(id) && !extra ? `/intent/${id}` : null;
    case 'settings':
      if (!id) return '/settings';
      if (extra) return null;
      return id === 'notifications' ? '/notification-settings' : id === 'server' ? '/server' : null;
    default:
      return null;
  }
}

/**
 * The path a tapped notification opens. Newer pushes carry `url`; the M1
 * run-finished push carries only `chatId`. Unknown → the Inbox (the safe
 * landing: everything waiting is there).
 */
export function hrefFromNotificationData(data: unknown): string {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  if (typeof d.url === 'string') {
    const href = hrefFromUrl(d.url);
    if (href) return href;
  }
  if (typeof d.findingId === 'string' && ID.test(d.findingId)) return `/finding/${d.findingId}`;
  if (typeof d.chatId === 'string' && ID.test(d.chatId)) return `/chat/${d.chatId}`;
  if (typeof d.agentId === 'string' && ID.test(d.agentId)) return `/agent/${d.agentId}`;
  return '/inbox';
}

/** The URL a widget / shortcut opens for an agent. */
export function agentUrl(agentId: string, tab?: AgentTab): string {
  return tab ? `digby://agent/${agentId}?tab=${tab}` : `digby://agent/${agentId}`;
}
