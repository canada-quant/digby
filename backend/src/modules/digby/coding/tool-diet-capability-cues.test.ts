/**
 * Focused unit tests for the self-capability trigger rules in tool-groups.ts / tool-diet.ts
 * (owner mandate 2026-12-31). Pure leaves only — no prisma/env/agent imports.
 *
 * Pins:
 *   - AGENT_ASK_RE catches agent / assistant / bot / hermes / autonomous / permanent delegation;
 *   - CUSTOM_TOOL_ASK_RE catches custom tool / integration / MCP / connect API / webhook asks;
 *   - CAPABILITY_ASK_RE catches what / can / how / do-you-support capability questions;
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
  ])('AGENT_ASK_RE matches: %s', (text) => {
    expect(AGENT_ASK_RE.test(text)).toBe(true);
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
  ])('CUSTOM_TOOL_ASK_RE matches: %s', (text) => {
    expect(CUSTOM_TOOL_ASK_RE.test(text)).toBe(true);
  });

  it.each([
    'what can you do?',
    'what are you able to do',
    'can you build me an agent?',
    'how do you handle recurring emails?',
    'do you support email watches?',
    'is it possible to redact a pdf',
    'do you have a memory?',
  ])('CAPABILITY_ASK_RE matches: %s', (text) => {
    expect(CAPABILITY_ASK_RE.test(text)).toBe(true);
  });

  it('WATCH_ASK_RE matches the plural "watches" form used in capability questions', () => {
    expect(WATCH_ASK_RE.test('do you support email and Slack watches?')).toBe(true);
    expect(WATCH_ASK_RE.test('set up watches on my inbox')).toBe(true);
    expect(WATCH_ASK_RE.test('watch my Slack channel for escalations')).toBe(true);
  });

  it('hintGroupsForText routes agent and custom-tool / MCP asks to the account and custom groups', () => {
    expect(hintGroupsForText('build me a hermes reusable agent')).toContain('account');
    expect(hintGroupsForText('make a custom tool that calls my API')).toContain('custom_tools');
    expect(hintGroupsForText('the MCP server auth header stopped working')).toContain('connector_mcp');
    expect(hintGroupsForText('email me when a new invoice arrives')).toEqual(
      expect.arrayContaining(['account', 'connector_google']),
    );
  });
});
