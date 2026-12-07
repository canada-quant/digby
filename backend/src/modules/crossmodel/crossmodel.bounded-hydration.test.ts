/**
 * Bounded chat hydration regression suite (ported from the main product line).
 *
 * Ensures GET /api/crossmodel/chats/:id and crossModelService.updateChat()
 * default to CHAT_TRANSCRIPT_PAGE_DEFAULT (200) rather than hydrating full
 * unbounded transcripts.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CHAT_TRANSCRIPT_PAGE_DEFAULT,
  CHAT_TRANSCRIPT_PAGE_MAX,
  getChatSchema,
} from './crossmodel.validation';

const CHAT_CONTROLLER_SRC = readFileSync(join(__dirname, 'crossmodel-controller.chat.ts'), 'utf8');
const SERVICE_SRC = readFileSync(join(__dirname, 'crossmodel.service.ts'), 'utf8');

describe('bounded chat transcript hydration', () => {
  it('sets CHAT_TRANSCRIPT_PAGE_DEFAULT equal to the validation ceiling (200)', () => {
    expect(CHAT_TRANSCRIPT_PAGE_MAX).toBe(200);
    expect(CHAT_TRANSCRIPT_PAGE_DEFAULT).toBe(CHAT_TRANSCRIPT_PAGE_MAX);
    const parsed = getChatSchema.parse({
      params: { id: '11111111-1111-4111-8111-111111111111' },
      query: { messageLimit: '200' },
    });
    expect(parsed.query.messageLimit).toBe(200);
    expect(() => getChatSchema.parse({
      params: { id: '11111111-1111-4111-8111-111111111111' },
      query: { messageLimit: '201' },
    })).toThrow();
  });

  it('defaults GET /chats/:id to CHAT_TRANSCRIPT_PAGE_DEFAULT when messageLimit is omitted', () => {
    expect(CHAT_CONTROLLER_SRC).toMatch(/messageLimit:\s*messageLimit\s*\?\?\s*CHAT_TRANSCRIPT_PAGE_DEFAULT/);
  });

  it('bounds both the auth read and return read inside updateChat', () => {
    expect(SERVICE_SRC).toMatch(/const existingChat = await this\.getChatById\(chatId, userId, required, \{ messageLimit: CHAT_TRANSCRIPT_PAGE_DEFAULT \}\);/);
    expect(SERVICE_SRC).toMatch(/return this\.getChatById\(chatId, userId, 'read', \{ messageLimit: CHAT_TRANSCRIPT_PAGE_DEFAULT \}\);/);
  });
});
