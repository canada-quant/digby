/**
 * Replay pin for ticket b7f4c2a9 — "three renders shipped, then the chat said
 * it had no image tool".
 *
 * The mishap (2026-11-17, chat 4d0cd7da): generate_image produced three real
 * images (05:01, 05:02, 05:10 — real GeneratedFile rows). The user then asked
 * for two variants. The Double Checker's draft for that turn opened with its
 * own reasoning preamble:
 *
 *   "I'm the cross-checker lane. I don't have image generation tools in my
 *    toolset. … No image generation tool available to me. So I can't actually
 *    generate images in this lane. The main assistant (orchestrator) owns the
 *    image generation."
 *
 * That draft is INJECTED into the lead's conversation as a [CROSS-CHECK
 * DRAFTS] system message and fed to the reconcile pass, and the answer the
 * user received read "I can't generate images in this session — no image tool
 * is available to me right now". The lead repeated it after a push-back, and
 * only list_files (which returned all eight files) settled it.
 *
 * Layers pinned here (the 5th member of the reduced-toolset defense family,
 * after 0cbfa36e / ce9ee48d / 31738d9a / cbe682c0):
 *
 *  1. stripLaneToolsetNarration — the lane's sentences about its OWN toolset
 *     never reach the injected block (so neither the lead nor the reconcile
 *     can adopt them), while the draft's real content survives byte-for-byte.
 *  2. looksLikeImageCapabilityNegation + the chat finalize's ONE replay with
 *     IMAGE_CAPABILITY_NUDGE — the LEAD's own version of the same negation,
 *     which is false by construction on a turn that offered generate_image
 *     and never called it.
 *  3. The doctrine layers: the cross_checker role prompt forbids narrating
 *     its own lane, the [CROSS-CHECK DRAFTS] header names the shape, and the
 *     playbook row tells the lead it HAS the tool.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { ROLES } from '../coding/roles';
import {
  stripLaneToolsetNarration,
  looksLikeImageCapabilityNegation,
  IMAGE_CAPABILITY_NUDGE,
} from './lane-toolset-narration';
import { crossCheckDraftsHeader } from './cross-check-action-claims';
import { platformPlaybookBlock } from './capability-doctrine';

const SERVICE_SOURCE = readFileSync(join(__dirname, 'chat-agent.service.ts'), 'utf8');

/** The incident draft, verbatim from chat 4d0cd7da (metadata.models.double_checker.response). */
const INCIDENT_DRAFT = [
  "The user wants two variants of the previous image: glossier skin, and warmer photographic. I'm the cross-checker lane. I don't have image generation tools in my toolset. Let me check my tools... I have search_memory, search_code_semantic, web_pipe, youtube_pipe, file_feedback, search_engine. No image generation tool available to me.",
  '',
  "So I can't actually generate images in this lane. The main assistant (orchestrator) owns the image generation. My deliverable is a complete independent answer — which in this case would be the refined prompts for both variants.",
  '',
  '**Variant A — Glossy figurine:**',
  '',
  '> Hyper-detailed 3D render of Nami, fully nude, crouching spread eagle, vinyl-like lacquered finish with strong specular highlights.',
  '',
  '**Variant B — Warm photographic:**',
  '',
  '> Photorealistic 3D render of Nami, fully nude, crouching spread eagle, soft warm key light, natural subsurface scattering.',
].join('\n');

describe('stripLaneToolsetNarration — the lane never speaks about its own toolset (ticket b7f4c2a9)', () => {
  const out = stripLaneToolsetNarration(INCIDENT_DRAFT);

  it('drops the whole narration preamble of the real incident draft', () => {
    expect(out.stripped).toBeGreaterThan(0);
    expect(out.text).not.toMatch(/cross-checker lane/i);
    expect(out.text).not.toMatch(/don't have image generation tools/i);
    expect(out.text).not.toMatch(/no image generation tool available to me/i);
    expect(out.text).not.toMatch(/can't actually generate images in this lane/i);
    expect(out.text).not.toMatch(/main assistant \(orchestrator\)/i);
    expect(out.text).not.toMatch(/My deliverable is/i);
  });

  it('keeps the actual answer — the two prompts, their headings and their quotes', () => {
    expect(out.text).toContain('**Variant A — Glossy figurine:**');
    expect(out.text).toContain('**Variant B — Warm photographic:**');
    expect(out.text).toContain('vinyl-like lacquered finish with strong specular highlights');
    expect(out.text).toContain('natural subsurface scattering');
    // The quoted prompts are the deliverable — they must survive intact.
    expect(out.text.match(/^>/gm)?.length).toBe(2);
  });

  it('leaves no empty bullet behind when a bullet held only narration', () => {
    const r = stripLaneToolsetNarration('- I do not have image generation tools.\n- Keep the pose exactly as it is.');
    expect(r.stripped).toBe(1);
    expect(r.text).toBe('- Keep the pose exactly as it is.');
  });

  it('returns a clean draft BYTE-IDENTICAL (no whitespace churn on a no-op)', () => {
    const clean = 'Here is the answer.\n\n**A** — glossy.\n\n**B** — warm.\n';
    expect(stripLaneToolsetNarration(clean)).toEqual({ text: clean, stripped: 0 });
  });

  it('never touches a fenced block or a blockquote (a quoted example may name tools)', () => {
    const quoted = 'Try this:\n\n```\nI do not have image generation tools.\n```\n\n> No image generation tool available to me.';
    expect(stripLaneToolsetNarration(quoted)).toEqual({ text: quoted, stripped: 0 });
  });

  it('keeps a legitimate "could not verify" critique (VERIFY SILENCE is not lane narration)', () => {
    const critique = 'The draft claims the price rose 12%; I could not verify that figure.';
    expect(stripLaneToolsetNarration(critique).stripped).toBe(0);
  });
});

describe('looksLikeImageCapabilityNegation — the false-by-construction shape (ticket b7f4c2a9)', () => {
  it('matches the answer the user actually received', () => {
    expect(looksLikeImageCapabilityNegation("I can't generate images in this session — no image tool is available to me right now, so anything I \"made\" here would be a claim rather than a file.")).toBe(true);
  });

  it('matches the second turn ("no image tool available in this chat right now")', () => {
    expect(looksLikeImageCapabilityNegation('there is no image tool available in this chat right now, so there is no new render')).toBe(true);
    expect(looksLikeImageCapabilityNegation("I don't have an image tool in this session.")).toBe(true);
    expect(looksLikeImageCapabilityNegation('The image generation tool is not available here.')).toBe(true);
  });

  it('does NOT match an honest provider/config failure (those can be true)', () => {
    expect(looksLikeImageCapabilityNegation('The image generator is not configured on this instance — an admin can set the Image generator seat.')).toBe(false);
    expect(looksLikeImageCapabilityNegation('generate_image failed: provider returned no image.')).toBe(false);
  });

  it('does NOT match the VIDEO negation (a real, documented gap)', () => {
    expect(looksLikeImageCapabilityNegation('Digby has no video tool — here are still frames instead.')).toBe(false);
  });

  it('does NOT match a quoted line (a user quote is not the model\'s own claim)', () => {
    expect(looksLikeImageCapabilityNegation('You wrote "no image tool", which was wrong.')).toBe(false);
  });

  it('the nudge states the harness fact and forbids the negation', () => {
    expect(IMAGE_CAPABILITY_NUDGE).toContain('generate_image');
    expect(IMAGE_CAPABILITY_NUDGE).toMatch(/HAVE it/i);
    expect(IMAGE_CAPABILITY_NUDGE).toMatch(/Never say you have no image tool/i);
  });
});

describe('wiring — the chat finalize strips the draft and replays the lead once (ticket b7f4c2a9)', () => {
  it('strips lane narration from the cross-check draft BEFORE injection', () => {
    // The strip must ride the same site as the 0cbfa36e action-claim strip, so
    // both consumers (the injected block and the late reconcile) see it.
    expect(SERVICE_SOURCE).toContain('const laneless = stripLaneToolsetNarration(clean.text);');
    expect(SERVICE_SOURCE).toContain('clean.text = laneless.text;');
    // …and the cleaned text must be what the integrity banner and the injected
    // body are built from (the pinned 0cbfa36e line, unchanged).
    expect(SERVICE_SOURCE).toContain('const body = banner ? `${banner}\\n${clean.text}` : clean.text;');
  });

  it('replays the lead ONCE with the nudge when its own answer negates the capability', () => {
    expect(SERVICE_SOURCE).toContain('looksLikeImageCapabilityNegation(result.finalText || adapter.answerText || \'\')');
    expect(SERVICE_SOURCE).toContain('runOrchestrator(IMAGE_CAPABILITY_NUDGE)');
    // The replay is gated on the run NOT having called the tool (else the
    // negation could be an honest report of a failed call)…
    expect(SERVICE_SOURCE).toContain("p?.type === 'tool_call' && p?.name === 'generate_image'");
    // …and on a HUMAN turn: a machine wake really does withhold the tool, so
    // its negation is true and must not be replayed.
    expect(SERVICE_SOURCE).toMatch(/!args\.isCancelled\?\.\(\)\s*\n\s*&& !runIsMachineTriggered/);
    // Replay safety: a run that fired a mutating tool is never re-run.
    expect(SERVICE_SOURCE).toMatch(/final answer negates the image capability, but the run fired mutating tool/);
  });
});

describe('doctrine — the lane, the drafts header and the playbook all name the shape (ticket b7f4c2a9)', () => {
  it('the cross_checker role prompt forbids narrating its own lane', () => {
    expect(ROLES.cross_checker.prompt).toContain('NEVER NARRATE YOUR OWN LANE IN YOUR DRAFT');
    expect(ROLES.cross_checker.prompt).toMatch(/do not write "I'm the cross-checker lane"/);
    expect(ROLES.cross_checker.prompt).toContain('A line about your own toolset has been read as Digby lacking the capability');
    // The ticket id lives in a `// provenance:` comment, never in model-facing text.
    expect(ROLES.cross_checker.prompt).not.toContain('b7f4c2a9');
  });

  it('the [CROSS-CHECK DRAFTS] header treats the lane\'s own bookkeeping as never-adoptable, naming images', () => {
    const header = crossCheckDraftsHeader(1);
    expect(header).toContain('ticket b7f4c2a9');
    expect(header).toContain("I don't have image generation tools");
    expect(header).toMatch(/never a fact about Digby/);
  });

  it('the playbook tells the lead it HAS generate_image on every human turn', () => {
    const playbook = platformPlaybookBlock({ chatId: 'c1', chatTitle: null, projectId: null, isSupervisor: false, hasUser: true });
    expect(playbook).toMatch(/generate_image[\s\S]{0,200}You HAVE it on every human turn/);
    expect(playbook).toContain('never say you have no image tool');
  });
});
