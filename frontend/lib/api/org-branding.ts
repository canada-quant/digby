/**
 * Per-organization WHITE-LABEL client (Phase 3 Enterprise, todo 9a19e00a).
 *
 * Mirrors `backend/src/modules/crossmodel/org/org-branding.routes.ts`:
 *
 *   GET    /crossmodel/orgs/:orgId/branding                          list + active id
 *   GET    /crossmodel/orgs/:orgId/branding/active                   active only
 *   POST   /crossmodel/orgs/:orgId/branding                          create draft (multipart)
 *   PATCH  /crossmodel/orgs/:orgId/branding/:revisionId              replace draft assets (multipart)
 *   GET    /crossmodel/orgs/:orgId/branding/:revisionId/preview       preview metadata (NO write)
 *   GET    /crossmodel/orgs/:orgId/branding/:revisionId/asset/:slot   preview bytes
 *   POST   /crossmodel/orgs/:orgId/branding/:revisionId/activate      go live
 *   POST   /crossmodel/orgs/:orgId/branding/rollback                  back to shipped Digby
 *   POST   /crossmodel/orgs/:orgId/branding/:revisionId/rollback      restore a previous revision
 *   DELETE /crossmodel/orgs/:orgId/branding/:revisionId               delete draft/archived
 *
 *   GET    /crossmodel/branding/me                                    runtime overlay (org from caller)
 *   GET    /crossmodel/branding/me/asset/:slot                        runtime overlay bytes
 *
 * Same transport rule as `branding-packs.ts`: CREATE/PATCH are raw `fetch` +
 * `FormData` because `apiClient` is an axios instance with a JSON default
 * Content-Type, and a multipart body needs the browser to set the boundary
 * itself. Everything else uses `apiClient` so it inherits the 401 → refresh →
 * retry interceptor.
 */

import apiClient from '@/lib/api-client';
import { SLOT_LABELS, type BrandingPackManifest } from '@/lib/api/branding-packs';

export type OrgBrandingStatus = 'draft' | 'active' | 'archived';

export interface OrgBrandingAsset {
  slot: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  sha256: string;
  sizeBytes: number;
}

export interface OrgBrandingRevision {
  id: string;
  status: OrgBrandingStatus | string;
  manifest: BrandingPackManifest;
  note: string | null;
  assets: OrgBrandingAsset[];
  createdAt: string;
  updatedAt: string;
  activatedAt: string | null;
  archivedAt: string | null;
}

export interface OrgBrandingActive {
  revisionId: string;
  manifest: BrandingPackManifest;
  assets: OrgBrandingAsset[];
  activatedAt: string | null;
}

export interface OrgBrandingList {
  revisions: OrgBrandingRevision[];
  activeRevisionId: string | null;
  slots: string[];
  maxAssetBytes: number;
}

export interface OrgBrandingRejection {
  slot: string;
  reason: string;
}

/** Slots offered in the upload grid, in the order they appear. Matches the
 *  backend's PACK_ASSET_SLOTS exactly (the vocabulary is shared with the instance
 *  pack layer on purpose, so there is one naming scheme and one merge path). */
export const ORG_UPLOAD_SLOTS = [
  'logo',
  'logoLight',
  'logoDark',
  'logoCompact',
  'spinner',
  'spinnerStatic',
  'favicon16',
  'favicon32',
  'icon192',
  'icon512',
  'appleTouchIcon',
] as const;

/** Re-exported so the panel has one import and the labels cannot drift from the
 *  instance-pack section's. */
export { SLOT_LABELS };

/** The text half of a branding revision — what the admin types. */
export interface OrgBrandingText {
  name: string;
  shortName: string;
  tagline: string;
  description: string;
  logoAlt: string;
  titleSuffix: string;
  light: string;
  dark: string;
  backgroundLight: string;
  backgroundDark: string;
}

export const EMPTY_ORG_TEXT: OrgBrandingText = {
  name: '',
  shortName: '',
  tagline: '',
  description: '',
  logoAlt: '',
  titleSuffix: '',
  light: '#ffffff',
  dark: '#171717',
  backgroundLight: '#ffffff',
  backgroundDark: '#171717',
};

/** Flatten the panel's fields into the manifest shape the backend normalises. */
export function toManifest(text: OrgBrandingText): Record<string, unknown> {
  return {
    name: text.name,
    shortName: text.shortName || undefined,
    tagline: text.tagline || undefined,
    description: text.description || undefined,
    logoAlt: text.logoAlt || undefined,
    titleSuffix: text.titleSuffix || undefined,
    theme: {
      light: text.light,
      dark: text.dark,
      backgroundLight: text.backgroundLight,
      backgroundDark: text.backgroundDark,
    },
  };
}

/** Hydrate the panel's fields from a stored manifest (open an existing revision). */
export function fromManifest(m: Partial<BrandingPackManifest> | null | undefined): OrgBrandingText {
  const theme = (m?.theme ?? {}) as Record<string, string | undefined>;
  return {
    name: m?.name ?? '',
    shortName: m?.shortName ?? '',
    tagline: m?.tagline ?? '',
    description: m?.description ?? '',
    logoAlt: m?.logoAlt ?? '',
    titleSuffix: m?.titleSuffix ?? '',
    light: theme.light ?? '#ffffff',
    dark: theme.dark ?? '#171717',
    backgroundLight: theme.backgroundLight ?? '#ffffff',
    backgroundDark: theme.backgroundDark ?? '#171717',
  };
}

/** Preview bytes URL — the same bytes the admin's browser needs to render a
 *  candidate before it is live. Authenticated: a draft is never anonymous. */
export function previewAssetUrl(orgId: string, revisionId: string, slot: string): string {
  return `/api/crossmodel/orgs/${encodeURIComponent(orgId)}/branding/${encodeURIComponent(revisionId)}/asset/${encodeURIComponent(slot)}`;
}

/** Runtime overlay bytes URL for the caller's OWN org (no org id in the path). */
export function overlayAssetUrl(slot: string): string {
  return `/api/crossmodel/branding/me/asset/${encodeURIComponent(slot)}`;
}

/** A typed failure carrying the per-slot rejections, so the panel can render one
 *  message per bad file instead of a single opaque string. */
export class OrgBrandingRequestError extends Error {
  readonly rejections: OrgBrandingRejection[];
  readonly status: number;
  constructor(message: string, status: number, rejections: OrgBrandingRejection[] = []) {
    super(message);
    this.name = 'OrgBrandingRequestError';
    this.status = status;
    this.rejections = rejections;
  }
}

/** One multipart send for both create and replace: `files` is keyed BY SLOT, which
 *  is exactly the field name multer reads (`.any()` + `fieldname`). */
async function sendMultipart(
  url: string,
  method: 'POST' | 'PATCH',
  files: Record<string, File>,
  text: OrgBrandingText,
  note?: string,
): Promise<{ revision: OrgBrandingRevision }> {
  const form = new FormData();
  form.append('manifest', JSON.stringify(toManifest(text)));
  if (note) form.append('note', note);
  for (const [slot, file] of Object.entries(files)) {
    if (file) form.append(slot, file, file.name);
  }

  const res = await fetch(url, {
    method,
    body: form,
    credentials: 'same-origin',
    // NO Content-Type here on purpose: the browser must set
    // `multipart/form-data; boundary=…` itself, and setting it by hand breaks
    // multer's parse.
  });

  let json: any = null;
  try {
    json = await res.json();
  } catch {
    // A non-JSON body (an HTML error page from a proxy) falls through to the
    // status-based message below rather than throwing a parse error.
  }

  if (!res.ok) {
    throw new OrgBrandingRequestError(
      typeof json?.error === 'string' ? json.error : `Request failed (${res.status})`,
      res.status,
      Array.isArray(json?.rejections) ? json.rejections : [],
    );
  }
  return json?.data ?? {};
}

export const orgBrandingApi = {
  async list(orgId: string): Promise<OrgBrandingList> {
    const { data } = await apiClient.get(`/crossmodel/orgs/${orgId}/branding`);
    return data.data;
  },

  async active(orgId: string): Promise<OrgBrandingActive | null> {
    const { data } = await apiClient.get(`/crossmodel/orgs/${orgId}/branding/active`);
    return data.data.branding;
  },

  async createDraft(orgId: string, files: Record<string, File>, text: OrgBrandingText, note?: string) {
    return sendMultipart(`/api/crossmodel/orgs/${orgId}/branding`, 'POST', files, text, note);
  },

  async updateDraft(orgId: string, revisionId: string, files: Record<string, File>, text: OrgBrandingText, note?: string) {
    return sendMultipart(
      `/api/crossmodel/orgs/${orgId}/branding/${revisionId}`,
      'PATCH',
      files,
      text,
      note,
    );
  },

  async preview(orgId: string, revisionId: string): Promise<{ revision: OrgBrandingRevision; isActive: boolean }> {
    const { data } = await apiClient.get(`/crossmodel/orgs/${orgId}/branding/${revisionId}/preview`);
    return data.data;
  },

  async activate(orgId: string, revisionId: string): Promise<OrgBrandingRevision> {
    const { data } = await apiClient.post(`/crossmodel/orgs/${orgId}/branding/${revisionId}/activate`);
    return data.data.revision;
  },

  /** Back to shipped Digby branding for this tenant only. */
  async rollbackToDefault(orgId: string): Promise<{ rolledBack: number }> {
    const { data } = await apiClient.post(`/crossmodel/orgs/${orgId}/branding/rollback`);
    return data.data;
  },

  /** Restore a PREVIOUS revision. Byte-identical: the archived revision's asset
   *  bytes were never rewritten, so the restored sha256 values are the same ones
   *  it had when it was last live. */
  async rollbackToRevision(orgId: string, revisionId: string): Promise<OrgBrandingRevision> {
    const { data } = await apiClient.post(`/crossmodel/orgs/${orgId}/branding/${revisionId}/rollback`);
    return data.data.revision;
  },

  async remove(orgId: string, revisionId: string): Promise<{ deleted: true }> {
    const { data } = await apiClient.delete(`/crossmodel/orgs/${orgId}/branding/${revisionId}`);
    return data.data;
  },

  /** The runtime overlay: the caller's OWN org's active branding. Returns null
   *  when their org has none — the normal state. */
  async me(): Promise<OrgBrandingActive | null> {
    const { data } = await apiClient.get('/crossmodel/branding/me');
    return data.data.branding;
  },
};