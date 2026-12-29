/**
 * Voice client capability store (ticket d6660cd9) — Redis-backed per-user
 * browser report. Pins: normalized write with TTL, re-normalized read,
 * corrupt/missing/closed degrades to null, and a failed write still returns
 * the normalized record so the route answers honestly.
 */
jest.mock('../../config/redis', () => ({
  __esModule: true,
  default: { isOpen: true, set: jest.fn(), get: jest.fn() },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

import redisClient from '../../config/redis';
import {
  VOICE_CLIENT_TTL_SECONDS,
  voiceClientKey,
  reportVoiceClientCapability,
  readVoiceClientCapability,
} from './speech-client-status';

const redis = redisClient as unknown as { isOpen: boolean; set: jest.Mock; get: jest.Mock };

describe('speech-client-status (ticket d6660cd9)', () => {
  beforeEach(() => {
    redis.isOpen = true;
    redis.set.mockReset();
    redis.get.mockReset();
  });

  it('keys the report per user and stores the normalized JSON with a 30-day TTL', async () => {
    redis.set.mockResolvedValue('OK');
    const now = new Date('2026-12-21T07:00:00.000Z');
    const record = await reportVoiceClientCapability('u1', {
      speechSynthesis: true, voiceCount: 3, localVoiceCount: 3, englishVoiceCount: 2, userActivation: true, audioContextState: 'running',
    }, now);
    expect(voiceClientKey('u1')).toBe('digby:voice:client:u1');
    expect(VOICE_CLIENT_TTL_SECONDS).toBe(60 * 60 * 24 * 30);
    expect(redis.set).toHaveBeenCalledTimes(1);
    const [key, raw, opts] = redis.set.mock.calls[0];
    expect(key).toBe('digby:voice:client:u1');
    expect(opts).toEqual({ EX: VOICE_CLIENT_TTL_SECONDS });
    expect(JSON.parse(raw)).toEqual({
      speechSynthesis: true, voiceCount: 3, localVoiceCount: 3, englishVoiceCount: 2,
      userActivation: true, audioContextState: 'running', reportedAt: '2026-12-21T07:00:00.000Z',
    });
    expect(record?.reportedAt).toBe('2026-12-21T07:00:00.000Z');
  });

  it('a failed or closed store still returns the normalized record (never throws)', async () => {
    redis.set.mockRejectedValueOnce(new Error('redis down'));
    const record = await reportVoiceClientCapability('u1', { speechSynthesis: true, voiceCount: 1 });
    expect(record?.voiceCount).toBe(1);
    redis.isOpen = false;
    const closed = await reportVoiceClientCapability('u1', { speechSynthesis: true, voiceCount: 2 });
    expect(closed?.voiceCount).toBe(2);
    expect(redis.set).toHaveBeenCalledTimes(1); // the closed store was skipped
  });

  it('reads back a stored report (re-normalized) and degrades to null on miss/corrupt/closed', async () => {
    redis.get.mockResolvedValueOnce(JSON.stringify({
      speechSynthesis: true, voiceCount: 5, localVoiceCount: 5, englishVoiceCount: 4,
      userActivation: false, audioContextState: 'suspended', reportedAt: '2026-12-20T18:00:00.000Z',
    }));
    const cap = await readVoiceClientCapability('u1');
    expect(cap).toMatchObject({ voiceCount: 5, userActivation: false, audioContextState: 'suspended', reportedAt: '2026-12-20T18:00:00.000Z' });
    expect(redis.get.mock.calls[0][0]).toBe('digby:voice:client:u1');

    redis.get.mockResolvedValueOnce(null);
    expect(await readVoiceClientCapability('u1')).toBeNull();
    redis.get.mockResolvedValueOnce('not json{');
    expect(await readVoiceClientCapability('u1')).toBeNull();
    redis.get.mockRejectedValueOnce(new Error('redis down'));
    expect(await readVoiceClientCapability('u1')).toBeNull();
    redis.isOpen = false;
    expect(await readVoiceClientCapability('u1')).toBeNull();
  });

  it('no user id means no read and no write', async () => {
    expect(await reportVoiceClientCapability('', {})).toBeNull();
    expect(await readVoiceClientCapability('')).toBeNull();
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.get).not.toHaveBeenCalled();
  });
});
