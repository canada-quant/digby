import {
  buildVoiceRewriteMessages,
  executeVoiceRewrite,
  resolveVoiceRewriteMode,
  tidyVoiceRewriteOutput,
} from './voice-rewrite';

const mockUtilityLLM = jest.fn();

jest.mock('../../utils/utility-llm', () => ({
  __esModule: true,
  utilityLLM: (...args: any[]) => mockUtilityLLM(...args),
}));

describe('voice-rewrite', () => {
  beforeEach(() => {
    mockUtilityLLM.mockReset();
  });

  it('infers rewrite mode when selectedText is present and generate mode otherwise', () => {
    expect(resolveVoiceRewriteMode({ instruction: 'make this shorter', selectedText: 'Hello world' })).toBe('rewrite');
    expect(resolveVoiceRewriteMode({ instruction: 'write an email to Sarah' })).toBe('generate');
    expect(resolveVoiceRewriteMode({ instruction: 'clean this', mode: 'cleanup' })).toBe('cleanup');
    expect(resolveVoiceRewriteMode({ instruction: 'write an email', mode: 'rewrite', selectedText: '   ' })).toBe('generate');
  });

  it('builds rewrite messages with app context, vocabulary, and selected text delimiters', () => {
    const { mode, messages } = buildVoiceRewriteMessages({
      instruction: 'make this more concise and professional',
      selectedText: 'hey man just checking in to see if u got my email about digby',
      appName: 'Mail',
      vocabulary: ['Digby', 'Kubernetes'],
      customPrompt: 'Prefer Canadian spelling.',
    });
    expect(mode).toBe('rewrite');
    expect(messages).toHaveLength(2);
    expect(messages[0].content).toContain('Active macOS app: Mail');
    expect(messages[0].content).toContain('Digby, Kubernetes');
    expect(messages[0].content).toContain('Prefer Canadian spelling.');
    expect(messages[1].content).toContain('make this more concise and professional');
    expect(messages[1].content).toContain('hey man just checking in');
  });

  it('tidies stray preambles, quotes, and non-code fences', () => {
    expect(
      tidyVoiceRewriteOutput('Here is the rewritten text:\n\n"Following up on my earlier email about Digby."', {
        original: 'hey u got my email',
        instruction: 'make it professional',
      }),
    ).toBe('Following up on my earlier email about Digby.');

    expect(
      tidyVoiceRewriteOutput('```text\nClean version\n```', {
        instruction: 'shorten this',
      }),
    ).toBe('Clean version');

    // Keeps code fences when the user asked for code
    expect(
      tidyVoiceRewriteOutput('```ts\nconst x = 1;\n```', {
        instruction: 'write a typescript snippet',
      }),
    ).toBe('```ts\nconst x = 1;\n```');
  });

  it('executes rewrite through utilityLLM with contentOnly and returns tidied text', async () => {
    mockUtilityLLM.mockResolvedValue({
      content: '"Following up on my earlier email about Digby."',
      model: 'deepseek-flash',
      tokens: 24,
    });

    const res = await executeVoiceRewrite({
      instruction: 'make this more professional',
      selectedText: 'hey u got my email about digby?',
      appName: 'Mail',
    });

    expect(res).toEqual({
      text: 'Following up on my earlier email about Digby.',
      mode: 'rewrite',
      model: 'deepseek-flash',
    });
    expect(mockUtilityLLM).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        maxTokens: 2048,
        contentOnly: true,
        timeout: 15_000,
      }),
    );
  });

  it('throws on empty instruction', async () => {
    await expect(executeVoiceRewrite({ instruction: '   ' })).rejects.toThrow('instruction is required');
  });
});
