/**
 * User-defined custom tools routes — mounted under `/api/digby/custom-tools`
 * by `digby.routes.ts` (behind the app-level auth guard; `rejectChild` on every route).
 *
 * Kill switch USER_CUSTOM_TOOLS_DISABLED=1 (or true) ⇒ every route answers 404.
 */

import { Router } from 'express';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import controller from './custom-tools.controller';
import { isUserCustomToolsDisabled, USER_CUSTOM_TOOLS_DISABLED_MESSAGE } from './custom-tool-names';
import {
  createCustomToolSchema,
  updateCustomToolSchema,
  testDraftCustomToolSchema,
  testSavedCustomToolSchema,
  customToolIdSchema,
} from './custom-tools.validation';

const router = Router();

router.use((_req, res, next) => {
  if (isUserCustomToolsDisabled()) {
    res.status(404).json({ error: USER_CUSTOM_TOOLS_DISABLED_MESSAGE });
    return;
  }
  next();
});

router.get('/', rejectChild, controller.list.bind(controller));
router.post('/', rejectChild, validate(createCustomToolSchema), controller.create.bind(controller));
router.post('/test', rejectChild, validate(testDraftCustomToolSchema), controller.testDraft.bind(controller));
router.patch('/:id', rejectChild, validate(updateCustomToolSchema), controller.update.bind(controller));
router.post('/:id/test', rejectChild, validate(testSavedCustomToolSchema), controller.test.bind(controller));
router.delete('/:id', rejectChild, validate(customToolIdSchema), controller.remove.bind(controller));

export default router;
