/**
 * Digby Lite in the product (roadmap SEC-5): the setup checklist says what
 * this edition leaves out (so those rows read "off", not broken), and the
 * container-backed coding surface answers 503 with why. All inert outside Lite.
 */
import { computeInstanceSetup } from '../modules/crossmodel/platform/instance-setup';
import { isDigbyLite, LITE_CODING_UNAVAILABLE, LITE_HELP, rejectInLite } from './edition';

const LITE_ENV = { DIGBY_INSTANCE: 'selfhost', DIGBY_LITE: '1', SELFHOST_PUBLIC_URL: 'http://localhost:8080', NODE_ENV: 'production', COOKIE_SECURE: 'false' } as NodeJS.ProcessEnv;
const FULL_ENV = { ...LITE_ENV, DIGBY_LITE: undefined } as NodeJS.ProcessEnv;

describe('setup checklist', () => {
  it('Lite: a "Digby Lite" row up front, and the coding sandbox reads off (not missing) even with Docker unreachable', () => {
    const setup = computeInstanceSetup(LITE_ENV, { dockerAvailable: false });
    const lite = setup.features.find((f) => f.key === 'digby_lite');
    expect(lite).toMatchObject({ group: 'instance', state: 'ready', required: false, help: LITE_HELP });
    expect(lite!.summary).toMatch(/Coding sessions.*speech-to-text.*browser service.*MCP connector/);
    const coding = setup.features.find((f) => f.key === 'coding_sandbox');
    expect(coding).toMatchObject({ state: 'off', configured: false, missing: [] });
    expect(coding!.summary).toContain('Not part of Digby Lite');
    expect(setup.summary.missingRequired).not.toContain('coding_sandbox');
  });

  it('full stack: unchanged — no Lite row, and an unreachable Docker is still "missing"', () => {
    const setup = computeInstanceSetup(FULL_ENV, { dockerAvailable: false });
    expect(setup.features.find((f) => f.key === 'digby_lite')).toBeUndefined();
    expect(setup.features.find((f) => f.key === 'coding_sandbox')).toMatchObject({ state: 'missing', missing: ['DOCKER_HOST'] });
  });
});

describe('rejectInLite', () => {
  const run = (env: string | undefined) => {
    const saved = process.env.DIGBY_LITE;
    if (env === undefined) delete process.env.DIGBY_LITE; else process.env.DIGBY_LITE = env;
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    try { rejectInLite(LITE_CODING_UNAVAILABLE)({} as any, res, next); } finally {
      if (saved === undefined) delete process.env.DIGBY_LITE; else process.env.DIGBY_LITE = saved;
    }
    return { res, next };
  };

  it('Lite: 503 with the explanation, the handler never runs', () => {
    const { res, next } = run('1');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: LITE_CODING_UNAVAILABLE, code: 'LITE_UNAVAILABLE', help: LITE_HELP });
  });

  it('full stack: passes straight through', () => {
    const { res, next } = run(undefined);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('isDigbyLite is exactly DIGBY_LITE=1', () => {
    expect(isDigbyLite({ DIGBY_LITE: '1' })).toBe(true);
    expect(isDigbyLite({ DIGBY_LITE: 'true' })).toBe(false);
    expect(isDigbyLite({})).toBe(false);
  });
});

describe('help link', () => {
  it('/help/digby-lite exists in the committed in-app help mirror', () => {
    const manifest = require('../../../frontend/content/help/manifest.json') as { docs: Array<{ slug: string; source: string }> };
    const doc = manifest.docs.find((d) => `/help/${d.slug}` === LITE_HELP);
    expect(doc?.source).toBe('docs/DIGBY_LITE.md');
  });
});
