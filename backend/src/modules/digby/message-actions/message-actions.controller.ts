/**
 * CHAT-2 message actions — HTTP handlers.
 *
 *   POST /api/digby/chats/:id/messages/:messageId/regenerate  { mode?, modeSource? }
 *   POST /api/digby/chats/:id/messages/:messageId/edit        { content, mode?, modeSource? }
 *     → 200 { success, data: { streamToken, userMessageId, kind } }
 *     The client opens GET /api/digby/stream?streamToken=<token> — the
 *     composer's own stream — which runs the turn through every send policy.
 *     Nothing in the transcript changes until that run has claimed the chat.
 *   POST /api/digby/chats/:id/messages/:messageId/branch
 *     → 201 { success, data: { id, title, messageCount, sourceChatId, branchedFromMessageId } }
 *
 * Errors ride next(error) (the global errorHandler maps AppError / ZodError).
 */

import { randomUUID } from 'crypto';
import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import { normalizePatienceMode, AUTO_MODE } from '../types';
import { normalizeModeSource } from '../platform/auto-router-gate';
import {
  registrationIdentity,
  reserveRegistrationSlot,
  releaseRegistrationSlot,
  storeRegistration,
  type StreamQueryRegistration,
} from '../stream-registration';
import { prepareChatRerun, branchChatFromMessage } from './message-actions.service';
import { listChatBranches, switchChatBranch } from './chat-branches.service';
import type { ChatRerunKind } from '../chat-agent/chat-rerun';

async function mintRerunToken(req: AuthRequest, res: Response, next: NextFunction, kind: ChatRerunKind) {
  try {
    const userId = req.user!.id;
    const chatId = String(req.params.id);
    const messageId = String(req.params.messageId);
    const body = (req.body || {}) as { content?: string; mode?: string; modeSource?: string };
    const prepared = await prepareChatRerun({ userId, chatId, messageId, kind, content: body.content });

    // The SAME registration the composer's long-message path uses
    // (POST /stream/register): per-identity pending cap, 3-min single-use token.
    const identity = registrationIdentity(userId, '');
    if (!(await reserveRegistrationSlot(identity))) {
      res.status(429).json({ error: 'Too many pending requests. Please wait before sending more.' });
      return;
    }
    const streamToken = randomUUID();
    const modeSource = normalizeModeSource(body.modeSource);
    const registration: StreamQueryRegistration = {
      message: prepared.message,
      chatId,
      // The page's patience detent, exactly like a composer send ('auto' when
      // omitted — the Auto router decides per send, as always).
      mode: normalizePatienceMode(body.mode || AUTO_MODE),
      webSearch: true,
      uploadIds: [],
      userId,
      ...(modeSource ? { modeSource } : {}),
      rerun: prepared.rerun,
    };
    try {
      await storeRegistration(streamToken, registration);
    } catch {
      await releaseRegistrationSlot(identity);
      res.status(503).json({ error: 'Server is busy. Please try again in a moment.' });
      return;
    }
    res.json({ success: true, data: { streamToken, userMessageId: prepared.rerun.userMessageId, kind } });
  } catch (error) {
    next(error);
  }
}

/** POST /chats/:id/messages/:messageId/regenerate — the chat's LATEST reply, owner-only. */
export function regenerateMessage(req: AuthRequest, res: Response, next: NextFunction) {
  return mintRerunToken(req, res, next, 'regenerate');
}

/** POST /chats/:id/messages/:messageId/edit — one of the owner's own messages. */
export function editMessage(req: AuthRequest, res: Response, next: NextFunction) {
  return mintRerunToken(req, res, next, 'edit');
}

/** POST /chats/:id/messages/:messageId/branch — any message the caller can read. */
export async function branchFromMessage(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const data = await branchChatFromMessage({
      userId: req.user!.id,
      chatId: String(req.params.id),
      messageId: String(req.params.messageId),
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** GET /chats/:id/branches — list non-destructive in-chat sibling branch slots (`< 1 / 2 >`). */
export async function getChatBranches(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const slots = await listChatBranches({
      userId: req.user!.id,
      chatId: String(req.params.id),
    });
    res.json({ success: true, data: { slots } });
  } catch (error) {
    next(error);
  }
}

/** POST /chats/:id/branches/:anchorMessageId/switch — atomically swap an anchor slot to sibling branch `index`. */
export async function switchBranch(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const index = Number((req.body || {}).index);
    const data = await switchChatBranch({
      userId: req.user!.id,
      chatId: String(req.params.id),
      anchorMessageId: String(req.params.anchorMessageId),
      index,
    });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
