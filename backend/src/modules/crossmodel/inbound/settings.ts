/**
 * AGT-2 — per-user inbound channel settings (inbound_channel_settings) and the
 * iMessage contact allowlist.
 *
 * Defaults with no row: a paired Slack/Discord/WhatsApp/email identity is ON
 * (pairing is the opt-in); iMessage forwards NOBODY (an empty allowlist) and
 * never group chats.
 */

import prisma from '../../../config/database';
import { storeGet, storePut } from '../memory/context-store';
import type { InboundChannel } from './inbound.types';
import { parseAllowlist, type AllowlistEntry } from './handles';
import {
  defaultUserGroupPrivacySettings,
  GROUP_PRIVACY_CHANNELS,
  normalizeChannelGroupSettings,
  normalizeUserGroupPrivacySettings,
  type ChannelGroupSettings,
  type GroupPrivacyChannel,
  type UserGroupPrivacySettings,
} from './group-privacy';

export { IMESSAGE_ALLOWLIST_MAX, handlesMatch, normalizeHandle, parseAllowlist, type AllowlistEntry } from './handles';

const GROUP_PRIVACY_NAMESPACE_SUFFIX = 'inbound';
const GROUP_PRIVACY_STORE_KEY = 'groupPrivacySettings';

function hasContextStoreTable(): boolean {
  return typeof (prisma as any)?.contextStoreEntry?.findUnique === 'function';
}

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
  if (channel === 'imessage' && typeof patch.allowGroups === 'boolean' && hasContextStoreTable()) {
    const existing = await storeGet<Partial<UserGroupPrivacySettings>>([userId, GROUP_PRIVACY_NAMESPACE_SUFFIX], GROUP_PRIVACY_STORE_KEY).catch(() => null);
    const normalized = normalizeUserGroupPrivacySettings(existing);
    normalized.imessage = normalizeChannelGroupSettings({
      ...normalized.imessage,
      allowGroups: patch.allowGroups,
    });
    await storePut([userId, GROUP_PRIVACY_NAMESPACE_SUFFIX], GROUP_PRIVACY_STORE_KEY, normalized as unknown as Record<string, unknown>).catch(() => undefined);
  }
  return getChannelSettings(userId, channel);
}

/**
 * Load per-user Group Privacy Mode settings (iMessage, Slack, WhatsApp, Telegram).
 * Stored in context-store (`[userId, 'inbound'] / 'groupPrivacySettings'`) with
 * zero schema migrations. Defaults strictly OFF (`allowGroups: false`, `allowedGroups: []`,
 * `requireMention: true`).
 */
export async function getGroupPrivacySettings(userId: string): Promise<UserGroupPrivacySettings> {
  if (!userId) return defaultUserGroupPrivacySettings();
  const stored = hasContextStoreTable()
    ? await storeGet<Partial<UserGroupPrivacySettings>>([userId, GROUP_PRIVACY_NAMESPACE_SUFFIX], GROUP_PRIVACY_STORE_KEY).catch(() => null)
    : null;
  if (stored) {
    return normalizeUserGroupPrivacySettings(stored);
  }
  const base = defaultUserGroupPrivacySettings();
  // Mirror legacy iMessage allowGroups flag if no context-store row exists yet
  // (allowedGroups still defaults to [] so iMessage groups remain fail-closed until explicitly listed).
  if (typeof (prisma as any)?.inboundChannelSetting?.findUnique === 'function') {
    const imRow = await prisma.inboundChannelSetting
      .findUnique({
        where: { userId_channel: { userId, channel: 'imessage' } },
        select: { allowGroups: true },
      })
      .catch(() => null);
    if (imRow?.allowGroups === true) {
      base.imessage.allowGroups = true;
    }
  }
  return base;
}

/**
 * Update per-user Group Privacy Mode settings for one or more channels.
 * Enforces `requireMention: true` (mention-only lock) and keeps iMessage's
 * `inbound_channel_settings.allowGroups` column synchronized.
 */
export async function updateGroupPrivacySettings(
  userId: string,
  patch: Partial<Record<GroupPrivacyChannel, Partial<ChannelGroupSettings>>>,
): Promise<UserGroupPrivacySettings> {
  const current = await getGroupPrivacySettings(userId);
  const next: UserGroupPrivacySettings = { ...current };
  for (const ch of GROUP_PRIVACY_CHANNELS) {
    const p = patch[ch];
    if (!p) continue;
    next[ch] = normalizeChannelGroupSettings({
      allowGroups: typeof p.allowGroups === 'boolean' ? p.allowGroups : current[ch].allowGroups,
      allowedGroups: Array.isArray(p.allowedGroups) ? p.allowedGroups : current[ch].allowedGroups,
      requireMention: true,
    });
  }
  if (hasContextStoreTable()) {
    await storePut([userId, GROUP_PRIVACY_NAMESPACE_SUFFIX], GROUP_PRIVACY_STORE_KEY, next as unknown as Record<string, unknown>);
  }
  if (patch.imessage && typeof (prisma as any)?.inboundChannelSetting?.upsert === 'function') {
    await prisma.inboundChannelSetting
      .upsert({
        where: { userId_channel: { userId, channel: 'imessage' } },
        create: { userId, channel: 'imessage', allowGroups: next.imessage.allowGroups },
        update: { allowGroups: next.imessage.allowGroups },
      })
      .catch(() => undefined);
  }
  return next;
}

/** Stamp the last inbound time (best-effort — telemetry for the card, never blocks delivery). */
export async function touchLastInbound(userId: string, channel: InboundChannel, at: Date): Promise<void> {
  await prisma.inboundChannelSetting.upsert({
    where: { userId_channel: { userId, channel } },
    create: { userId, channel, lastInboundAt: at },
    update: { lastInboundAt: at },
  }).catch(() => undefined);
}
