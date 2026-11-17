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
 * This file pins LAYER 1 (the deterministic strip that keeps a lane's
 * bookkeeping out of the injected block) and the doctrine. LAYER 2 — the
 * general capability-surface check that catches the lead's own version, for
 * ANY tool — is pinned in capability-surface.b7f4c2a9.test.ts.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { ROLES } from '../coding/roles';
import { stripLaneToolsetNarration } from './lane-toolset-narration';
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
    expect(out.text.match(/^>/gm)?.length).toBe(2);
  });

  it('is not image-specific — a lane narrating ANY toolset is stripped', () => {
    const other = "I'm the cross-checker lane. I don't have a scheduler tool in my toolset. No document tool available to me. The main assistant owns the document writing.";
    const r = stripLaneToolsetNarration(other);
    expect(r.stripped).toBeGreaterThan(0);
    expect(r.text).not.toMatch(/scheduler tool/i);
    expect(r.text).not.toMatch(/document tool/i);
    expect(r.text).not.toMatch(/main assistant/i);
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

describe('wiring — the chat finalize strips the draft (ticket b7f4c2a9)', () => {
  it('strips lane narration from the cross-check draft BEFORE injection', () => {
    expect(SERVICE_SOURCE).toContain('const laneless = stripLaneToolsetNarration(clean.text);');
    expect(SERVICE_SOURCE).toContain('clean.text = laneless.text;');
    // The cleaned text is what the integrity banner and the injected body use
    // (the pinned 0cbfa36e line, unchanged).
    expect(SERVICE_SOURCE).toContain('const body = banner ? `${banner}\\n${clean.text}` : clean.text;');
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
