/**
 * AGT-2 — per-user inbound channel settings (inbound_channel_settings) and the
 * iMessage contact allowlist.
 *
 * Defaults with no row: a paired Slack/Discord/WhatsApp/email identity is ON
 * (pairing is the opt-in); iMessage forwards NOBODY (an empty allowlist) and
 * never group chats.
 */

import prisma from '../../../config/database';
import type { InboundChannel } from './inbound.types';
import { parseAllowlist, type AllowlistEntry } from './handles';

export { IMESSAGE_ALLOWLIST_MAX, handlesMatch, normalizeHandle, parseAllowlist, type AllowlistEntry } from './handles';

export interface ChannelSettings {
  enabled: boolean;
  allowlist: AllowlistEntry[];
  allowGroups: boolean;
  lastInboundAt: Date | null;
}

export async function getChannelSettings(userId: string, channel: InboundChannel): Promise<ChannelSettings> {
  const row = await prisma.inboundChannelSetting.findUnique({
    where: { userId_channel: { userId, channel } },
    select: { enabled: true, allowlist: true, allowGroups: true, lastInboundAt: true },
  });
  return {
    enabled: row ? row.enabled : true,
    allowlist: parseAllowlist(row?.allowlist),
    allowGroups: row?.allowGroups === true,
    lastInboundAt: row?.lastInboundAt ?? null,
  };
}

export async function updateChannelSettings(
  userId: string,
  channel: InboundChannel,
  patch: { enabled?: boolean; allowlist?: AllowlistEntry[]; allowGroups?: boolean },
): Promise<ChannelSettings> {
  const data: Record<string, unknown> = {};
  if (typeof patch.enabled === 'boolean') data.enabled = patch.enabled;
  if (patch.allowlist) data.allowlist = parseAllowlist(patch.allowlist) as any;
  if (typeof patch.allowGroups === 'boolean') data.allowGroups = patch.allowGroups;
  await prisma.inboundChannelSetting.upsert({
    where: { userId_channel: { userId, channel } },
    create: { userId, channel, ...data },
    update: data,
  });
  return getChannelSettings(userId, channel);
}

/** Stamp the last inbound time (best-effort — telemetry for the card, never blocks delivery). */
export async function touchLastInbound(userId: string, channel: InboundChannel, at: Date): Promise<void> {
  await prisma.inboundChannelSetting.upsert({
    where: { userId_channel: { userId, channel } },
    create: { userId, channel, lastInboundAt: at },
    update: { lastInboundAt: at },
  }).catch(() => undefined);
}
