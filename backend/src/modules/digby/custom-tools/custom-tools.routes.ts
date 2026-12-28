/**
 * User-defined custom tools routes — mounted under `/api/digby/custom-tools`
 * by `digby.routes.ts` (behind the app-level auth guard; `rejectChild` on every route).
 */

import { Router } from 'express';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import controller from './custom-tools.controller';
import {
  createCustomToolSchema,
  updateCustomToolSchema,
  testDraftCustomToolSchema,
  testSavedCustomToolSchema,
  customToolIdSchema,
} from './custom-tools.validation';

const router = Router();

router.get('/', rejectChild, controller.list.bind(controller));
router.post('/', rejectChild, validate(createCustomToolSchema), controller.create.bind(controller));
router.post('/test', rejectChild, validate(testDraftCustomToolSchema), controller.testDraft.bind(controller));
router.patch('/:id', rejectChild, validate(updateCustomToolSchema), controller.update.bind(controller));
router.post('/:id/test', rejectChild, validate(testSavedCustomToolSchema), controller.test.bind(controller));
router.delete('/:id', rejectChild, validate(customToolIdSchema), controller.remove.bind(controller));

export default router;
