/**
 * CHAT-7 — the shared Read aloud state hands-free voice watches and stops.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetReadAloudBusForTests, claimAutoRead, getReadAloudOutcome, getReadAloudPhase, nextAutoReadToken,
  readAloudBegan, readAloudEnded, readAloudPlaying, readAloudText, stopReadAloud, subscribeReadAloud,
} from './read-aloud-bus';

beforeEach(() => __resetReadAloudBusForTests());

describe('read-aloud-bus', () => {
  it('tracks one session: loading → speaking → idle, and how it ended', () => {
    const seen: string[] = [];
    const unsub = subscribeReadAloud(() => seen.push(getReadAloudPhase()));
    const token = {};
    readAloudBegan(token, () => readAloudEnded(token));
    readAloudPlaying(token);
    readAloudEnded(token);
    expect(seen).toEqual(['loading', 'speaking', 'idle']);
    expect(getReadAloudOutcome()).toBe('done');
    unsub();
  });

  it('stopReadAloud runs the session’s own stop and records a requested stop', () => {
    const token = {};
    const stop = vi.fn(() => readAloudEnded(token));
    readAloudBegan(token, stop);
    readAloudPlaying(token);
    expect(stopReadAloud()).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(getReadAloudPhase()).toBe('idle');
    expect(getReadAloudOutcome()).toBe('stopped');
    expect(stopReadAloud()).toBe(false); // nothing left to stop
  });

  it('a session that ends before any audio is a failure (no TTS seat, blocked autoplay)', () => {
    const token = {};
    readAloudBegan(token, () => {});
    readAloudEnded(token);
    expect(getReadAloudOutcome()).toBe('failed');
  });

  it('a superseded session can never touch the newer one', () => {
    const older = {};
    const newer = {};
    readAloudBegan(older, () => {});
    readAloudBegan(newer, () => {});
    readAloudPlaying(older);
    expect(getReadAloudPhase()).toBe('loading');
    readAloudEnded(older);
    expect(getReadAloudPhase()).toBe('loading');
    readAloudPlaying(newer);
    expect(getReadAloudPhase()).toBe('speaking');
  });

  it('an auto-read token is claimed exactly once, across row remounts', () => {
    const t = nextAutoReadToken();
    expect(claimAutoRead(t)).toBe(true);
    expect(claimAutoRead(t)).toBe(false);
    const t2 = nextAutoReadToken();
    expect(t2).toBeGreaterThan(t);
    expect(claimAutoRead(t2)).toBe(true);
  });

  it('readAloudText speaks prose, drops code and markdown syntax', () => {
    expect(readAloudText('## Weather\n\n**Sunny** with a [breeze](https://example.test).')).toBe('Weather Sunny with a breeze.');
    expect(readAloudText('```js\nconst a = 1;\n```')).toBe('');
    expect(readAloudText('x'.repeat(5000))).toHaveLength(4096);
  });
});
