/**
 * CHAT-5 — the pure export/import format module. Inline fixtures, no DB.
 *
 * Pins: format detection; the ChatGPT active-branch walk (current_node → parent,
 * sibling branches excluded, hidden/system/tool/reasoning nodes skipped,
 * fallback when current_node is missing, cycle-safe, prototype-safe ids); the
 * Claude `text` and `content[]` forms; the Digby JSON round trip; attachment
 * notes; the hostile-input bounds; Markdown output.
 */

import {
  CHAT_IMPORT_MAX_CONVERSATIONS,
  CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION,
  CHAT_IMPORT_MAX_MESSAGE_CHARS,
  CHAT_IMPORT_MAX_TOTAL_MESSAGES,
  ChatImportError,
  DIGBY_CHAT_FORMAT,
  DIGBY_CHAT_VERSION,
  UNTITLED_CHAT_TITLE,
  assignMessageTimes,
  closeOpenFence,
  detectImportFormat,
  exportFilename,
  normalizeTimestamp,
  parseChatImportText,
  parseChatImportValue,
  toChatMarkdown,
  toDigbyChatDocument,
  type ExportChatInput,
} from './chat-transfer.format';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const node = (parent: string | null, children: string[], message: unknown = null) => ({ parent, children, message });
const gptMsg = (role: string, parts: unknown[], extra: Record<string, unknown> = {}) => ({
  author: { role },
  content: { content_type: 'text', parts },
  recipient: 'all',
  ...extra,
});

/** A ChatGPT conversation with an edited/regenerated branch, hidden system
 *  context, a tool round-trip and a reasoning node on the active path. */
function chatGptConversation(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Trip planning',
    create_time: 1_700_000_000.25,
    update_time: 1_700_000_900,
    current_node: 'a2',
    mapping: {
      root: node(null, ['sys']),
      sys: node('root', ['u1'], {
        author: { role: 'system' },
        content: { content_type: 'text', parts: ['You are ChatGPT'] },
        metadata: { is_visually_hidden_from_conversation: true },
      }),
      ctx: node('sys', [], {
        author: { role: 'user' },
        content: { content_type: 'user_editable_context', user_profile: 'secret profile' },
      }),
      u1: node('sys', ['a1-old', 'a1'], gptMsg('user', ['Plan a trip to Lisbon'], { create_time: 1_700_000_001 })),
      // The regenerated-away answer: a sibling branch that must NOT be imported.
      'a1-old': node('u1', ['u-old'], gptMsg('assistant', ['OLD BRANCH answer'])),
      'u-old': node('a1-old', [], gptMsg('user', ['OLD BRANCH follow-up'])),
      a1: node('u1', ['u2'], gptMsg('assistant', ['Here is a plan:\n\n```\nday 1: Alfama\n```'], { create_time: 1_700_000_002 })),
      u2: node('a1', ['a-pre'], {
        author: { role: 'user' },
        create_time: 1_700_000_003,
        content: {
          content_type: 'multimodal_text',
          parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://abc' }, 'What is this place?'],
        },
        metadata: { attachments: [{ id: 'file-abc', name: 'photo.png' }] },
      }),
      'a-pre': node('u2', ['tool-call'], gptMsg('assistant', ['Let me check.'], { create_time: 1_700_000_004 })),
      'tool-call': node('a-pre', ['tool-out'], {
        author: { role: 'assistant' },
        recipient: 'python',
        content: { content_type: 'code', language: 'python', text: 'print(1)' },
      }),
      'tool-out': node('tool-call', ['thought'], {
        author: { role: 'tool', name: 'python' },
        content: { content_type: 'execution_output', text: '1' },
      }),
      thought: node('tool-out', ['a2'], {
        author: { role: 'assistant' },
        recipient: 'all',
        content: { content_type: 'thoughts', thoughts: [{ summary: 'thinking', content: 'hidden' }] },
      }),
      a2: node('thought', [], gptMsg('assistant', ['That is the Belém Tower.'], { create_time: 1_700_000_005 })),
    },
    ...overrides,
  };
}

function claudeExport() {
  return [
    {
      uuid: 'conv-1',
      name: 'Recipe ideas',
      created_at: '2024-05-01T10:00:00.000Z',
      updated_at: '2024-05-01T10:05:00.000Z',
      chat_messages: [
        {
          uuid: 'm1',
          sender: 'human',
          // `text` form (content[] empty) + attachments and files.
          text: 'Give me a pasta recipe',
          content: [],
          created_at: '2024-05-01T10:00:01.000Z',
          attachments: [{ file_name: 'pantry.txt', extracted_content: 'eggs, cheese' }],
          files: [{ file_name: 'fridge.jpg' }],
        },
        {
          uuid: 'm2',
          sender: 'assistant',
          // `content[]` form — its text blocks win over the flattened `text`.
          text: 'FLATTENED TEXT SHOULD NOT BE USED',
          content: [
            { type: 'thinking', thinking: 'hidden reasoning' },
            { type: 'text', text: 'Carbonara:\n\n```\nboil pasta\n```' },
            { type: 'tool_use', name: 'web_search', input: { q: 'carbonara' } },
            { type: 'tool_result', content: [{ type: 'text', text: 'results' }] },
          ],
          created_at: '2024-05-01T10:00:02.000Z',
        },
        { uuid: 'm3', sender: 'system', text: 'not a turn' },
      ],
    },
    // No messages at all → skipped, not an error.
    { uuid: 'conv-2', name: 'Empty', created_at: '2024-05-02T00:00:00Z', chat_messages: [] },
  ];
}

const digbyChat = (): ExportChatInput => ({
  title: 'Refactor plan',
  createdAt: new Date('2026-11-01T09:00:00.000Z'),
  updatedAt: new Date('2026-11-02T09:00:00.000Z'),
  messages: [
    {
      role: 'user',
      content: 'Can you refactor this?\n\n```ts\nconst a = 1;\n```',
      createdAt: new Date('2026-11-01T09:00:01.000Z'),
      metadata: { attachments: [{ filename: 'diagram.png', type: 'image', uploadId: 'up-1' }] },
    },
    {
      role: 'assistant',
      content: '## Plan\n\n1. Extract\n2. Test\n\n```ts\nexport const a = 1;\n```',
      createdAt: new Date('2026-11-01T09:00:05.000Z'),
      metadata: { models: {}, summary: 'x' },
    },
    { role: 'system', content: 'internal row', createdAt: new Date('2026-11-01T09:00:06.000Z') },
  ],
});

const expectImportError = (fn: () => unknown, re: RegExp) => {
  let caught: unknown;
  try { fn(); } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(ChatImportError);
  expect((caught as ChatImportError).statusCode).toBe(400);
  expect((caught as Error).message).toMatch(re);
};

// ── Detection ─────────────────────────────────────────────────────────────────

describe('detectImportFormat', () => {
  it('recognizes each format by shape', () => {
    expect(detectImportFormat({ format: DIGBY_CHAT_FORMAT, version: 1, chat: {} })).toBe('digby');
    expect(detectImportFormat([{ format: DIGBY_CHAT_FORMAT }])).toBe('digby');
    expect(detectImportFormat([chatGptConversation()])).toBe('chatgpt');
    expect(detectImportFormat(chatGptConversation())).toBe('chatgpt');
    expect(detectImportFormat(claudeExport())).toBe('claude');
    expect(detectImportFormat(claudeExport()[0])).toBe('claude');
  });

  it('tolerates a few malformed leaders, and says null for anything else', () => {
    expect(detectImportFormat([null, 3, 'x', chatGptConversation()])).toBe('chatgpt');
    expect(detectImportFormat([{ title: 'no mapping' }])).toBeNull();
    expect(detectImportFormat({ hello: 'world' })).toBeNull();
    expect(detectImportFormat([])).toBeNull();
    expect(detectImportFormat('text')).toBeNull();
    expect(detectImportFormat(null)).toBeNull();
    // A declared-but-foreign format string is not Digby.
    expect(detectImportFormat({ format: 'other-chat', version: 1 })).toBeNull();
  });
});

// ── ChatGPT ───────────────────────────────────────────────────────────────────

describe('ChatGPT conversations.json', () => {
  it('imports ONLY the active branch (current_node → parent), visible user/assistant text only', () => {
    const r = parseChatImportValue([chatGptConversation()]);
    expect(r.format).toBe('chatgpt');
    expect(r.conversations).toHaveLength(1);
    const conv = r.conversations[0];
    expect(conv.title).toBe('Trip planning');
    expect(conv.createdAt).toBe(new Date(1_700_000_000_250).toISOString());
    expect(conv.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(conv.messages[0]).toEqual({ role: 'user', content: 'Plan a trip to Lisbon', createdAt: new Date(1_700_000_001_000).toISOString() });
    // Code fences survive verbatim.
    expect(conv.messages[1].content).toBe('Here is a plan:\n\n```\nday 1: Alfama\n```');
    // The named attachment note replaces the unnamed image-part note.
    expect(conv.messages[2].content).toBe('What is this place?\n\n[attachment not imported: photo.png]');
    // The assistant text split around the tool call folds into ONE reply; the
    // tool call, tool output and hidden reasoning never appear.
    expect(conv.messages[3].content).toBe('Let me check.\n\nThat is the Belém Tower.');
    const all = conv.messages.map((m) => m.content).join('\n');
    for (const leaked of ['OLD BRANCH', 'You are ChatGPT', 'secret profile', 'print(1)', 'hidden']) {
      expect(all).not.toContain(leaked);
    }
  });

  it('follows a different current_node to a different branch', () => {
    const r = parseChatImportValue([chatGptConversation({ current_node: 'u-old' })]);
    expect(r.conversations[0].messages.map((m) => m.content)).toEqual([
      'Plan a trip to Lisbon',
      'OLD BRANCH answer',
      'OLD BRANCH follow-up',
    ]);
  });

  it('without a usable current_node, descends from the root by the LAST child', () => {
    const r = parseChatImportValue([chatGptConversation({ current_node: 'missing-node' })]);
    const contents = r.conversations[0].messages.map((m) => m.content);
    expect(contents[1]).toBe('Here is a plan:\n\n```\nday 1: Alfama\n```');
    expect(contents.join('\n')).not.toContain('OLD BRANCH');
  });

  it('notes an unnamed image part when there is no named attachment', () => {
    const conv = {
      title: 'img',
      current_node: 'u',
      mapping: {
        u: node(null, [], {
          author: { role: 'user' },
          content: { content_type: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer' }, 'look'] },
        }),
      },
    };
    expect(parseChatImportValue([conv]).conversations[0].messages[0].content).toBe('look\n\n[image not imported]');
  });

  it('survives a parent cycle', () => {
    const conv = {
      title: 'loop',
      current_node: 'a',
      mapping: {
        a: node('b', [], gptMsg('assistant', ['answer'])),
        b: node('a', ['a'], gptMsg('user', ['question'])),
      },
    };
    const r = parseChatImportValue([conv]);
    expect(r.conversations[0].messages.map((m) => m.content)).toEqual(['question', 'answer']);
  });

  it('is prototype-safe: node ids like __proto__ / constructor are plain keys, nothing is polluted', () => {
    const text = JSON.stringify([
      {
        title: 'proto',
        current_node: '__proto__',
        mapping: {},
      },
    ]).replace('"mapping":{}', '"mapping":{"__proto__":{"parent":"constructor","children":[],"message":{"author":{"role":"user"},"content":{"content_type":"text","parts":["hi"]}}}}');
    const r = parseChatImportText(text);
    expect(r.conversations[0].messages).toEqual([{ role: 'user', content: 'hi', createdAt: null }]);
    expect(({} as any).message).toBeUndefined();
    expect(({} as any).parent).toBeUndefined();
    // A current_node naming an inherited property is not a node.
    expectImportError(() => parseChatImportValue([{ title: 'x', current_node: 'toString', mapping: {} }]), /No messages/);
  });
});

// ── Claude ────────────────────────────────────────────────────────────────────

describe('Claude conversations.json', () => {
  it('reads both the `text` and the `content[]` message forms, dropping tools/thinking/attachments with notes', () => {
    const r = parseChatImportValue(claudeExport());
    expect(r.format).toBe('claude');
    expect(r.skippedConversations).toBe(1); // the empty conversation
    expect(r.conversations).toHaveLength(1);
    const conv = r.conversations[0];
    expect(conv.title).toBe('Recipe ideas');
    expect(conv.createdAt).toBe('2024-05-01T10:00:00.000Z');
    expect(conv.messages).toHaveLength(2); // the system row is not a turn
    expect(conv.messages[0]).toEqual({
      role: 'user',
      content: 'Give me a pasta recipe\n\n[attachment not imported: pantry.txt]\n[attachment not imported: fridge.jpg]',
      createdAt: '2024-05-01T10:00:01.000Z',
    });
    expect(conv.messages[1].role).toBe('assistant');
    expect(conv.messages[1].content).toBe(
      'Carbonara:\n\n```\nboil pasta\n```\n\n[tool use not imported: web_search]\n[tool result not imported]',
    );
    expect(conv.messages[1].content).not.toContain('FLATTENED');
    expect(conv.messages[1].content).not.toContain('hidden reasoning');
  });

  it('falls back to the untitled name', () => {
    const r = parseChatImportValue([{ name: '   ', chat_messages: [{ sender: 'human', text: 'hi' }] }]);
    expect(r.conversations[0].title).toBe(UNTITLED_CHAT_TITLE);
  });
});

// ── Digby round trip ──────────────────────────────────────────────────────────

describe('Digby JSON', () => {
  const NOW = new Date('2026-11-19T12:00:00.000Z');

  it('exports the documented v1 shape with no ids and names-only attachments', () => {
    const doc = toDigbyChatDocument(digbyChat(), NOW);
    expect(doc.format).toBe('digby-chat');
    expect(doc.version).toBe(1);
    expect(doc.exportedAt).toBe(NOW.toISOString());
    expect(doc.chat.title).toBe('Refactor plan');
    expect(doc.chat.messages).toHaveLength(2); // non user/assistant rows are not exported
    expect(doc.chat.messages[0].attachments).toEqual([{ filename: 'diagram.png', type: 'image' }]);
    expect(doc.chat.messages[1]).not.toHaveProperty('attachments');
    expect(JSON.stringify(doc)).not.toMatch(/"id"|uploadId|up-1/);
  });

  it('round-trips through JSON text back into the same conversation', () => {
    const text = JSON.stringify(toDigbyChatDocument(digbyChat(), NOW), null, 2);
    const r = parseChatImportText(text);
    expect(r.format).toBe('digby');
    expect(r.conversations).toHaveLength(1);
    const conv = r.conversations[0];
    expect(conv.title).toBe('Refactor plan');
    expect(conv.createdAt).toBe('2026-11-01T09:00:00.000Z');
    expect(conv.messages.map((m) => [m.role, m.createdAt])).toEqual([
      ['user', '2026-11-01T09:00:01.000Z'],
      ['assistant', '2026-11-01T09:00:05.000Z'],
    ]);
    // Bodies verbatim; the attachment (bytes never exported) leaves a note.
    expect(conv.messages[0].content).toBe('Can you refactor this?\n\n```ts\nconst a = 1;\n```\n\n[attachment not imported: diagram.png]');
    expect(conv.messages[1].content).toBe(digbyChat().messages[1].content);
  });

  it('accepts an array of Digby documents and refuses an unknown version', () => {
    const doc = toDigbyChatDocument(digbyChat(), NOW);
    expect(parseChatImportValue([doc, doc]).conversations).toHaveLength(2);
    expectImportError(() => parseChatImportValue({ ...doc, version: 2 }), /version 2.*version 1/);
    expect(DIGBY_CHAT_VERSION).toBe(1);
  });
});

// ── Bounds and hostile input ──────────────────────────────────────────────────

describe('bounds and hostile input', () => {
  const claudeConv = (n: number, text = 'm') => ({
    name: 'c',
    chat_messages: Array.from({ length: n }, (_, i) => ({ sender: i % 2 ? 'assistant' : 'human', text: `${text}${i}` })),
  });

  it('rejects non-JSON, a zip archive and an unrecognized shape with a clear 400', () => {
    expectImportError(() => parseChatImportText('# not json'), /not valid JSON/);
    expectImportError(() => parseChatImportText('PK\u0003\u0004binary'), /\.zip archive/);
    expectImportError(() => parseChatImportText('{"hello":"world"}'), /Unrecognized file/);
    expectImportError(() => parseChatImportText('[]'), /Unrecognized file/);
    expectImportError(() => parseChatImportText('[{"mapping":{}}]'), /No messages/);
  });

  it('strips a UTF-8 BOM', () => {
    const r = parseChatImportText(`\uFEFF${JSON.stringify([claudeConv(1)])}`);
    expect(r.conversations[0].messages[0].content).toBe('m0');
  });

  it(`refuses more than ${CHAT_IMPORT_MAX_CONVERSATIONS} conversations instead of half-importing`, () => {
    const many = Array.from({ length: CHAT_IMPORT_MAX_CONVERSATIONS + 1 }, () => claudeConv(1));
    expectImportError(() => parseChatImportValue(many), new RegExp(`${CHAT_IMPORT_MAX_CONVERSATIONS + 1} conversations.*at most ${CHAT_IMPORT_MAX_CONVERSATIONS}`));
    expect(parseChatImportValue(many.slice(1)).conversations).toHaveLength(CHAT_IMPORT_MAX_CONVERSATIONS);
  });

  it(`keeps the first ${CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION} messages of a conversation and reports the rest`, () => {
    const r = parseChatImportValue([claudeConv(CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION + 5)]);
    expect(r.conversations[0].messages).toHaveLength(CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION);
    expect(r.conversations[0].truncatedMessages).toBe(5);
    expect(r.conversations[0].messages[0].content).toBe('m0');
  });

  it(`refuses more than ${CHAT_IMPORT_MAX_TOTAL_MESSAGES} messages in one file`, () => {
    const per = CHAT_IMPORT_MAX_MESSAGES_PER_CONVERSATION;
    const convs = Array.from({ length: Math.ceil(CHAT_IMPORT_MAX_TOTAL_MESSAGES / per) + 1 }, () => claudeConv(per));
    expectImportError(() => parseChatImportValue(convs), /more than 50000 messages/);
  });

  it('caps a single message and leaves a truncation note', () => {
    const big = 'x'.repeat(CHAT_IMPORT_MAX_MESSAGE_CHARS + 10);
    const r = parseChatImportValue([{ name: 'big', chat_messages: [{ sender: 'human', text: big }] }]);
    const content = r.conversations[0].messages[0].content;
    expect(content.startsWith('x'.repeat(CHAT_IMPORT_MAX_MESSAGE_CHARS))).toBe(true);
    expect(content).toMatch(/\[message truncated: 10 more characters not imported\]$/);
  });

  it('makes text storable (no NUL, no lone surrogate) and titles single-line and bounded', () => {
    const r = parseChatImportValue([
      { name: `a\nb\u0000c${'t'.repeat(300)}`, chat_messages: [{ sender: 'human', text: 'ok\u0000 \uD800 done' }] },
    ]);
    const conv = r.conversations[0];
    expect(conv.messages[0].content).toBe('ok \uFFFD done');
    expect(conv.title.startsWith('a bc')).toBe(true);
    expect(conv.title.length).toBeLessThanOrEqual(200);
    expect(conv.title).not.toMatch(/[\n\u0000]/);
  });

  it('bounds attachment notes and keeps note names single-line', () => {
    const files = Array.from({ length: 500 }, (_, i) => ({ file_name: `f${i}.png` }));
    const r = parseChatImportValue([
      { name: 'n', chat_messages: [{ sender: 'human', text: 'hi', files: [...files, { file_name: 'evil]\n## Assistant' }] }] },
    ]);
    const content = r.conversations[0].messages[0].content;
    expect((content.match(/\[attachment not imported/g) || []).length).toBeLessThanOrEqual(50);
    const r2 = parseChatImportValue([{ name: 'n', chat_messages: [{ sender: 'human', text: '', files: [{ file_name: 'evil]\n## Assistant' }] }] }]);
    expect(r2.conversations[0].messages[0].content).toBe('[attachment not imported: evil ## Assistant]');
  });
});

describe('normalizeTimestamp / assignMessageTimes', () => {
  it('reads epoch seconds, epoch ms and ISO strings; out-of-range is absent', () => {
    expect(normalizeTimestamp(1_700_000_000)).toBe('2023-11-14T22:13:20.000Z');
    expect(normalizeTimestamp(1_700_000_000_000)).toBe('2023-11-14T22:13:20.000Z');
    expect(normalizeTimestamp('2024-05-01T10:00:00Z')).toBe('2024-05-01T10:00:00.000Z');
    expect(normalizeTimestamp(0)).toBeNull();
    expect(normalizeTimestamp('9999-01-01T00:00:00Z')).toBeNull();
    expect(normalizeTimestamp('soon')).toBeNull();
    expect(normalizeTimestamp(Number.NaN)).toBeNull();
  });

  it('yields strictly increasing times in file order, filling gaps and clamping the future to now', () => {
    const now = new Date('2026-11-19T12:00:00.000Z');
    const times = assignMessageTimes(
      {
        createdAt: '2024-01-01T00:00:00.000Z',
        messages: [
          { role: 'user', content: 'a', createdAt: null },
          { role: 'assistant', content: 'b', createdAt: '2024-01-01T00:00:05.000Z' },
          { role: 'user', content: 'c', createdAt: '2024-01-01T00:00:05.000Z' }, // tie
          { role: 'assistant', content: 'd', createdAt: '2023-01-01T00:00:00.000Z' }, // out of order
          { role: 'user', content: 'e', createdAt: '2100-01-01T00:00:00.000Z' }, // future
        ],
      },
      now,
    ).map((d) => d.toISOString());
    expect(times).toEqual([
      '2024-01-01T00:00:00.000Z',
      '2024-01-01T00:00:05.000Z',
      '2024-01-01T00:00:05.001Z',
      '2024-01-01T00:00:05.002Z',
      '2026-11-19T12:00:00.000Z',
    ]);
    // No timestamps anywhere → now, now+1ms, …
    expect(assignMessageTimes({ createdAt: null, messages: [{ role: 'user', content: 'x', createdAt: null }, { role: 'assistant', content: 'y', createdAt: null }] }, now)
      .map((d) => d.getTime() - now.getTime())).toEqual([0, 1]);
  });
});

// ── Markdown ──────────────────────────────────────────────────────────────────

describe('toChatMarkdown', () => {
  const NOW = new Date('2026-11-19T12:00:00.000Z');

  it('renders title, timestamps and ## User / ## Assistant turns with code blocks verbatim', () => {
    const md = toChatMarkdown(digbyChat(), NOW);
    expect(md.startsWith('# Refactor plan\n')).toBe(true);
    expect(md).toContain('- Created: 2026-11-01 09:00 UTC');
    expect(md).toContain('- Updated: 2026-11-02 09:00 UTC');
    expect(md).toContain('- Exported from Digby: 2026-11-19 12:00 UTC');
    const userAt = md.indexOf('## User');
    const assistantAt = md.indexOf('## Assistant');
    expect(userAt).toBeGreaterThan(0);
    expect(assistantAt).toBeGreaterThan(userAt);
    expect(md).toContain('_2026-11-01 09:00 UTC_');
    expect(md).toContain('```ts\nconst a = 1;\n```');
    expect(md).toContain('```ts\nexport const a = 1;\n```');
    // A heading INSIDE a message body stays part of that body (no extra turn).
    expect(md).toContain('## Plan\n\n1. Extract');
    expect(md).toContain('_Attachments: diagram.png_');
    expect(md).not.toContain('internal row');
    expect((md.match(/^## (User|Assistant)$/gm) || [])).toEqual(['## User', '## Assistant']);
    expect(md.endsWith('\n')).toBe(true);
  });

  it('closes a fence a message left open so the next turn is not swallowed', () => {
    expect(closeOpenFence('```js\nconst x = 1;')).toBe('```js\nconst x = 1;\n```');
    expect(closeOpenFence('```\na\n```')).toBe('```\na\n```');
    expect(closeOpenFence('~~~~\n```\nstill code')).toBe('~~~~\n```\nstill code\n~~~~');
    const md = toChatMarkdown({
      title: 'open',
      createdAt: NOW,
      updatedAt: NOW,
      messages: [
        { role: 'assistant', content: '```py\nprint(1)', createdAt: NOW },
        { role: 'user', content: 'thanks', createdAt: NOW },
      ],
    }, NOW);
    expect(md).toContain('```py\nprint(1)\n```\n\n---\n\n## User');
  });

  it('builds an ASCII download filename', () => {
    expect(exportFilename('Café plans: Q4 / 2026!', 'md', NOW)).toBe('cafe-plans-q4-2026-2026-11-19.md');
    expect(exportFilename('日本語', 'json', NOW)).toBe('chat-2026-11-19.json');
  });
});
