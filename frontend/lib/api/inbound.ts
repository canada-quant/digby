import apiClient from '../api-client';

/** Inbound channels (AGT-2 + self-host gateways) — backend inbound/inbound.routes.ts /inbound/*. */
export type InboundChannelId = 'slack' | 'discord' | 'whatsapp' | 'email' | 'imessage' | 'signal' | 'matrix' | 'homeassistant';

export interface InboundAllowlistEntry {
  handle: string;
  label?: string;
}

export interface InboundChannelStatus {
  channel: InboundChannelId;
  label: string;
  /** The instance has this channel's secrets set (off by default otherwise). */
  configured: boolean;
  /** Admins only: the env names still missing. */
  missing?: string[];
  /** Admins only: the URL to register in the provider's console. */
  webhookUrl?: string;
  enabled: boolean;
  linked: { displayName: string | null; linkedAt: string; lastInboundAt: string | null } | null;
  lastInboundAt: string | null;
  /** iMessage only. */
  agentPaired?: boolean;
  allowlist?: InboundAllowlistEntry[];
  allowGroups?: boolean;
}

export interface InboundPairingCode {
  code: string;
  expiresInSec: number;
  /** Exactly what to send on the channel. */
  send: string;
}

export const inboundApi = {
  list: async (): Promise<InboundChannelStatus[]> => {
    const response = await apiClient.get('/digby/inbound/channels');
    return response.data.data;
  },
  pairingCode: async (channel: InboundChannelId): Promise<InboundPairingCode> => {
    const response = await apiClient.post(`/digby/inbound/${channel}/pairing-code`);
    return response.data.data;
  },
  update: async (
    channel: InboundChannelId,
    patch: { enabled?: boolean; allowlist?: InboundAllowlistEntry[]; allowGroups?: boolean },
  ): Promise<{ channel: InboundChannelId; enabled: boolean; allowlist?: InboundAllowlistEntry[]; allowGroups?: boolean }> => {
    const response = await apiClient.patch(`/digby/inbound/${channel}`, patch);
    return response.data.data;
  },
  unlink: async (channel: InboundChannelId): Promise<void> => {
    await apiClient.delete(`/digby/inbound/${channel}/link`);
  },
};
