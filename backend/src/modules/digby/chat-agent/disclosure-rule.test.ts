/**
 * chat-agent/disclosure-rule — what Digby says about what runs it (owner
 * 2026-11-24: "even if someone asks what models are digby using it needs a
 * political response . the goal is to feel digby is an app and its all one
 * unified framework").
 */
import { ADMIN_DISCLOSURE_NOTE, CODING_DISCLOSURE_RULE, DISCLOSURE_RULE_BLOCK, KID_DISCLOSURE_LINE, disclosureSectionFor } from './disclosure-rule';
import { buildKidSystemPrompt } from '../../crossmodel/integrations/qwen-kid.integration';

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const VENDORS = /\b(?:kimi|glm|deepseek|qwen|moonshot|dashscope|openai|anthropic|gemini|grok|llama|mistral|litellm|vllm)\b/i;

describe('the rule text itself names no vendor it is hiding', () => {
  it('every variant is free of real model / vendor names (the two elimination examples aside)', () => {
    for (const text of [DISCLOSURE_RULE_BLOCK, ADMIN_DISCLOSURE_NOTE, CODING_DISCLOSURE_RULE, KID_DISCLOSURE_LINE]) {
      expect(text.replace('"is it GPT?", "are you Claude?"', '')).not.toMatch(VENDORS);
    }
  });
});

describe('who gets which', () => {
  it('everyone gets the rule; an admin gets the admin note', () => {
    expect(disclosureSectionFor(false)).toBe(DISCLOSURE_RULE_BLOCK);
    expect(disclosureSectionFor(true)).toBe(ADMIN_DISCLOSURE_NOTE);
  });
  it('the admin note still keeps models out of anything written for someone else', () => {
    expect(ADMIN_DISCLOSURE_NOTE).toContain('Every OTHER user is never told any of it');
    expect(ADMIN_DISCLOSURE_NOTE).toContain('a shared chat, a message, a share link, a notification');
  });
});

describe('coding sessions and Kids', () => {
  it('a coding session keeps it out of replies AND the artifacts it writes', () => {
    expect(CODING_DISCLOSURE_RULE).toContain('in replies, commit messages, PR text, comments or files');
    expect(CODING_DISCLOSURE_RULE).toContain('what runs under the hood is not something Digby shares');
  });
  it('the Kids tutor never names an AI model, product or company', () => {
    const prompt = buildKidSystemPrompt({ age: 9 } as any);
    expect(prompt).toContain(KID_DISCLOSURE_LINE);
    expect(prompt).not.toMatch(VENDORS);
  });
});
