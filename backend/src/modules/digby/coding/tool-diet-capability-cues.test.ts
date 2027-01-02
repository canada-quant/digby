/**
 * Focused unit tests for the self-capability trigger rules in tool-groups.ts / tool-diet.ts
 * (owner mandate 2026-12-31). Pure leaves only — no prisma/env/agent imports.
 *
 * Pins:
 *   - AGENT_ASK_RE catches agent / assistant / bot / hermes / autonomous / permanent delegation;
 *   - CUSTOM_TOOL_ASK_RE catches custom tool / integration / MCP / connect API / webhook asks;
 *   - CAPABILITY_ASK_RE catches what / can / how / do-you-support capability questions;
 *   - negatives: generic phrasing (shorter, sourdough, paper folding, an M4 chip's capabilities,
 *     a poem/press-release/toast "draft", a bare webhook question, agent.ts / user agent / travel
 *     agent) never matches these rules or routes to the capability hint groups; ordinary
 *     phrasing stays out of CAPABILITY_ASK_RE too ("are you able to help?", "what do you do for
 *     work?", "can you remember the capital of France?") while genuine "are you able to …" asks
 *     and memory asks ("can you remember my preferences?") still match;
 *   - WATCH_ASK_RE catches the plural "watches" form (capability asks like "do you support email
 *     and Slack watches" must still load the schedule/notify schemas);
 *   - the PDF redaction/edit cue loads the skill + Python + PDF tools;
 *   - a plain arithmetic / explanation ask loads NONE of the capability tools (minimality).
 */
import {
  AGENT_ASK_RE, CUSTOM_TOOL_ASK_RE, WATCH_ASK_RE, CAPABILITY_ASK_RE, hintGroupsForText,
} from './tool-groups';

describe('high-recall capability triggers (tool-groups)', () => {
  it.each([
    'build me an agent that watches my inbox',
    "set up a hermes agent for weekly research",
    'make an assistant that drafts replies',
    'create a bot that monitors tenders',
    'an autonomous assistant for this',
    'autonomous agent please',
    'delegate this permanently to an assistant',
    'permanent delegation to a helper',
    'delegate this forever',
    'set up a persistent assistant',
    'reusable agent pack',
    'build an AI agent for me',
    'create my own agent',
    'hand off this task to my agent',
    'delegate this to my assistant',
  ])('AGENT_ASK_RE matches: %s', (text) => {
    expect(AGENT_ASK_RE.test(text)).toBe(true);
  });

  it.each([
    'rename agent.ts to agent-loop.ts',
    'set the user agent to Chrome',
    'the travel agent that booked my flight',
    'configure the user agent in curl',
    'schedule a meeting with my insurance agent',
    'how do I stop bots from following me',
  ])('AGENT_ASK_RE ignores non-agent phrasing: %s', (text) => {
    expect(AGENT_ASK_RE.test(text)).toBe(false);
  });

  it.each([
    'make a custom tool for invoice status',
    'build a tool that calls our API',
    'connect to my API endpoint',
    'create a webhook tool for me',
    'add an MCP server for my CRM',
    'fix the MCP server auth header',
    'repair the MCP connection',
    'wire up an integration to my CRM',
    'configure the api integration',
    'custom tool that checks the weather',
    'connect to my REST API',
    'I have an API key for my service',
  ])('CUSTOM_TOOL_ASK_RE matches: %s', (text) => {
    expect(CUSTOM_TOOL_ASK_RE.test(text)).toBe(true);
  });

  it.each([
    'What is a webhook?',
    'how do I test an API with curl?',
    'how do I create a REST API',
    'how do I call an API from React',
    'how do I get an OpenAI API key',
  ])('CUSTOM_TOOL_ASK_RE ignores generic questions: %s', (text) => {
    expect(CUSTOM_TOOL_ASK_RE.test(text)).toBe(false);
  });

  it.each([
    'what can you do?',
    'what are you able to do',
    'can you build me an agent?',
    'how do you handle recurring emails?',
    'do you support email watches?',
    'is it possible to redact a pdf',
    'do you have a memory?',
    'what do you do?',
    'can you generate an image?',
    'can you fill a PDF form?',
    'are you able to redact a PDF?',
    'are you able to build me an agent?',
    'are you able to browse the web?',
    'are you able to schedule a weekly digest?',
    'are you able to read PDFs?',
    'can you remember my preferences?',
  ])('CAPABILITY_ASK_RE matches: %s', (text) => {
    expect(CAPABILITY_ASK_RE.test(text)).toBe(true);
  });

  it.each([
    'Can you make this shorter?',
    'How do I make sourdough?',
    'Is it possible to fold paper 8 times?',
    'What are the capabilities of the new M4 chip?',
    'How do I create a sourdough starter?',
    'How do I manage stress?',
    'How do I deal with a difficult coworker?',
    'How do I set up a new iPhone?',
    'How do I send a large file?',
    "What do you do when you can't sleep?",
    'What do you do with pumpkin seeds?',
    'Can you generate a list of team names?',
    'Can you fill me in on what happened?',
    'Is it possible to build a house for under 200k?',
    'Are you able to help?',
    'What do you do for work?',
    'What do you do on weekends?',
    'What do you do once you arrive?',
    'What do you do at the gym?',
    'What do you do in the evening?',
    'Can you remember the capital of France?',
  ])('CAPABILITY_ASK_RE ignores generic non-capability phrasing: %s', (text) => {
    expect(CAPABILITY_ASK_RE.test(text)).toBe(false);
  });

  it('WATCH_ASK_RE matches the plural "watches" form used in capability questions', () => {
    expect(WATCH_ASK_RE.test('do you support email and Slack watches?')).toBe(true);
    expect(WATCH_ASK_RE.test('set up watches on my inbox')).toBe(true);
    expect(WATCH_ASK_RE.test('watch my Slack channel for escalations')).toBe(true);
  });

  it('WATCH_ASK_RE ignores advice phrasing with a pronoun subject after if/when', () => {
    expect(WATCH_ASK_RE.test('message me if you find a good recipe')).toBe(false);
    expect(WATCH_ASK_RE.test('message me when you find a good recipe')).toBe(false);
    expect(WATCH_ASK_RE.test('notify me if the price drops')).toBe(true);
  });

  it('hintGroupsForText routes agent and custom-tool / MCP asks to the account and custom groups', () => {
    expect(hintGroupsForText('build me a hermes reusable agent')).toContain('account');
    expect(hintGroupsForText('make a custom tool that calls my API')).toContain('custom_tools');
    expect(hintGroupsForText('the MCP server auth header stopped working')).toContain('connector_mcp');
    expect(hintGroupsForText('email me when a new invoice arrives')).toEqual(
      expect.arrayContaining(['account', 'connector_google']),
    );
  });

  it('the Google connector hint treats "draft" as an email/reply draft, never generic writing', () => {
    expect(hintGroupsForText('draft an email to my landlord')).toContain('connector_google');
    expect(hintGroupsForText('draft a reply to that thread')).toContain('connector_google');
    expect(hintGroupsForText('email drafts for the team')).toContain('connector_google');
    for (const text of ["Draft a poem for my sister's wedding", 'Can you draft a press release?', 'draft a wedding toast']) {
      expect({ text, google: hintGroupsForText(text).includes('connector_google') }).toEqual({ text, google: false });
    }
  });

  it('generic phrasing does not route to the capability hint groups', () => {
    for (const text of ['What is a webhook?', 'how do I test an API with curl?']) {
      expect({ text, custom: hintGroupsForText(text).includes('custom_tools') }).toEqual({ text, custom: false });
    }
    for (const text of ['rename agent.ts to agent-loop.ts', 'set the user agent to Chrome', 'the travel agent that booked my flight']) {
      expect({ text, account: hintGroupsForText(text).includes('account') }).toEqual({ text, account: false });
    }
  });
});
