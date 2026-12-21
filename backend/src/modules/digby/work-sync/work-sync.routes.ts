/**
 * AGT-8 work sync — router (docs/WORK_SYNC.md).
 *
 * AUTH IS APP-LEVEL (the CHAT-15 / SUP-2 routers' posture): no internal
 * `authenticate`; app.ts's single guard covers it and it is mounted at the
 * bare API prefix. CHILD ACCOUNTS (Digby Kids) are refused on EVERY route
 * (rejectChild, per route): integrations are adult-only. Personal routes act
 * on the caller's own sources; /work-sync/admin/* requires the instance admin
 * (checked in the handler — a non-admin gets 403 ADMIN_ONLY). In air-gap mode
 * (DIGBY_AIRGAP=1) the status answers `available: false` and every route that
 * would start a sync answers 409 AIRGAP.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { ENTERPRISE_TOKEN_PROVIDERS, PERMISSION_MODES, WORK_SYNC_LIMITS, WORK_SYNC_PROVIDERS } from './work-sync-config';
import {
  adminCreate, adminList, adminRecrawl, adminRemove, adminTargets, adminUpdate,
  deleteEnterpriseCred, enable, remove, resync, saveEnterpriseCred, status, testEnterpriseCred, update,
} from './work-sync.controller';

const idParams = z.object({ id: uuidString('Invalid source ID') });
const provider = z.enum(WORK_SYNC_PROVIDERS);
const enterpriseProvider = z.enum(ENTERPRISE_TOKEN_PROVIDERS);
const label = z.string().trim().min(1).max(60);
const rule = z.string().max(WORK_SYNC_LIMITS.pathRuleMax);
const rules = z.array(rule).max(WORK_SYNC_LIMITS.pathRulesMax);
const providerId = z.string().trim().min(1).max(300).regex(/^[A-Za-z0-9!,._:-]+$/, 'Invalid id');
const enterpriseTarget = z.object({
  baseUrl: z.string().url().max(500).optional(),
  projectKey: z.string().trim().min(1).max(32).regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/, 'Invalid projectKey').optional(),
  spaceKey: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9~_.-]{1,128}$/, 'Invalid spaceKey').optional(),
  spaceId: providerId.optional(),
  workspaceId: providerId.optional(),
  workspaceName: z.string().trim().min(1).max(120).optional(),
  orgId: providerId.optional(),
  orgKey: z.string().trim().min(1).max(120).optional(),
}).strict();

export const enableSchema = z.object({
  body: z.object({
    provider,
    label: label.optional().nullable(),
    target: enterpriseTarget.optional(),
  }).strict(),
});
export const updatePersonalSchema = z.object({ params: idParams, body: z.object({ paused: z.boolean() }).strict() });
export const idSchema = z.object({ params: idParams });

export const enterpriseCredSaveSchema = z.object({
  body: z.object({
    provider: enterpriseProvider,
    token: z.string().trim().min(1).max(4096),
    baseUrl: z.string().url().max(500).optional().nullable(),
  }).strict(),
});

export const enterpriseCredTestSchema = z.object({
  body: z.object({
    provider: enterpriseProvider,
    token: z.string().trim().min(1).max(4096).optional(),
    baseUrl: z.string().url().max(500).optional().nullable(),
  }).strict(),
});

export const enterpriseProviderParamSchema = z.object({
  params: z.object({ provider: enterpriseProvider }),
});

export const targetsSchema = z.object({
  query: z.object({ provider, q: z.string().trim().max(100).optional(), siteId: providerId.optional(), label: label.optional() }),
});

export const createOrgSchema = z.object({
  body: z.object({
    provider,
    name: z.string().trim().max(120).optional(),
    target: z.object({
      driveId: providerId.optional(),
      siteId: providerId.optional(),
      sharedDriveId: providerId.optional(),
      webUrl: z.string().url().max(500).optional(),
      baseUrl: z.string().url().max(500).optional(),
      projectKey: z.string().trim().min(1).max(32).regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/, 'Invalid projectKey').optional(),
      spaceKey: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9~_.-]{1,128}$/, 'Invalid spaceKey').optional(),
      spaceId: providerId.optional(),
      workspaceId: providerId.optional(),
      workspaceName: z.string().trim().min(1).max(120).optional(),
      orgId: providerId.optional(),
      orgKey: z.string().trim().min(1).max(120).optional(),
    }).strict(),
    googleLabel: label.optional().nullable(),
    organizationId: uuidString('Invalid organization ID').optional().nullable(),
    includePaths: rules.optional(),
    excludePaths: rules.optional(),
    permissionMode: z.enum(PERMISSION_MODES).optional(),
    maxFileBytes: z.number().int().min(1024).max(WORK_SYNC_LIMITS.maxFileBytesMax).optional(),
    maxItems: z.number().int().min(1).max(WORK_SYNC_LIMITS.maxItemsMax).optional(),
  }).strict(),
});

export const updateOrgSchema = z.object({
  params: idParams,
  body: z.object({
    name: z.string().trim().min(1).max(120).optional(),
    includePaths: rules.optional(),
    excludePaths: rules.optional(),
    permissionMode: z.enum(PERMISSION_MODES).optional(),
    maxFileBytes: z.number().int().min(1024).max(WORK_SYNC_LIMITS.maxFileBytesMax).optional(),
    maxItems: z.number().int().min(1).max(WORK_SYNC_LIMITS.maxItemsMax).optional(),
    paused: z.boolean().optional(),
    organizationId: uuidString('Invalid organization ID').optional().nullable(),
  }).strict().refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update'),
});

const router = Router();

// GET /work-sync/status — My "Sync my files" state per provider: the source (status, last sync, counts, error code), the scopes it needs and why, air-gap
router.get('/work-sync/status', rejectChild, status);

// POST /work-sync/personal — Turn "Sync my files" on for Microsoft 365 or a Google account ({ provider, label? }); answers needsConsent + the missing scopes when the connection lacks one
router.post('/work-sync/personal', rejectChild, validate(enableSchema), enable);

// PATCH /work-sync/personal/:id — Pause or resume my sync ({ paused })
router.patch('/work-sync/personal/:id', rejectChild, validate(updatePersonalSchema), update);

// POST /work-sync/personal/:id/resync — Re-crawl my synced files from scratch (unchanged files are not downloaded again)
router.post('/work-sync/personal/:id/resync', rejectChild, validate(idSchema), resync);

// DELETE /work-sync/personal/:id — Turn sync off and delete everything Digby synced from that source
router.delete('/work-sync/personal/:id', rejectChild, validate(idSchema), remove);

// POST /work-sync/enterprise/credentials — Save & verify an encrypted Jira / Confluence / Notion / Linear API token for work-sync & ACL identity
router.post('/work-sync/enterprise/credentials', rejectChild, validate(enterpriseCredSaveSchema), saveEnterpriseCred);

// POST /work-sync/enterprise/test — Verify a draft or saved Jira / Confluence / Notion / Linear API token against the provider
router.post('/work-sync/enterprise/test', rejectChild, validate(enterpriseCredTestSchema), testEnterpriseCred);

// DELETE /work-sync/enterprise/credentials/:provider — Remove saved enterprise API token and purge dependent personal sources
router.delete('/work-sync/enterprise/credentials/:provider', rejectChild, validate(enterpriseProviderParamSchema), deleteEnterpriseCred);

// GET /work-sync/admin/sources — Admin: the org work sources with their sync health, the admin's connections and the scopes org sync needs
router.get('/work-sync/admin/sources', rejectChild, adminList);

// GET /work-sync/admin/targets — Admin: SharePoint sites (?q=) and a site's libraries (?siteId=), or Google shared drives, to connect
router.get('/work-sync/admin/targets', rejectChild, validate(targetsSchema), adminTargets);

// POST /work-sync/admin/sources — Admin: connect an org source (a SharePoint library or a Google shared drive) with include / exclude rules and the permission-check mode
router.post('/work-sync/admin/sources', rejectChild, validate(createOrgSchema), adminCreate);

// PATCH /work-sync/admin/sources/:id — Admin: change an org source's rules, permission-check mode, caps or audience, or pause / resume it
router.patch('/work-sync/admin/sources/:id', rejectChild, validate(updateOrgSchema), adminUpdate);

// POST /work-sync/admin/sources/:id/recrawl — Admin: full re-crawl of an org source (every file re-listed, every permission re-read)
router.post('/work-sync/admin/sources/:id/recrawl', rejectChild, validate(idSchema), adminRecrawl);

// DELETE /work-sync/admin/sources/:id — Admin: disconnect an org source and delete everything synced from it
router.delete('/work-sync/admin/sources/:id', rejectChild, validate(idSchema), adminRemove);

export default router;
