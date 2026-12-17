/**
 * G20 + G18 — Live Home Panels & Sidebar Browser Demo Compiler HTTP handlers.
 *
 *   GET    /api/crossmodel/home-panels              — list caller's pinned live panels
 *   POST   /api/crossmodel/home-panels              — pin a live panel (max 6 per user)
 *   DELETE /api/crossmodel/home-panels/:id          — unpin a live panel
 *   POST   /api/crossmodel/home-panels/:id/refresh  — refresh a live panel snapshot
 *   POST   /api/crossmodel/home-panels/compile-demo — compile sidebar browser demo into scrubbed SKILL.md
 *
 * Every handler is strictly scoped to `req.user!.id` (adult accounts only via
 * `rejectChild`). `compileDemoHandler` never logs the request body or step values.
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { isAdminViewer } from '../view/view-mode';
import {
  compileBrowserDemoToSkill,
  DemoCompileError,
  type CompileBrowserDemoInput,
} from '../browser-agent/demo-compiler';
import {
  listHomePanels,
  pinHomePanel,
  refreshHomePanel,
  unpinHomePanel,
  type PinHomePanelInput,
} from './home-panels.service';

/** GET /home-panels */
export async function listHomePanelsHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const panels = await listHomePanels(userId);
    res.json({ success: true, data: { panels } });
  } catch (error) {
    next(error);
  }
}

/** POST /home-panels */
export async function pinHomePanelHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const isAdmin = isAdminViewer(req.user);
    const body = req.body as PinHomePanelInput;
    const panel = await pinHomePanel({ userId, isAdmin }, body);
    res.status(201).json({ success: true, data: { panel } });
  } catch (error) {
    next(error);
  }
}

/** DELETE /home-panels/:id */
export async function unpinHomePanelHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const panelId = String(req.params.id || '');
    const data = await unpinHomePanel(userId, panelId);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** POST /home-panels/:id/refresh */
export async function refreshHomePanelHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const isAdmin = isAdminViewer(req.user);
    const panelId = String(req.params.id || '');
    const panel = await refreshHomePanel({ userId, isAdmin }, panelId);
    res.json({ success: true, data: { panel } });
  } catch (error) {
    next(error);
  }
}

/** POST /home-panels/compile-demo */
export async function compileDemoHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const body = req.body as CompileBrowserDemoInput;
    const compiled = compileBrowserDemoToSkill(body);
    res.json({ success: true, data: compiled });
  } catch (error) {
    if (error instanceof DemoCompileError) {
      next(new AppError(400, error.message));
      return;
    }
    next(error);
  }
}
