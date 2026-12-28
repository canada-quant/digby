/**
 * Projects / Folders API (/api/digby/projects) — mirrors frontend/lib/api/digby.ts projectsApi.
 */

import type { DigbyApiClient, ApiEnvelope } from './client';
import type { CrossModelChat } from './types';

export interface Project {
  id: string;
  name: string;
  description?: string | null;
  systemPrompt?: string | null;
  emoji?: string | null;
  color?: string | null;
  isPublic?: boolean;
  parentId?: string | null;
  depth?: number;
  path?: string | null;
  chatCount?: number;
  documentCount?: number;
  memberCount?: number;
  isUserSpace?: boolean;
  isFrameworkProject?: boolean;
  archivedAt?: string | null;
  isSharedFolder?: boolean;
  ownerName?: string;
  memberRole?: 'viewer' | 'editor' | 'admin';
  createdAt?: string;
  updatedAt?: string;
}

export interface SharedProject extends Project {
  ownerName: string;
  memberRole: 'viewer' | 'editor' | 'admin';
}

export interface ProjectListResponse {
  owned: Project[];
  shared: SharedProject[];
}

export interface ProjectDetail extends Project {
  chats?: CrossModelChat[];
  documents?: Array<{
    id: string;
    name: string;
    mimeType: string;
    status: string;
    createdAt: string;
  }>;
}

function unwrap<T>(raw: T | ApiEnvelope<T>): T {
  if (raw && typeof raw === 'object' && 'data' in raw && 'success' in raw) {
    return (raw as ApiEnvelope<T>).data;
  }
  return raw as T;
}

export function fetchProjects(client: DigbyApiClient) {
  return {
    async list(): Promise<ProjectListResponse> {
      const res = await client.request<ProjectListResponse | ApiEnvelope<ProjectListResponse>>(
        '/api/digby/projects'
      );
      const d = unwrap(res);
      return {
        owned: Array.isArray(d?.owned) ? d.owned : [],
        shared: Array.isArray(d?.shared) ? d.shared : [],
      };
    },

    async listArchived(): Promise<ProjectListResponse> {
      const res = await client.request<ProjectListResponse | ApiEnvelope<ProjectListResponse>>(
        '/api/digby/projects?archived=true'
      );
      const d = unwrap(res);
      return {
        owned: Array.isArray(d?.owned) ? d.owned : [],
        shared: Array.isArray(d?.shared) ? d.shared : [],
      };
    },

    async get(id: string): Promise<ProjectDetail> {
      const res = await client.request<ProjectDetail | ApiEnvelope<ProjectDetail>>(
        `/api/digby/projects/${encodeURIComponent(id)}`
      );
      return unwrap(res);
    },

    async create(data: {
      name: string;
      description?: string;
      systemPrompt?: string;
      emoji?: string;
      parentId?: string | null;
    }): Promise<Project> {
      const res = await client.request<Project | ApiEnvelope<Project>>('/api/digby/projects', {
        method: 'POST',
        body: data,
      });
      return unwrap(res);
    },

    async update(
      id: string,
      data: {
        name?: string;
        description?: string;
        systemPrompt?: string;
        emoji?: string;
      }
    ): Promise<Project> {
      const res = await client.request<Project | ApiEnvelope<Project>>(
        `/api/digby/projects/${encodeURIComponent(id)}`,
        { method: 'PUT', body: data }
      );
      return unwrap(res);
    },

    async archive(id: string): Promise<{ id: string; archived: boolean }> {
      const res = await client.request<ApiEnvelope<{ id: string; archived: boolean }>>(
        `/api/digby/projects/${encodeURIComponent(id)}/archive`,
        { method: 'POST' }
      );
      return unwrap(res);
    },

    async restore(id: string): Promise<{ id: string; archived: boolean }> {
      const res = await client.request<ApiEnvelope<{ id: string; archived: boolean }>>(
        `/api/digby/projects/${encodeURIComponent(id)}/restore`,
        { method: 'POST' }
      );
      return unwrap(res);
    },

    async remove(id: string): Promise<void> {
      await client.request<unknown>(`/api/digby/projects/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },

    async createChat(id: string, data: { title?: string; mode?: string } = {}): Promise<CrossModelChat> {
      const res = await client.request<CrossModelChat | ApiEnvelope<CrossModelChat>>(
        `/api/digby/projects/${encodeURIComponent(id)}/chats`,
        { method: 'POST', body: data }
      );
      return unwrap(res);
    },
  };
}
