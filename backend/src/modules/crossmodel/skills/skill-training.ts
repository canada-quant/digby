/**
 * ENG-20 follow-up — skill drafts stay out of the ENG-17 training export.
 *
 * propose_skill's arguments carry a skill the model drafted from the owner's
 * own procedure: the description, the Markdown instructions and the reason
 * for keeping it. Like note text (notes/note-training.ts, CHAT-15), that is
 * the owner's content that only the MODEL saw, so the export keeps the call
 * but not the draft:
 *   - the ARGUMENTS keep the skill name (when it is a valid skill name) and
 *     the trigger (when it is one of the two allowed values); description,
 *     instructions, reason and anything else are dropped;
 *   - the RESULT (suggestion id, scan verdict, messages that may quote the
 *     draft) is replaced by a marker.
 * What reached the chat itself — the owner's messages and the answers — is
 * exported like any turn.
 *
 * load_skill gets the same treatment (redactLoadedSkillSteps): its RESULT is
 * the skill's full instructions — the owner's own skill text, a skill an admin
 * published to the registry, or a repository's SKILL.md — and, when the name
 * is unknown, the catalogue of every skill's name and description. The export
 * keeps which skill was loaded, not what it says:
 *   - a result that opens with the `[SKILL "<name>" …]` header becomes that
 *     name plus a marker (the header's scope line goes too: a registry
 *     header names the publishing admin); any other result (the catalogue, a
 *     load error) becomes the marker alone;
 *   - the ARGUMENTS keep the name when it is a valid skill name; anything
 *     else is dropped.
 * read_skill_file is not touched: it reads a file of a REPOSITORY skill, the
 * same repository content a coding run's file reads export.
 *
 * Pure: imports only the skills leaves. trajectory-builder.ts applies it to a
 * run's steps before anything else reads them.
 */

import { SKILL_NAME_RE } from './skill-md';
import { LOAD_SKILL_TOOL, PROPOSE_SKILL_TOOL } from './skill-tool-names';

export const SKILL_PROPOSAL_EXPORT_MARKER = '[skill draft omitted: skill proposals are excluded from the training export]';

export const LOADED_SKILL_EXPORT_MARKER = '[skill instructions omitted: loaded skills are excluded from the training export]';

/** propose_skill's trigger values (run-skills.ts PROPOSE_SKILL_SCHEMA). */
const TRIGGERS: ReadonlySet<string> = new Set(['user_request', 'reusable']);

function redactArgs(args: unknown): Record<string, unknown> {
  if (typeof args === 'string') {
    try { return redactArgs(JSON.parse(args)); } catch { return { omitted: SKILL_PROPOSAL_EXPORT_MARKER }; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out: Record<string, unknown> = {};
  let dropped = false;
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (k === 'name' && typeof v === 'string' && SKILL_NAME_RE.test(v)) out.name = v;
    else if (k === 'trigger' && typeof v === 'string' && TRIGGERS.has(v)) out.trigger = v;
    else dropped = true;
  }
  if (dropped) out.omitted = SKILL_PROPOSAL_EXPORT_MARKER;
  return out;
}

interface StepLike {
  type: string;
  name?: string;
  content?: string;
  toolCalls?: Array<{ name: string; args: unknown }>;
}

/** Redact propose_skill's draft in place. Returns how many texts were replaced. */
export function redactSkillProposalSteps(steps: StepLike[]): number {
  let n = 0;
  for (const s of steps) {
    if (s.type === 'tool_result' && s.name === PROPOSE_SKILL_TOOL) {
      if (s.content !== SKILL_PROPOSAL_EXPORT_MARKER) { s.content = SKILL_PROPOSAL_EXPORT_MARKER; n += 1; }
    }
    if (s.type === 'assistant' && Array.isArray(s.toolCalls)) {
      for (const tc of s.toolCalls) {
        if (tc && tc.name === PROPOSE_SKILL_TOOL) { tc.args = redactArgs(tc.args); n += 1; }
      }
    }
  }
  return n;
}

/** load_skill's result header (run-skills.ts loadRepo / loadRegistry / loadUser all open with it). */
const LOADED_SKILL_HEADER_RE = /^\[SKILL "([^"\n]{1,64})"/;

/** What a load_skill result becomes in the export: the loaded skill's name (when known) and the marker. Pure; idempotent. */
export function loadedSkillExportText(content: unknown): string {
  const m = LOADED_SKILL_HEADER_RE.exec(String(content ?? '').trimStart());
  return m && SKILL_NAME_RE.test(m[1]) ? `[SKILL "${m[1]}"] ${LOADED_SKILL_EXPORT_MARKER}` : LOADED_SKILL_EXPORT_MARKER;
}

function redactLoadArgs(args: unknown): Record<string, unknown> {
  if (typeof args === 'string') {
    try { return redactLoadArgs(JSON.parse(args)); } catch { return { omitted: LOADED_SKILL_EXPORT_MARKER }; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out: Record<string, unknown> = {};
  let dropped = false;
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (k === 'name' && typeof v === 'string' && SKILL_NAME_RE.test(v)) out.name = v;
    else dropped = true;
  }
  if (dropped) out.omitted = LOADED_SKILL_EXPORT_MARKER;
  return out;
}

/** Redact what load_skill returned (the skill's instructions) in place, keeping the skill's name. Returns how many texts changed. */
export function redactLoadedSkillSteps(steps: StepLike[]): number {
  let n = 0;
  for (const s of steps) {
    if (s.type === 'tool_result' && s.name === LOAD_SKILL_TOOL) {
      const text = loadedSkillExportText(s.content);
      if (s.content !== text) { s.content = text; n += 1; }
    }
    if (s.type === 'assistant' && Array.isArray(s.toolCalls)) {
      for (const tc of s.toolCalls) {
        if (!tc || tc.name !== LOAD_SKILL_TOOL) continue;
        const before = JSON.stringify(tc.args ?? null);
        tc.args = redactLoadArgs(tc.args);
        if (JSON.stringify(tc.args) !== before) n += 1;
      }
    }
  }
  return n;
}
