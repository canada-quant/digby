/**
 * MODEL_PROFILE=sovereign (roadmap SEC-2): the boot step strips hosted-vendor
 * keys and the egress guard refuses hosted model APIs at the transport layer —
 * so no fallback path, whatever its call site, can reach a vendor.
 */
import http from 'http';
import https from 'https';
import axios from 'axios';
import {
  applyModelProfileAtBoot,
  assertEgressAllowed,
  hostFromRequestArgs,
  HOSTED_VENDOR_KEY_ENVS,
  installSovereignEgressGuard,
  isHostedModelHost,
  isSelfHostedModelHost,
  modelProfile,
  SovereignEgressRefusedError,
} from './model-profile';

describe('modelProfile', () => {
  it('is hosted unless MODEL_PROFILE says sovereign (an upgrade changes nothing)', () => {
    expect(modelProfile({})).toBe('hosted');
    expect(modelProfile({ MODEL_PROFILE: '' })).toBe('hosted');
    expect(modelProfile({ MODEL_PROFILE: 'hosted' })).toBe('hosted');
    expect(modelProfile({ MODEL_PROFILE: 'nonsense' })).toBe('hosted');
    expect(modelProfile({ MODEL_PROFILE: 'sovereign' })).toBe('sovereign');
    expect(modelProfile({ MODEL_PROFILE: ' Sovereign ' })).toBe('sovereign');
  });
});

describe('isHostedModelHost', () => {
  it.each([
    'api.deepseek.com',
    'api.moonshot.ai',
    'api.moonshot.cn',
    'api.z.ai',
    'open.bigmodel.cn',
    'dashscope-intl.aliyuncs.com',
    'DASHSCOPE.ALIYUNCS.COM:443',
    'api.typesafe.ai',
    'api.openai.com',
    'api.anthropic.com',
    'generativelanguage.googleapis.com',
    'us-central1-aiplatform.googleapis.com',
    'api.x.ai',
    'openrouter.ai',
    'api.moonshot.ai.', // trailing dot
    'api.kimi.com',
    'open.bigmodel.cn',
    'api.deepseek.ai',
    'myres.cognitiveservices.azure.com',
    'models.inference.ai.azure.com',
    'bedrock-runtime.ca-central-1.amazonaws.com',
    'router.huggingface.co',
    'api.replicate.com',
    'api.deepinfra.com',
    'integrate.api.nvidia.com',
    'api.elevenlabs.io',
    'api.deepgram.com',
  ])('%s is a hosted model API', host => {
    expect(isHostedModelHost(host)).toBe(true);
  });

  it.each([
    'vllm',
    'vllm.internal:8000',
    'localhost',
    '127.0.0.1',
    'github.com',
    'api.github.com',
    'gmail.googleapis.com',
    'www.googleapis.com',
    'notdeepseek.com',
    'deepseek.com.example.org',
    'box.ai',
    '[::1]',
    '::1',
    'fe80::1',
    's3.ca-central-1.amazonaws.com',
    'huggingface.co',
    '',
  ])('%s is NOT a hosted model API', host => {
    expect(isHostedModelHost(host)).toBe(false);
  });
});

describe('assertEgressAllowed', () => {
  it('only refuses in the sovereign profile', () => {
    expect(() => assertEgressAllowed('api.deepseek.com', {})).not.toThrow();
    expect(() => assertEgressAllowed('api.deepseek.com', { MODEL_PROFILE: 'sovereign' })).toThrow(SovereignEgressRefusedError);
  });

  it('never refuses a non-model host', () => {
    expect(() => assertEgressAllowed('api.github.com', { MODEL_PROFILE: 'sovereign' })).not.toThrow();
    expect(() => assertEgressAllowed('vllm:8000', { MODEL_PROFILE: 'sovereign' })).not.toThrow();
  });

  it('honours SOVEREIGN_EGRESS_ALLOW_HOSTS for an explicitly allowed host only', () => {
    const env = { MODEL_PROFILE: 'sovereign', SOVEREIGN_EGRESS_ALLOW_HOSTS: ' API.OpenAI.com , other.example ' };
    expect(() => assertEgressAllowed('api.openai.com', env)).not.toThrow();
    expect(() => assertEgressAllowed('api.deepseek.com', env)).toThrow(SovereignEgressRefusedError);
  });

  it('carries a machine-readable code and names the host and the fix', () => {
    try {
      assertEgressAllowed('api.deepseek.com', { MODEL_PROFILE: 'sovereign' });
      throw new Error('expected a refusal');
    } catch (err: any) {
      expect(err.code).toBe('SOVEREIGN_EGRESS_REFUSED');
      expect(err.host).toBe('api.deepseek.com');
      expect(err.message).toContain('SOVEREIGN_EGRESS_ALLOW_HOSTS');
    }
  });
});

describe('isSelfHostedModelHost (ghost-mode speech)', () => {
  it('a host that is not a hosted model API is self-hosted, on every profile', () => {
    expect(isSelfHostedModelHost('stt.internal:8000', {})).toBe(true);
    expect(isSelfHostedModelHost('10.0.0.5', { MODEL_PROFILE: 'sovereign' })).toBe(true);
  });

  it('a hosted model API is not, unless SOVEREIGN_EGRESS_ALLOW_HOSTS lists it (the guard\'s exception)', () => {
    expect(isSelfHostedModelHost('dashscope-intl.aliyuncs.com', {})).toBe(false);
    expect(isSelfHostedModelHost('api.openai.com', { SOVEREIGN_EGRESS_ALLOW_HOSTS: 'other.example' })).toBe(false);
    expect(isSelfHostedModelHost('API.OpenAI.com:443', { SOVEREIGN_EGRESS_ALLOW_HOSTS: ' api.openai.com ' })).toBe(true);
  });

  it('an empty host is never self-hosted (fail closed)', () => {
    expect(isSelfHostedModelHost('', {})).toBe(false);
    expect(isSelfHostedModelHost('  ', {})).toBe(false);
  });
});

describe('hostFromRequestArgs', () => {
  it('reads every http.request overload', () => {
    expect(hostFromRequestArgs(['https://api.deepseek.com/v1/x'])).toBe('api.deepseek.com');
    expect(hostFromRequestArgs([new URL('https://api.z.ai/api')])).toBe('api.z.ai');
    expect(hostFromRequestArgs([{ hostname: 'api.moonshot.ai', path: '/v1' }])).toBe('api.moonshot.ai');
    expect(hostFromRequestArgs([{ host: 'dashscope.aliyuncs.com:443' }])).toBe('dashscope.aliyuncs.com:443');
    expect(hostFromRequestArgs(['https://api.openai.com/v1', { method: 'POST' }])).toBe('api.openai.com');
  });
});

describe('applyModelProfileAtBoot', () => {
  const allKeys = () => Object.fromEntries(HOSTED_VENDOR_KEY_ENVS.map(k => [k, `secret-${k}`]));

  it('hosted: leaves every key in place and installs nothing', () => {
    const env: NodeJS.ProcessEnv = { ...allKeys() };
    const r = applyModelProfileAtBoot(env, () => undefined);
    expect(r).toEqual({ profile: 'hosted', strippedKeys: [], guardInstalled: false });
    for (const k of HOSTED_VENDOR_KEY_ENVS) expect(env[k]).toBe(`secret-${k}`);
  });

  it('sovereign: removes every hosted vendor key and logs names, never values', () => {
    const env: NodeJS.ProcessEnv = { MODEL_PROFILE: 'sovereign', ...allKeys(), GITHUB_TOKEN: 'keep-me', SOVEREIGN_API_KEY: 'keep-too' };
    const lines: string[] = [];
    const r = applyModelProfileAtBoot(env, l => lines.push(l));
    expect(r.profile).toBe('sovereign');
    expect(r.guardInstalled).toBe(true);
    expect(r.strippedKeys.sort()).toEqual([...HOSTED_VENDOR_KEY_ENVS].sort());
    for (const k of HOSTED_VENDOR_KEY_ENVS) expect(env[k]).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBe('keep-me');
    expect(env.SOVEREIGN_API_KEY).toBe('keep-too');
    const logged = lines.join('\n');
    expect(logged).toContain('DEEPSEEK_API_KEY');
    expect(logged).not.toContain('secret-');
  });
});

describe('the installed egress guard (real http/https/axios/fetch)', () => {
  const saved = process.env.MODEL_PROFILE;
  beforeAll(() => installSovereignEgressGuard());
  afterEach(() => {
    if (saved === undefined) delete process.env.MODEL_PROFILE; else process.env.MODEL_PROFILE = saved;
  });

  it('is idempotent', () => {
    const before = https.request;
    installSovereignEgressGuard();
    expect(https.request).toBe(before);
  });

  it('sovereign: https.request / https.get / http.request to a vendor throw before any socket opens', () => {
    process.env.MODEL_PROFILE = 'sovereign';
    expect(() => https.request('https://api.deepseek.com/v1/chat/completions')).toThrow(SovereignEgressRefusedError);
    expect(() => https.get({ hostname: 'dashscope-intl.aliyuncs.com', path: '/' })).toThrow(SovereignEgressRefusedError);
    expect(() => http.request({ host: 'api.moonshot.ai', port: 80 })).toThrow(SovereignEgressRefusedError);
  });

  it('sovereign: axios (the client every built-in leg uses) rejects with the refusal code', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    await expect(
      axios.post('https://api.moonshot.ai/v1/chat/completions', { model: 'kimi-k3', messages: [] }, { timeout: 2000 }),
    ).rejects.toMatchObject({ code: 'SOVEREIGN_EGRESS_REFUSED' });
  });

  it('sovereign: global fetch rejects with the refusal code', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    await expect(fetch('https://api.openai.com/v1/models')).rejects.toMatchObject({ code: 'SOVEREIGN_EGRESS_REFUSED' });
  });

  it('sovereign: a local, non-vendor destination still goes through', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    const server = http.createServer((_req, res) => { res.end('ok'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as any;
    try {
      const r = await axios.get(`http://127.0.0.1:${port}/`);
      expect(r.data).toBe('ok');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('hosted: the installed guard is inert', () => {
    delete process.env.MODEL_PROFILE;
    const req = https.request('https://api.deepseek.com/v1/chat/completions');
    req.on('error', () => undefined);
    req.destroy();
  });
});
