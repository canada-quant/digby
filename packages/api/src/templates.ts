/**
 * Chat templates ("Start from a template", F1) — mirrors frontend/lib/api/chat-capabilities.ts.
 */

import type { DigbyApiClient, ApiEnvelope } from './client';

export interface TemplateItem {
  id: string;
  kind: 'template' | 'team';
  name: string;
  emoji: string | null;
  description: string;
  starters: string[];
  ownerName: string;
  isOwner: boolean;
}

export interface TemplateLists {
  mine: TemplateItem[];
  shared: TemplateItem[];
  gallery: TemplateItem[];
  team: TemplateItem[];
  limit: number;
}

export interface StartedFromTemplate {
  chatId: string;
  kind: 'template' | 'team';
  template: { name: string; emoji: string | null; description: string; starters: string[] } | null;
}

export function fetchTemplates(client: DigbyApiClient) {
  return {
    async list(): Promise<TemplateLists> {
      const res = await client.request<ApiEnvelope<TemplateLists>>('/api/digby/templates');
      return res.data;
    },

    async startFromTemplate(templateId: string): Promise<StartedFromTemplate> {
      const res = await client.request<ApiEnvelope<StartedFromTemplate>>(
        `/api/digby/chats/from-template/${encodeURIComponent(templateId)}`,
        { method: 'POST', body: {} }
      );
      return res.data;
    },
  };
}
