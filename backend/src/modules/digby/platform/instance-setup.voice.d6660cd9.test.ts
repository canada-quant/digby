/**
 * Voice / read-aloud state in instance-setup (ticket d6660cd9) — the row every
 * viewer gets (non-admin included) plus the top-level `voice` block, and the
 * viewer redaction that keeps admin hints out of it.
 */
import {
  computeInstanceSetup,
  redactSetupForViewer,
} from './instance-setup';
import { normalizeVoiceClientCapability } from '../voice-client-capability';

const SELFHOST = {
  DIGBY_INSTANCE: 'selfhost',
  SELFHOST_PUBLIC_URL: 'https://digby.example.test',
  COOKIE_SECURE: 'true',
  NODE_ENV: 'production',
} as NodeJS.ProcessEnv;

const voiceFeature = (setup: ReturnType<typeof computeInstanceSetup>) =>
  setup.features.find((f) => f.key === 'read_aloud');

describe('instance-setup voice/read-aloud (ticket d6660cd9)', () => {
  it('a plain viewer gets a read_aloud feature and a voice block with no TTS configured', () => {
    const setup = computeInstanceSetup(SELFHOST, {});
    const f = voiceFeature(setup);
    expect(f).toBeDefined();
    expect(f!.label).toBe('Read-aloud (text-to-speech)');
    expect(f!.group).toBe('media');
    expect(f!.state).toBe('partial'); // optional — absent TTS is not a required gap
    expect(f!.configured).toBe(false);
    expect(f!.required).toBe(false);
    expect(f!.summary).toContain('Read-aloud is unavailable');
    expect(f!.summary).not.toMatch(/DASHSCOPE|dashscope/);
    expect(f!.note).toContain('Likely cause');
    expect(setup.voice).toMatchObject({
      serverTtsAvailable: false,
      serverTtsSelfHosted: false,
      clientReported: false,
      client: null,
    });
    expect(setup.voice.likelyProblem).toContain('Read-aloud is unavailable');
  });

  it('the env fallback marks read-aloud ready when DASHSCOPE_API_KEY is present', () => {
    const setup = computeInstanceSetup({ ...SELFHOST, DASHSCOPE_API_KEY: 'k' } as NodeJS.ProcessEnv, {});
    expect(voiceFeature(setup)!.configured).toBe(true);
    expect(voiceFeature(setup)!.state).toBe('ready');
    expect(setup.voice.serverTtsAvailable).toBe(true);
    expect(setup.voice.likelyProblem).toBeNull();
  });

  it('an enrichment probe (seat override) wins over the env fallback and carries selfHosted', () => {
    const setup = computeInstanceSetup(SELFHOST, { voice: { ttsAvailable: true, ttsSelfHosted: true, client: null } });
    expect(setup.voice.serverTtsAvailable).toBe(true);
    expect(setup.voice.serverTtsSelfHosted).toBe(true);
    expect(voiceFeature(setup)!.summary).toContain('self-hosted speech');
  });

  it('carries the browser report into the feature summary, note, and voice.client', () => {
    const client = normalizeVoiceClientCapability({
      speechSynthesis: true, voiceCount: 0, localVoiceCount: 0, englishVoiceCount: 0, userActivation: true, audioContextState: 'running',
    }, new Date('2026-12-21T07:00:00.000Z'));
    const setup = computeInstanceSetup(SELFHOST, { voice: { ttsAvailable: true, ttsSelfHosted: false, client } });
    expect(setup.voice.clientReported).toBe(true);
    expect(setup.voice.client).toEqual(client);
    expect(setup.voice.likelyProblem).toMatch(/No voices are installed/);
    const f = voiceFeature(setup)!;
    expect(f.summary).toContain('Last browser report');
    expect(f.summary).toContain('0 voices reported');
    expect(f.note).toContain('No voices are installed');
  });

  it('redaction keeps the voice block + read_aloud summary for a non-admin and strips the admin hint/missing env name', () => {
    const setup = computeInstanceSetup(SELFHOST, {});
    const viewer = redactSetupForViewer(setup) as any;
    expect(viewer.voice).toEqual(setup.voice);
    const vf = viewer.features.find((f: any) => f.key === 'read_aloud');
    expect(vf).toBeDefined();
    expect(vf.summary).toContain('Read-aloud is unavailable');
    expect(vf.missing).toBeUndefined();
    expect(vf.hint).toBeUndefined();
    expect(JSON.stringify(viewer)).not.toContain('DASHSCOPE_API_KEY');
  });
});
