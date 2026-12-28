/**
 * AGT-6 — the GROUNDING step of computer use.
 *
 * Planning and grounding are different jobs. The planner (the Computer-use
 * vision seat) decides WHAT to do next; grounding decides WHERE: given a short
 * description of the target ("the blue Send button in the compose window"),
 * the labelled element list and the screenshot with the same ids drawn on it,
 * pick the one element (or, when nothing listed matches, the pixel) it means.
 *
 * The planner asks for grounding by calling click_element / press / set_value
 * with `target` instead of `id`. The loop then makes ONE call on the grounding
 * seat (model role `grounding`; unset = the Computer-use vision seat, so the
 * model is unchanged until an admin assigns one) and dispatches the result.
 *
 * The answer is validated, never trusted: an id must exist in the CURRENT
 * list, a point must lie inside the screenshot, and "not visible" is an honest
 * answer the planner gets back verbatim.
 */

import type { VisionChatResult, VisionInputItem, VisionToolDef } from './vision-client';
import type { ElementSet } from './elements';
import { normalizeElementId, renderElementList } from './elements';

export const SELECT_TARGET_TOOL: VisionToolDef = {
  type: 'function',
  name: 'select_target',
  description:
    'Report which UI element the target description refers to. Prefer id (the number in brackets in the element list, also drawn as a numbered mark on the screenshot). Only when no listed element matches but the target is visible, give x,y in the screenshot\'s pixel space. When the target is not on screen at all, set not_found true and say why in reason.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The element id from the list, e.g. "12".' },
      x: { type: 'number', description: 'Horizontal pixel in the screenshot (only when no id matches).' },
      y: { type: 'number', description: 'Vertical pixel in the screenshot (only when no id matches).' },
      not_found: { type: 'boolean', description: 'true when the target is not visible on this screen.' },
      reason: { type: 'string', description: 'One short sentence: why this element (or why not found).' },
    },
  },
};

export const GROUNDING_INSTRUCTIONS =
  'You are the GROUNDING model of a computer-use agent. Another model decides what to do; your only job is to locate the target it describes on the current screen. ' +
  'You get the target description, a list of labelled UI elements ("[id] role \\"name\\" @(x,y w×h) …") and a screenshot on which the same ids are drawn as numbered marks. ' +
  'Call select_target exactly once: with the id of the single element the description means (match on name, role, position and nearby labels — e.g. the text field right of the label "Email"); ' +
  'or, if no listed element matches but the target is visible, with x and y at its centre in the screenshot\'s pixel space; or with not_found true. ' +
  'Never invent an id that is not in the list, and never answer in prose.';

export type GroundingResult =
  | { ok: true; kind: 'element'; id: string; reason?: string; model?: string; role?: string }
  | { ok: true; kind: 'point'; x: number; y: number; reason?: string; model?: string; role?: string }
  | { ok: false; error: string; model?: string; role?: string };

/** Pull a select_target answer out of a seat reply and validate it against the
 *  CURRENT element set and image bounds. Pure (exported for tests). */
export function parseGroundingAnswer(
  result: Pick<VisionChatResult, 'functionCalls' | 'text' | 'model'>,
  set: ElementSet | null,
  image: { width?: number; height?: number },
): GroundingResult {
  const meta = { ...(result.model ? { model: result.model } : {}) };
  const call = result.functionCalls.find((c) => c.name === 'select_target') ?? result.functionCalls[0];
  let args: Record<string, unknown> = {};
  if (call) {
    try {
      args = JSON.parse(call.arguments || '{}');
    } catch {
      args = {};
    }
  } else {
    // Prose / raw-JSON fallback (supports local vision grounding workers that emit
    // `{"not_found": true}` or `{"x":..., "y":...}` directly in text when tool-calling
    // is unavailable).
    const raw = (result.text || '').trim();
    const jsonMatch = /\{[\s\S]*\}/.exec(raw);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        // fall through to bare id regex
      }
    }
    if (Object.keys(args).length === 0) {
      const m = /\[(\d{1,5})\]|\bid\s*[:=]?\s*"?(\d{1,5})/i.exec(raw);
      if (m) args = { id: m[1] || m[2] };
    }
  }
  const reason = typeof args.reason === 'string' ? args.reason.slice(0, 200) : undefined;
  if (args.not_found === true) {
    return { ok: false, error: `the grounding model could not find the target on this screen${reason ? ` (${reason})` : ''}`, ...meta };
  }
  const id = normalizeElementId(args.id);
  if (id) {
    if (set && set.elements.some((e) => e.id === id)) return { ok: true, kind: 'element', id, ...(reason ? { reason } : {}), ...meta };
    if (typeof args.x !== 'number' || typeof args.y !== 'number') {
      return { ok: false, error: `the grounding model picked [${id}], which is not in the current element list`, ...meta };
    }
  }
  const x = typeof args.x === 'number' ? args.x : NaN;
  const y = typeof args.y === 'number' ? args.y : NaN;
  const w = Number(image.width) || 0;
  const h = Number(image.height) || 0;
  if (Number.isFinite(x) && Number.isFinite(y) && w > 0 && h > 0) {
    if (x < 0 || y < 0 || x >= w || y >= h) {
      return { ok: false, error: `the grounding model answered (${Math.round(x)},${Math.round(y)}), outside the ${w}×${h} screenshot`, ...meta };
    }
    return { ok: true, kind: 'point', x: Math.round(x), y: Math.round(y), ...(reason ? { reason } : {}), ...meta };
  }
  return { ok: false, error: 'the grounding model did not call select_target with an id or a point', ...meta };
}

export interface GroundingRequest {
  /** The planner's description of the target. */
  target: string;
  /** The task, for disambiguation (bounded). */
  task?: string;
  set: ElementSet | null;
  /** The frame the model should look at (marked when marks exist). */
  screenshotBase64?: string;
  imageWidth?: number;
  imageHeight?: number;
}

export type GroundingChatFn = (opts: {
  instructions: string;
  input: VisionInputItem[];
  tools?: VisionToolDef[];
  reasoningEffort?: 'low' | 'medium' | 'high';
  maxTokens?: number;
  timeout?: number;
}) => Promise<VisionChatResult & { role?: string }>;

/** Build the grounding request's model input (exported for tests). */
export function groundingInput(req: GroundingRequest): VisionInputItem[] {
  const parts: Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }> = [
    {
      type: 'input_text',
      text:
        `Target: ${req.target.slice(0, 500)}` +
        (req.task ? `\nTask context: ${req.task.slice(0, 600)}` : '') +
        (req.imageWidth && req.imageHeight ? `\nScreenshot: ${req.imageWidth}×${req.imageHeight} px.` : '') +
        `\n\n${req.set ? renderElementList(req.set) : 'No labelled element list is available for this screen — answer with x,y or not_found.'}`,
    },
  ];
  if (req.screenshotBase64) parts.push({ type: 'input_image', image_url: `data:image/jpeg;base64,${req.screenshotBase64}` });
  return [{ role: 'user', content: parts }];
}

/** One grounding call → a validated element id or point. Never throws. */
export async function groundTarget(req: GroundingRequest, chat?: GroundingChatFn): Promise<GroundingResult> {
  const target = String(req.target || '').trim();
  if (!target) return { ok: false, error: 'target is empty — describe the element to act on, or pass its id' };
  let fn = chat;
  if (!fn) {
    const mod = await import('./vision-client');
    fn = mod.groundingChat;
  }
  try {
    const r = await fn({
      instructions: GROUNDING_INSTRUCTIONS,
      input: groundingInput({ ...req, target }),
      tools: [SELECT_TARGET_TOOL],
      reasoningEffort: 'low',
      maxTokens: 512,
    });
    const parsed = parseGroundingAnswer(r, req.set, { width: req.imageWidth, height: req.imageHeight });
    return { ...parsed, ...(r.role ? { role: r.role } : {}) };
  } catch (e: any) {
    return { ok: false, error: `the grounding call failed (${String(e?.message || e).slice(0, 300)})` };
  }
}

// ── test_model_role probe (the seat's REAL call shape) ──────────────────────

/** A 160×100 synthetic screen: a red button left, a blue button right. Built
 *  with jpeg-js (already a backend dependency) so the probe sends a real
 *  image_url part, exactly like a grounding step. null when jpeg-js is absent. */
export function groundingProbeImage(): string | null {
  let jpeg: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    jpeg = require('jpeg-js');
  } catch {
    return null;
  }
  const width = 160;
  const height = 100;
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      let c: [number, number, number] = [235, 235, 235];
      if (x >= 15 && x < 70 && y >= 35 && y < 65) c = [220, 30, 30];
      if (x >= 90 && x < 145 && y >= 35 && y < 65) c = [30, 60, 220];
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = 255;
    }
  }
  try {
    return Buffer.from(jpeg.encode({ data, width, height }, 85).data).toString('base64');
  } catch {
    return null;
  }
}

/** The probe's element list (matches groundingProbeImage). */
export const GROUNDING_PROBE_LIST =
  'Labelled UI elements (2): \n[1] button "Red" @(15,35 55×30) — press\n[2] button "Blue" @(90,35 55×30) — press';
export const GROUNDING_PROBE_TARGET = 'the red button';
