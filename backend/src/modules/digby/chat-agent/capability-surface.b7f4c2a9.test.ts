/**
 * Ticket b7f4c2a9, LAYER 2 — the general capability-surface check.
 *
 * The incident was image generation (three renders shipped, then two turns of
 * "no image tool is available to me right now"). The mechanism is deliberately
 * NOT about images: it reads the run's OWN tool surface (AgentRunResult
 * .toolsOffered) and convicts any negation of a capability that was offered
 * and never called. These tests prove that generality on four unrelated tools,
 * and prove the negatives that keep honest answers honest — a genuinely absent
 * capability (video), a tool the run actually called, a provider/config
 * failure, and a quoted line.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { findFalseCapabilityNegations, capabilityNegationNudge } from './capability-surface';

const SERVICE_SOURCE = readFileSync(join(__dirname, 'chat-agent.service.ts'), 'utf8');
const AGENT_SOURCE = readFileSync(join(__dirname, '../coding/agent.ts'), 'utf8');

/** A realistic human chat surface (the shape coding/agent.ts offers). */
const CHAT_SURFACE = [
  'ask_user', 'browser_task', 'computer_task', 'create_canvas', 'create_document', 'fetch_image',
  'generate_image', 'list_files', 'notify_user', 'schedule_message', 'search_engine', 'send_email_as_digby',
  'send_chat_message', 'start_coding_session', 'stop_run', 'web_pipe', 'youtube_pipe',
];

const find = (answer: string, called: string[] = [], offered: string[] = CHAT_SURFACE) =>
  findFalseCapabilityNegations(answer, { offered, called });

describe('the incident: an image negation on a surface that offered generate_image', () => {
  it('convicts the exact answer the user received', () => {
    const hits = find('I can\'t generate images in this session — no image tool is available to me right now, so anything I "made" here would be a claim rather than a file.');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].tools).toContain('generate_image');
  });

  it('convicts the second turn\'s wording', () => {
    expect(find("there's no image tool available in this chat right now")[0].tools).toContain('generate_image');
    expect(find("I don't have an image tool in this session.")[0].tools).toContain('generate_image');
    expect(find('The image generation tool is not available here.')[0].tools).toContain('generate_image');
    expect(find('I cannot generate images here.')[0].tools).toContain('generate_image');
  });
});

describe('the class, not the incident — every tool, no new code', () => {
  it('a scheduler negation', () => {
    expect(find("I don't have a scheduler tool in this chat.")[0].tools).toContain('schedule_message');
    expect(find('There is no way to schedule this right now.')[0].tools).toContain('schedule_message');
    expect(find("I can't schedule it from here.")[0].tools).toContain('schedule_message');
  });

  it('a document negation', () => {
    expect(find('There is no document tool available here.')[0].tools).toContain('create_document');
    expect(find("I can't write a document in this chat.")[0].tools).toContain('create_document');
    expect(find('No PDF tool is available to me.')[0].tools).toContain('create_document');
  });

  it('a search negation', () => {
    expect(find('There is no way to search the web from this chat.')[0].tools).toContain('search_engine');
    expect(find("I don't have a web search tool here.")[0].tools).toContain('search_engine');
  });

  it('a run-control negation', () => {
    expect(find("There's no way to stop the run from inside a chat.")[0].tools).toContain('stop_run');
    expect(find('I have no stop tool for another chat.')[0].tools).toContain('stop_run');
  });

  it('a tool that does not exist yet is covered the day it ships (no table to update)', () => {
    const future = [...CHAT_SURFACE, 'generate_video'];
    const hits = findFalseCapabilityNegations('There is no video tool available here.', { offered: future, called: [] });
    expect(hits[0].tools).toContain('generate_video');
  });
});

describe('honest reports survive', () => {
  it('a capability that was never offered keeps its line (video today)', () => {
    // No generate_video on the surface: "no video tool" is TRUE.
    expect(find('Digby has no video tool — here are still frames instead.')).toEqual([]);
  });

  it('"I can\'t generate a video" does not convict generate_image (the OBJECT decides)', () => {
    expect(find("I can't generate a video, but I can make still frames.")).toEqual([]);
  });

  it('a tool the run actually CALLED may be reported as failing', () => {
    expect(find('generate_image failed: the provider returned no image.', ['generate_image'])).toEqual([]);
  });

  it('a provider/config failure is not a capability negation', () => {
    expect(find('The image generator is not configured on this instance — an admin can set the seat.')).toEqual([]);
    expect(find('generate_image returned no image (provider error).')).toEqual([]);
  });

  it('a quoted line, a blockquote or a fenced block is not the model\'s own claim', () => {
    expect(find('You wrote "no image tool", which was wrong.')).toEqual([]);
    expect(find('> No image tool available to me.')).toEqual([]);
    expect(find('```\nNo image tool available to me.\n```')).toEqual([]);
  });

  it('a sentence with no negation frame never fires', () => {
    expect(find('Here is the image I made with generate_image.')).toEqual([]);
    expect(find('There is no reason to re-run it.')).toEqual([]);
  });

  it('an empty / unmatched surface is a no-op', () => {
    expect(findFalseCapabilityNegations('no image tool', { offered: [], called: [] })).toEqual([]);
    expect(findFalseCapabilityNegations('', { offered: CHAT_SURFACE, called: [] })).toEqual([]);
  });
});

describe('the nudge is generated from the surface, not hardcoded', () => {
  const claims = find('There is no way to schedule this, and no image tool either.');
  const nudge = capabilityNegationNudge(claims, CHAT_SURFACE);

  it('names the tools the run actually offered', () => {
    expect(nudge).toContain('schedule_message');
    expect(nudge).toContain('generate_image');
  });

  it('quotes the false line and forbids the negation', () => {
    expect(nudge).toMatch(/A previous attempt told the user/);
    expect(nudge).toContain('never say the capability is missing');
    expect(nudge).toContain('quote its error verbatim');
  });
});

describe('wiring — the surface comes from the run, the retry is bounded', () => {
  it('coding/agent.ts records every offered name and returns it', () => {
    expect(AGENT_SOURCE).toContain('const runOfferedToolNames = new Set<string>();');
    expect(AGENT_SOURCE).toMatch(/for \(const n of offeredNames\) runOfferedToolNames\.add\(n\);/);
    expect(AGENT_SOURCE).toContain('toolsOffered: [...runOfferedToolNames].sort()');
    // The field is documented on the result type (not an `any` escape hatch).
    expect(AGENT_SOURCE).toContain('toolsOffered?: string[];');
  });

  it('the chat finalize judges the delivered answer against that surface', () => {
    expect(SERVICE_SOURCE).toContain('const offered = result.toolsOffered ?? [];');
    expect(SERVICE_SOURCE).toContain('findFalseCapabilityNegations(result.finalText || adapter.answerText || \'\', { offered, called })');
    expect(SERVICE_SOURCE).toContain('runOrchestrator(capabilityNegationNudge(falseClaims, offered))');
    // Replay safety: a run that fired a mutating tool is never re-run.
    expect(SERVICE_SOURCE).toMatch(/final answer negates an offered capability/);
  });

  it('is not gated on the machine flag — the OFFERED surface decides', () => {
    // A machine wake strips generate_image from its own surface, so its
    // "no image tool" is true and the offered list already excludes it; the
    // seam must not special-case the trigger.
    expect(SERVICE_SOURCE).not.toMatch(/!runIsMachineTriggered\s*\n\s*&& falseClaims/);
    expect(SERVICE_SOURCE).toContain('const falseClaims = findFalseCapabilityNegations(');
  });
});
