/**
 * Chat export / import — router (CHAT-5).
 *
 * AUTH IS APP-LEVEL: like crossmodel.routes.ts and chat-files.routes.ts this
 * router has NO internal `authenticate` — app.ts's single guard covers it.
 * Authorization is per-route in the service: export is OWNER-only; import only
 * ever creates new chats owned by the caller.
 *
 * Path note: mounted after crossmodel.routes, whose `GET /chats/:id` matches a
 * single segment only, so `/chats/:id/export` and `POST /chats/import` cannot
 * be captured by it (crossmodel.routes has no `POST /chats/:id`).
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { chatImportUpload, exportChat, importChats } from './chat-transfer.controller';

export const exportChatSchema = z.object({
  params: z.object({ id: uuidString('Invalid chat ID') }),
  query: z.object({ format: z.enum(['md', 'markdown', 'json']).default('md') }),
});

const router = Router();

// One chat as Markdown (default) or the versioned Digby JSON document.
router.get('/chats/:id/export', validate(exportChatSchema), exportChat);

// A Digby / ChatGPT / Claude export file → new chats for the caller. Child
// accounts are refused: imported text never passed through their safety layer.
router.post('/chats/import', rejectChild, chatImportUpload, importChats);

export default router;
