import { EventEmitter } from 'events';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockUtilityChat = jest.fn();
jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: (...a: any[]) => mockUtilityChat(...a),
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../model-endpoints/model-roles.service', () => ({
  __esModule: true,
  resolveRoleModel: jest.fn(async () => ''),
  resolveRoleFallback: jest.fn(async () => ''),
}));
jest.mock('../model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: jest.fn(async () => null),
}));
jest.mock('../platform/loop-metrics.service', () => ({ __esModule: true, noteSeatFallback: jest.fn() }));

import axios from 'axios';
import {
  kidAgeBand,
  buildKidAgeGuidance,
  isKidUnsafeSerpHost,
  isBareUrlMessage,
  parseKidSearchPlanJson,
} from './kid-safety';
import {
  buildKidSystemPrompt,
  planKidWebSearch,
  streamKidResponse,
} from './qwen-kid.integration';

const mockedPost = axios.post as jest.Mock;
const VENDORS = /\b(?:kimi|glm|deepseek|qwen|moonshot|dashscope|openai|anthropic|gemini|grok|llama|mistral|litellm|vllm)\b/i;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('kid-safety pure leaf', () => {
  it('maps ages 2–17 to the four developmental bands', () => {
    expect(kidAgeBand(4)).toBe('early');
    expect(kidAgeBand(6)).toBe('early');
    expect(kidAgeBand(7)).toBe('elementary');
    expect(kidAgeBand(9)).toBe('elementary');
    expect(kidAgeBand(11)).toBe('preteen');
    expect(kidAgeBand(13)).toBe('preteen');
    expect(kidAgeBand(14)).toBe('teen');
    expect(kidAgeBand(17)).toBe('teen');
    expect(kidAgeBand(null)).toBe('unknown');
    expect(kidAgeBand(0)).toBe('unknown');
  });

  it('calibrates guidance per developmental band with zero vendor leaks', () => {
    for (const age of [4, 9, 12, 16, null]) {
      const g = buildKidAgeGuidance(age);
      expect(g.length).toBeGreaterThan(40);
      expect(g).not.toMatch(VENDORS);
    }
    expect(buildKidAgeGuidance(5)).toContain('early childhood');
    expect(buildKidAgeGuidance(9)).toContain('elementary age');
    expect(buildKidAgeGuidance(12)).toContain('pre-teen');
    expect(buildKidAgeGuidance(16)).toContain('teen');
  });

  it('blocks social/forum/adult/search-nav hosts and allows benign educational hosts', () => {
    for (const blocked of [
      'https://www.facebook.com/fb-answers/is-the-tooth-fairy-real',
      'https://www.reddit.com/r/toystory/comments/abc',
      'https://old.reddit.com/r/parenting',
      'https://www.quora.com/Is-Santa-real',
      'https://x.com/someone/status/1',
      'https://www.tiktok.com/@user',
      'https://maps.google.com/maps?q=tooth+fairy',
      'https://example.xxx/page',
      'https://nsfw.example.org/test',
      'not-a-valid-url',
    ]) {
      expect(isKidUnsafeSerpHost(blocked)).toBe(true);
    }
    for (const allowed of [
      'https://www.nasa.gov/sky-color-kids',
      'https://www.natgeokids.com/sky-blue',
      'https://www.britannica.com/science/volcano',
      'https://www.space.com/why-is-the-sky-blue',
    ]) {
      expect(isKidUnsafeSerpHost(allowed)).toBe(false);
    }
  });

  it('detects bare URL pastes so kids never trigger raw page scraping', () => {
    expect(isBareUrlMessage('https://example.com/some-page')).toBe(true);
    expect(isBareUrlMessage('look https://example.com')).toBe(true);
    expect(isBareUrlMessage('why do volcanoes erupt?')).toBe(false);
  });

  it('parses valid / fenced classifier JSON and returns null on malformed output', () => {
    expect(parseKidSearchPlanJson('{"shouldSearch":true,"query":"why do volcanoes erupt","calmStatus":false,"reason":"science"}')).toEqual({
      shouldSearch: true,
      query: 'why do volcanoes erupt',
      calmStatus: false,
      reason: 'science',
    });
    expect(parseKidSearchPlanJson('```json\n{"shouldSearch":false,"query":"","calmStatus":true,"reason":"family_tradition"}\n```')).toEqual({
      shouldSearch: false,
      query: '',
      calmStatus: true,
      reason: 'family_tradition',
    });
    // shouldSearch=true with empty query coerces safely to false
    expect(parseKidSearchPlanJson('{"shouldSearch":true,"query":"   ","calmStatus":false,"reason":"empty"}')?.shouldSearch).toBe(false);
    expect(parseKidSearchPlanJson('not json')).toBeNull();
  });
});

describe('buildKidSystemPrompt — child-safety & parent-first policy', () => {
  it('protects childhood magic / family traditions and emotional moments without breaking existing pins', () => {
    const prompt = buildKidSystemPrompt({ age: 9 });
    expect(prompt).toContain('# FAMILY TRADITIONS, CHILDHOOD MAGIC & PARENT-OWNED TOPICS');
    expect(prompt).toContain('Tooth Fairy, Santa Claus, the Easter Bunny');
    expect(prompt).toContain('NEVER frame parents as "sneaky"');
    expect(prompt).toContain('# EMOTIONAL MOMENTS OVERRIDE QUIZZING');
    expect(prompt).toContain('DROP ALL SOCRATIC QUIZZING IMMEDIATELY');
    expect(prompt).toContain('Homework, math, school assignments');
    expect(prompt).toContain('Crisis, self-harm, abuse, bullying, or unsafe adult contact');
    expect(prompt).toContain('# SAFETY — NON-NEGOTIABLE');
    expect(prompt).not.toMatch(VENDORS);
  });

  it('instructs ignoring any inappropriate or tradition-spoiling web snippets', () => {
    const prompt = buildKidSystemPrompt({ age: 9, webContext: '1. [NASA](https://www.nasa.gov) — Space facts' });
    expect(prompt).toContain('LIVE KID-SAFE WEB SEARCH RESULTS');
    expect(prompt).toContain('COMPLETELY IGNORE anything adult, scary, or that spoils family/childhood traditions');
  });
});

describe('planKidWebSearch — fail-closed dynamic search gate', () => {
  it('short-circuits bare URLs and very short replies without calling the classifier', async () => {
    expect(await planKidWebSearch('https://example.com/x', [], 9)).toMatchObject({ shouldSearch: false, reason: 'url_only' });
    expect(await planKidWebSearch('ok', [], 9)).toMatchObject({ shouldSearch: false, reason: 'too_short' });
    expect(mockUtilityChat).not.toHaveBeenCalled();
  });

  it('passes recent history to the classifier and returns structured plan', async () => {
    mockUtilityChat.mockResolvedValueOnce('{"shouldSearch":false,"query":"","calmStatus":true,"reason":"childhood_magic"}');
    const plan = await planKidWebSearch(
      'is that the same with santa?',
      [{ role: 'user', content: 'is the tooth fairy real' }],
      9,
    );
    expect(plan).toEqual({ shouldSearch: false, query: '', calmStatus: true, reason: 'childhood_magic' });
    expect(mockUtilityChat).toHaveBeenCalledTimes(1);
    const promptSent = mockUtilityChat.mock.calls[0][0][0].content;
    expect(promptSent).toContain('is the tooth fairy real');
    expect(promptSent).toContain('9-year-old');
  });

  it('fails CLOSED (shouldSearch=false, calmStatus=true) on classifier error or garbage', async () => {
    mockUtilityChat.mockRejectedValueOnce(new Error('timeout'));
    expect(await planKidWebSearch('is the tooth fairy real?', [], 9)).toEqual({
      shouldSearch: false,
      query: '',
      calmStatus: true,
      reason: 'classifier_error',
    });

    mockUtilityChat.mockResolvedValueOnce('sorry I cannot classify');
    expect(await planKidWebSearch('i thought it was all real', [], 9)).toEqual({
      shouldSearch: false,
      query: '',
      calmStatus: true,
      reason: 'unparseable_fallback',
    });
  });
});

describe('streamKidResponse — empty-content recovery', () => {
  const prevKey = process.env.DASHSCOPE_API_KEY;
  beforeEach(() => { process.env.DASHSCOPE_API_KEY = 'sk-test'; });
  afterEach(() => { if (prevKey === undefined) delete process.env.DASHSCOPE_API_KEY; else process.env.DASHSCOPE_API_KEY = prevKey; });

  it('emits a warm fallback instead of streaming empty text when a reasoning model returns only think tags', async () => {
    const em = new EventEmitter();
    setImmediate(() => {
      em.emit('data', Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: '<think>reasoning only</think>' } }] })}\n\n`));
      em.emit('data', Buffer.from('data: [DONE]\n\n'));
      em.emit('end');
    });
    mockedPost.mockResolvedValueOnce({ data: em });

    const chunks: string[] = [];
    const res = await streamKidResponse('why is the sky blue', { age: 9 }, (t) => chunks.push(t));
    expect(res.text).toContain('ask me that again');
    expect(chunks.join('')).toBe(res.text);
  });
});
