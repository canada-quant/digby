jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/env', () => ({ env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), setEx: jest.fn(), del: jest.fn() } }));

import {
  sanitizeLeakedXmlToolName,
  repairLeakedXmlArgDelimiters,
  repairTrailingExtraClosers,
  repairSpuriousHunkKeyPrefix,
  parseToolArguments,
} from '../coding/tool-arguments';
import { resightChatIdsPatch } from '../feedback/feedback.service';

describe('open-weight XML tool-name repair & feedback re-sight chatIds refresh', () => {
  describe('sanitizeLeakedXmlToolName', () => {
    it('strips leaked </arg_key><arg_value> and </arg_value> suffixes from tool names', () => {
      expect(sanitizeLeakedXmlToolName('read_file</arg_key><arg_value>src/app.ts</arg_value>')).toBe('read_file');
      expect(sanitizeLeakedXmlToolName('run_command</arg_value>')).toBe('run_command');
      expect(sanitizeLeakedXmlToolName('read_command_placeholder</arg_key><arg_value>placeholder</arg_value>')).toBe('read_command_placeholder');
      expect(sanitizeLeakedXmlToolName('grep <arg_key>pattern</arg_key>')).toBe('grep');
      expect(sanitizeLeakedXmlToolName('search_memory</tool_call>')).toBe('search_memory');
    });

    it('leaves clean names and non-identifier garbage untouched', () => {
      expect(sanitizeLeakedXmlToolName('read_file')).toBe('read_file');
      expect(sanitizeLeakedXmlToolName('gmail_search_messages')).toBe('gmail_search_messages');
      expect(sanitizeLeakedXmlToolName('</arg_key><arg_value>x</arg_value>')).toBe('</arg_key><arg_value>x</arg_value>');
      expect(sanitizeLeakedXmlToolName('bad name with spaces</arg_key>')).toBe('bad name with spaces</arg_key>');
      expect(sanitizeLeakedXmlToolName('')).toBe('');
    });

    it('composes cleanly with XML/closer/hunk repairs in parseToolArguments', () => {
      const rawXml = '{"path</arg_key><arg_value>src/index.ts","startLine":1}';
      expect(repairLeakedXmlArgDelimiters(rawXml)).toBe('{"path":"src/index.ts","startLine":1}');
      expect(parseToolArguments(rawXml)).toMatchObject({ ok: true, args: { path: 'src/index.ts', startLine: 1 }, repaired: 'xml-arg-delimiter' });

      const rawCloser = '{"edits":[{"old_string":"a","new_string":"b"}]}]}';
      expect(repairTrailingExtraClosers(rawCloser)).toBe('{"edits":[{"old_string":"a","new_string":"b"}]}');
      expect(parseToolArguments(rawCloser)).toMatchObject({ ok: true, repaired: 'trailing-closer' });

      const rawHunk = '{"edits":[{"hunk":"old_string":"a","new_string":"b"}]}';
      expect(repairSpuriousHunkKeyPrefix(rawHunk)).toBe('{"edits":[{"old_string":"a","new_string":"b"}]}');
      expect(parseToolArguments(rawHunk)).toMatchObject({ ok: true, repaired: 'hunk-key-prefix' });
    });
  });

  describe('resightChatIdsPatch', () => {
    it('returns empty object when incoming context has no chatIds (byte-identical legacy rows)', () => {
      expect(resightChatIdsPatch({ chatIds: ['old-1'] }, { sessionId: 's1' })).toEqual({});
      expect(resightChatIdsPatch({ chatIds: ['old-1'] }, { chatIds: [] })).toEqual({});
      expect(resightChatIdsPatch({}, {})).toEqual({});
    });

    it('places freshest sighting chatIds first, dedupes, and bounds to 20', () => {
      const patch = resightChatIdsPatch(
        { chatIds: ['old-1', 'shared-2', 'old-3'] },
        { chatIds: ['new-a', 'shared-2', 'new-b'] },
      );
      expect(patch).toEqual({ chatIds: ['new-a', 'shared-2', 'new-b', 'old-1', 'old-3'] });

      const manyPrior = Array.from({ length: 25 }, (_, i) => `old-${i}`);
      const capped = resightChatIdsPatch({ chatIds: manyPrior }, { chatIds: ['fresh-1', 'fresh-2'] });
      expect(capped.chatIds).toHaveLength(20);
      expect(capped.chatIds?.slice(0, 3)).toEqual(['fresh-1', 'fresh-2', 'old-0']);
    });
  });
});
