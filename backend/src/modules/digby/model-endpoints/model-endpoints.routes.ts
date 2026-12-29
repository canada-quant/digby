/**
 * Digby Edge (Phase 2) — custom model endpoint registry routes. All
 * ADMIN-only, authenticated by the app-level /api/digby guard in app.ts —
 * deliberately NO router.use(authenticate) here (see the ordering contract in
 * app.ts; fleet.routes.ts is the precedent for bare rejectChild).
 *
 *   GET    /admin/model-endpoints          — list (sanitized: hasApiKey, never the key)
 *   POST   /admin/model-endpoints          — create (instance-wide in v1)
 *   PATCH  /admin/model-endpoints/:id      — update (apiKey '' clears; omitted = unchanged)
 *   DELETE /admin/model-endpoints/:id
 *   POST   /admin/model-endpoints/:id/test — connectivity check (GET /models, then a 1-token POST /chat/completions auth probe when a key is set; ≤35 s shared budget incl. one typed-decision probe on decision routes, ticket 2df5ed65)
 *   POST   /admin/model-endpoints/:id/verify — per-model PARSE verification {modelId} (chat_stream full-SSE parse + utility + embeddings + rerank, sequential)
 *   POST   /admin/model-endpoints/:id/refresh — model-list SYNC against the endpoint's live /v1/models (ticket 780cd7a4): adds new ids, marks vanished ids unservable (retired), preserves every other flag, never deletes; MODEL_ENDPOINT_SYNC_DISABLED=1 refuses
 *   POST   /admin/model-endpoints/:id/detect — capability DETECTION for every model of the endpoint (2026-09-27): ≤4 models at once, 20 s per probe; sets the model flags with evidence (chat stream shape, tool calling, max tools, reasoning_effort, thinking-by-default, vision, embeddings dims, rerank, typed decisions, image generation, context window); ENDPOINT_CAPABILITY_DETECT_DISABLED=1 refuses
 *   POST   /admin/model-endpoints/:id/detect/:modelId — the same suite for ONE model
 *   POST   /admin/model-endpoints/probe    — model auto-discovery for a draft (same check; nothing persisted)
 *   GET    /admin/model-roles               — role seats (Digby/Double Checker/Triple Checker/…) + overrides
 *   PUT    /admin/model-roles               — partial override update ('' resets to the default)
 *   POST   /admin/model-roles/test          — live per-role connection test (real call shape)
 *   POST   /admin/model-roles/test/stream   — the SSE twin (61d33af9): same probe, keepalive comments every 15 s + ONE terminal result frame — the image seat's 180 s budget outlives the ALB's 60 s idle timeout
 *   GET    /admin/model-roles/auto-pools     — dynamic roster (2026-10-03): stored + effective per-lane pools + the model catalog
 *   PUT    /admin/model-roles/auto-pools     — { pools: { quick?, lead?, checker?, colleague? } } — [] / null = follow the seats
 *   GET    /admin/model-roles/reflection-council — F2 (2026-10-06): the frontier models the reflection council may seat + its default
 *   PUT    /admin/model-roles/reflection-council — { models: string[] | null } — 1–3 frontier models; [] / null = provider-diversity default
 */

import { Router } from 'express';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import controller from './model-endpoints.controller';
import {
  createModelEndpointSchema, updateModelEndpointSchema, probeModelEndpointSchema, registerFrontierProviderSchema,
  updateModelRolesSchema, testModelRoleSchema, verifyModelEndpointSchema,
  detectModelEndpointSchema, applySeatsSchema, updateAutoPoolsSchema, updateReflectionCouncilSchema, updateGhostEndpointSchema,
  updateServingPlansSchema, testServingPlanSchema, registerServingPlanSchema,
} from './model-endpoints.validation';
import servingPlansController from './serving-plans.controller';

const router = Router();

router.use(rejectChild);

router.get('/admin/model-endpoints', controller.list.bind(controller));
router.post('/admin/model-endpoints', validate(createModelEndpointSchema), controller.create.bind(controller));
router.get('/admin/model-endpoints/frontier-providers', controller.frontierProviders.bind(controller));
router.post('/admin/model-endpoints/frontier-providers/:provider/register', validate(registerFrontierProviderSchema), controller.registerFrontierProvider.bind(controller));
router.post('/admin/model-endpoints/probe', validate(probeModelEndpointSchema), controller.probe.bind(controller));
router.patch('/admin/model-endpoints/:id', validate(updateModelEndpointSchema), controller.update.bind(controller));
router.delete('/admin/model-endpoints/:id', controller.remove.bind(controller));
router.post('/admin/model-endpoints/:id/test', controller.test.bind(controller));
router.post('/admin/model-endpoints/:id/verify', validate(verifyModelEndpointSchema), controller.verify.bind(controller));
// Model-list SYNC (ticket 780cd7a4): re-pull the endpoint's live /v1/models and
// merge into the row — adds new ids, marks vanished ids unservable (retired),
// preserves every other flag, never deletes. Kill switch MODEL_ENDPOINT_SYNC_DISABLED=1.
router.post('/admin/model-endpoints/:id/refresh', controller.refresh.bind(controller));
// Capability detection (2026-09-27): a bounded probe suite per model (≤4 concurrent,
// 20 s each) that SETS the model flags with evidence — chat streaming shape, tool
// calling, max tools, reasoning_effort, thinking-by-default, vision, embeddings
// dims, rerank, typed decisions, image generation, context window.
// Kill switch ENDPOINT_CAPABILITY_DETECT_DISABLED=1.
router.post('/admin/model-endpoints/:id/detect', validate(detectModelEndpointSchema), controller.detect.bind(controller));
router.post('/admin/model-endpoints/:id/detect/:modelId', validate(detectModelEndpointSchema), controller.detect.bind(controller));

router.get('/admin/model-roles', controller.roles.bind(controller));
router.put('/admin/model-roles', validate(updateModelRolesSchema), controller.updateRoles.bind(controller));
router.post('/admin/model-roles/test', validate(testModelRoleSchema), controller.testRole.bind(controller));
// Ticket 61d33af9 (2026-10-10): the SSE delivery twin for probes that outlive
// the ALB's 60 s idle timeout (the image seat's 180 s budget) — same probe,
// same body, keepalive comments + ONE terminal result frame.
router.post('/admin/model-roles/test/stream', validate(testModelRoleSchema), controller.testRoleStream.bind(controller));
// Seats govern sessions (2026-09-28): "Apply seats to existing sessions" — { dryRun } previews.
router.post('/admin/model-roles/apply-seats', validate(applySeatsSchema), controller.applySeats.bind(controller));
// Dynamic roster phase 1 (2026-10-03): per-lane Auto pools + the model catalog (capability cards).
router.get('/admin/model-roles/auto-pools', controller.autoPools.bind(controller));
router.put('/admin/model-roles/auto-pools', validate(updateAutoPoolsSchema), controller.updateAutoPools.bind(controller));
// F2 (owner 2026-10-06 late): the reflection council — the frontier models it may seat + the harness auto-run default.
router.get('/admin/model-roles/reflection-council', controller.reflectionCouncil.bind(controller));
router.put('/admin/model-roles/reflection-council', validate(updateReflectionCouncilSchema), controller.updateReflectionCouncil.bind(controller));
// Ghost mode (owner 2026-10-22): the admin-designated '<label>:<modelId>' spec
// that powers every leg of a ghost session (GET view + PUT replace/clear).
router.get('/admin/model-roles/ghost-endpoint', controller.ghostEndpoint.bind(controller));
router.put('/admin/model-roles/ghost-endpoint', validate(updateGhostEndpointSchema), controller.updateGhostEndpoint.bind(controller));

// ── AI SERVING PLANS (ticket 255b8910): the per-provider plan→direct quota
//    ladder. Admin-gated like everything above; keys are WRITE-ONLY (views
//    carry presence + a masked preview, never a value). GET/PUT the config,
//    live-probe one leg, read the recent failover log.
router.get('/admin/serving-plans', servingPlansController.view.bind(servingPlansController));
router.get('/admin/serving-plans/catalog', servingPlansController.catalogs.bind(servingPlansController));
router.put('/admin/serving-plans', validate(updateServingPlansSchema), servingPlansController.update.bind(servingPlansController));
router.post('/admin/serving-plans/:envKey/test', validate(testServingPlanSchema), servingPlansController.test.bind(servingPlansController));
router.post('/admin/serving-plans/:envKey/register', validate(registerServingPlanSchema), servingPlansController.register.bind(servingPlansController));
router.post('/admin/serving-plans/:envKey/reset-leg', servingPlansController.resetLeg.bind(servingPlansController));

export default router;
