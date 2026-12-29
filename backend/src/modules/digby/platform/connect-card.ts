import { chatReturnTo } from '../integrations/oauth-return';
import { registerPendingConfirmation } from './pending-confirmations';

/**
 * In-chat Connect card (ticket 7d5c9365).
 *
 * `present_connect_card` stages a durable card in the CURRENT chat that links
 * to the provider's hosted consent screen and returns the user to this chat
 * once connected. It mints NO token: the browser still runs the provider's
 * OAuth start route (via a single-use handoff — the session token is never
 * put in the link; the stored card never carries one), consent happens on the
 * provider's page, and the callback's existing encrypted-token write is the
 * only thing that grants access.
 */

export type ConnectProvider = 'google' | 'microsoft' | 'slack' | 'asana' | 'x' | 'xero';

/** What each consent screen will ask for, in plain words. */
export const CONNECT_PROVIDERS: Record<ConnectProvider, { label: string; unlocks: string; access: string[] }> = {
  google: {
    label: 'Google',
    unlocks: 'Gmail, Calendar, Drive, Docs, Sheets and Slides on this Google account',
    // Mirrors google-scopes.ts GOOGLE_ALL_SCOPES: read mail/calendar/Drive, send
    // mail, manage drafts/labels, delete mail, change filters, vacation and
    // sharing settings; create/edit events, Docs, Sheets, Slides and files.
    access: [
      'Read your Gmail, Calendar and Drive',
      'Send email as you and manage drafts, labels and filters',
      'Delete emails, change your vacation reply and Gmail sharing settings',
      'Create and edit calendar events, Docs, Sheets, Slides and files when you ask',
    ],
  },
  microsoft: {
    label: 'Microsoft 365',
    unlocks: 'Outlook mail, Calendar, Teams and files on this Microsoft account',
    // Mirrors MICROSOFT_FEATURE_SCOPES: the default consent requests every
    // admin-enabled feature group, whose scopes are ReadWrite (Mail.ReadWrite,
    // Mail.Send, Calendars.ReadWrite, Chat.ReadWrite, ChannelMessage.Send,
    // Files.ReadWrite.All). Never word these as read-only.
    access: [
      'Read, send, move and delete Outlook mail',
      'Create, edit and delete calendar events',
      'Read and post in Teams chats and channels',
      'Create, edit and delete OneDrive and SharePoint files',
    ],
  },
  slack: {
    label: 'Slack',
    unlocks: 'the Slack workspace you pick',
    access: ['Read channels and messages', 'Post messages as you', 'Look up users'],
  },
  asana: {
    label: 'Asana',
    unlocks: 'your Asana workspaces',
    access: ['Read and update your Asana tasks and projects'],
  },
  x: {
    label: 'X (Twitter)',
    unlocks: 'your X account',
    // Mirrors SCOPES in x-oauth.controller.ts: tweet.read/write, users.read,
    // like.read/write, follows.read/write, offline.access.
    access: ['Read your posts and timeline', 'Post on X as you', 'Like and unlike posts', 'Follow and unfollow accounts'],
  },
  xero: {
    label: 'Xero',
    unlocks: 'your Xero organisation',
    access: ['Read your Xero organisation, contacts and invoices'],
  },
};

export const CONNECT_CARD_TOOL = 'present_connect_card';
export const CONNECT_CARD_ROW_TOOL = 'connect_integration';

export const CONNECT_CARD_TOOL_SCHEMA = [{
  type: 'function' as const,
  function: {
    name: CONNECT_CARD_TOOL,
    description:
      'Show an in-chat "Connect" card for an integration (google, microsoft, slack, asana, x, xero) when the user agrees to connect it. ' +
      'The card lists in plain words what the connection gives access to and has one button that opens the provider\'s own sign-in / consent page and returns the user to this chat. ' +
      'It does NOT connect anything by itself and never handles passwords or tokens — the user must finish the provider\'s consent screen. ' +
      'Use it instead of sending the user a link to Account → Integrations. After calling it, say in one sentence that the card is ready and what the button will do.',
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: Object.keys(CONNECT_PROVIDERS), description: 'Which integration to connect.' },
        reason: { type: 'string', description: 'Optional one sentence: what the user asked to do that needs this connection. Shown on the card.' },
      },
      required: ['provider'],
    },
  },
}];

export function isConnectCardTool(name: string): boolean {
  return name === CONNECT_CARD_TOOL;
}

type Ctx = { sessionId: string; userId: string; anonymous?: boolean };

export async function executeConnectCardTool(ctx: Ctx, args: any): Promise<string> {
  const out = (o: Record<string, unknown>) => JSON.stringify(o, null, 1);
  if (ctx.anonymous || !ctx.userId || String(ctx.userId).startsWith('anon') || !ctx.sessionId) {
    return out({ ok: false, reason: 'anonymous', message: 'A Connect card needs a signed-in user with a chat — this session has none.' });
  }
  const provider = String(args?.provider ?? '') as ConnectProvider;
  const meta = CONNECT_PROVIDERS[provider];
  if (!meta) {
    return out({ ok: false, reason: 'unknown_provider', message: `Unknown provider "${provider}". Supported: ${Object.keys(CONNECT_PROVIDERS).join(', ')}.` });
  }
  const reason = typeof args?.reason === 'string' ? args.reason.trim().slice(0, 280) : '';
  const staged = await registerPendingConfirmation({
    sessionId: ctx.sessionId,
    userId: ctx.userId,
    tool: CONNECT_CARD_ROW_TOOL,
    args: { provider, href: '', reason: typeof reason === 'string' ? reason.slice(0, 280) : '', access: meta.access },
    summary: `Connect ${meta.label}`,
  });
  // The card's own id rides inside the (validated, same-origin) return
  // target so a SUCCESSFUL connect retires this card on the way back.
  const href = `/${provider}/auth?returnTo=${encodeURIComponent(`${chatReturnTo(ctx.sessionId)}&cardId=${staged.confirmationId}`)}`;  // Lazy import: keeps the registry light (same reason as oauth-return).
  const { default: prisma } = await import('../../../config/database');
  await prisma.pendingConfirmation.update({ where: { id: staged.confirmationId }, data: { args: { provider, href, reason: typeof reason === 'string' ? reason.slice(0, 280) : '', access: meta.access } } });
  return out({
    ok: true,
    cardStaged: true,
    provider,
    href,
    access: meta.access,
    message: `Connect card shown in this chat for ${meta.label}. Its button opens ${meta.label}'s own consent page (asking: ${meta.access.join('; ').toLowerCase()}) and returns the user to this chat when done. Nothing is connected until they finish that page.`,
  });
}
