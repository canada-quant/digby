import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  parseProfileSseChunk,
  resolveInitialProfileSession,
  stripProfileStreamTags,
} from './profile-stream';

const PROFILE_PAGE_SRC = readFileSync(fileURLToPath(new URL('./page.tsx', import.meta.url)), 'utf8');

describe('profile-stream helpers (ticket 04343d31)', () => {
  it('parseProfileSseChunk parses split frames, CRLF, keepalive comments, complete, and error events', () => {
    const part1 = ': keepalive\r\n\r\ndata: {"type":"chunk","data":{"content":"Bonjour "}}\r\ndata: {"type":"chunk",';
    const r1 = parseProfileSseChunk(part1);
    expect(r1.events).toEqual([{ type: 'chunk', data: { content: 'Bonjour ' } }]);
    expect(r1.rest).toBe('data: {"type":"chunk",');

    const part2 = r1.rest + '"data":{"content":"Camille"}}\ndata: {"type":"complete","data":{"message":"Bonjour Camille","factsExtracted":{"name":"Camille"},"profileComplete":true}}\n';
    const r2 = parseProfileSseChunk(part2);
    expect(r2.rest).toBe('');
    expect(r2.events).toEqual([
      { type: 'chunk', data: { content: 'Camille' } },
      {
        type: 'complete',
        data: {
          message: 'Bonjour Camille',
          factsExtracted: { name: 'Camille' },
          profileComplete: true,
        },
      },
    ]);

    const r3 = parseProfileSseChunk('data: {"type":"error","data":{"message":"boom"}}\n');
    expect(r3.events).toEqual([{ type: 'error', data: { message: 'boom' } }]);
  });

  it('stripProfileStreamTags removes inline [MEMORY:...] and [PROFILE_COMPLETE] markers', () => {
    expect(
      stripProfileStreamTags('Super !\n\n[MEMORY:name=Camille]\n[MEMORY:tech_level=novice]\n[PROFILE_COMPLETE]'),
    ).toBe('Super !');
  });

  it('resolveInitialProfileSession restores persisted interview transcript ahead of static greeting', () => {
    const session = resolveInitialProfileSession({
      loadedFacts: { name: 'Camille', location: 'Montréal', occupation: 'entrepreneure', tech_level: 'débutante' },
      savedHistory: {
        mode: 'setup',
        profileComplete: true,
        updatedAt: '2026-12-23T15:30:00.000Z',
        messages: [
          { role: 'user', content: 'Français stp' },
          { role: 'assistant', content: 'Bien sûr, Camille !' },
        ],
      },
      profileKeys: ['name', 'occupation', 'location', 'tech_level', 'persona'],
      buildReturnGreeting: () => 'STATIC_GREETING',
    });
    expect(session.mode).toBe('continuation');
    expect(session.profileComplete).toBe(true);
    expect(session.messages).toHaveLength(2);
    expect(session.messages[1].content).toBe('Bien sûr, Camille !');
  });

  it('resolveInitialProfileSession enters continuation mode for returning users without saved transcript', () => {
    const session = resolveInitialProfileSession({
      loadedFacts: { occupation: 'dev', location: 'Victoria', tech_level: 'expert', response_style: 'concise' },
      savedHistory: { mode: 'setup', messages: [], profileComplete: false, updatedAt: null },
      profileKeys: ['name', 'occupation', 'location', 'tech_level', 'response_style', 'persona'],
      buildReturnGreeting: (_f, pct) => `Welcome back (${pct}%)`,
    });
    expect(session.mode).toBe('continuation');
    expect(session.messages).toEqual([{ role: 'assistant', content: 'Welcome back (67%)' }]);
  });

  it('resolveInitialProfileSession opens in idle for brand-new users', () => {
    const session = resolveInitialProfileSession({
      loadedFacts: {},
      savedHistory: null,
      profileKeys: ['name', 'occupation', 'location', 'persona'],
      buildReturnGreeting: () => 'unused',
    });
    expect(session).toEqual({ mode: 'idle', messages: [], profileComplete: false });
  });
});

describe('profile/page.tsx POST SSE contract pin (ticket 04343d31)', () => {
  it('streams via POST /profile/stream with JSON body and never uses EventSource GET URLs', () => {
    expect(PROFILE_PAGE_SRC).not.toContain('new EventSource');
    expect(PROFILE_PAGE_SRC).toContain("method: 'POST'");
    expect(PROFILE_PAGE_SRC).toContain('/profile/stream');
    expect(PROFILE_PAGE_SRC).toContain('profileApi.getHistory()');
    expect(PROFILE_PAGE_SRC).toContain('profileApi.clearHistory()');
    expect(PROFILE_PAGE_SRC).toContain('rollbackFailedSend');
  });
});
