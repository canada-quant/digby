/**
 * Boot refusal on a PLACEHOLDER JWT secret in production (config/jwt-placeholder.ts).
 *
 * The example env files ship literal JWT_SECRET / JWT_REFRESH_SECRET values;
 * the Zod schema only checks min(32), which they pass, so a production
 * instance configured from an example file would sign tokens with a key
 * anyone can read.
 *
 * Pinned:
 *   1. the placeholder set covers every non-empty JWT literal in the example
 *      env files and every `:-` JWT fallback in a root compose file (read from
 *      the files, so a new or renamed placeholder cannot silently escape);
 *   2. production + a placeholder in EITHER secret ⇒ refusal naming the
 *      variable, never printing a value; development / test are untouched;
 *   3. env.ts actually exits(1) at module load on a placeholder in production
 *      and loads normally otherwise.
 */
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { PLACEHOLDER_JWT_SECRETS, placeholderJwtSecretNames, placeholderJwtSecretMessage } from './jwt-placeholder';

const REPO = join(__dirname, '..', '..', '..');
const EXAMPLE_ENV_FILES = ['.env.example', 'backend/.env.example', 'selfhost.env.example'];
// Obviously-fake stand-ins for real secrets (≥32 chars, not a placeholder).
const REAL_A = 'test-only-not-a-secret-aaaaaaaaaaaaaaaaaaaaaaaa';
const REAL_B = 'test-only-not-a-secret-bbbbbbbbbbbbbbbbbbbbbbbb';

/** Every `JWT_SECRET=` / `JWT_REFRESH_SECRET=` literal in an example env file, keyed by variable. */
function exampleLiterals(file: string): Array<{ name: string; value: string }> {
  const src = readFileSync(join(REPO, file), 'utf8');
  return [...src.matchAll(/^(JWT_(?:REFRESH_)?SECRET)=(.*)$/gm)].map((m) => ({ name: m[1], value: m[2].trim() }));
}

/** The literal placeholder an example file gives a variable. */
function exampleValue(file: string, name: string): string {
  const hit = exampleLiterals(file).find((l) => l.name === name);
  if (!hit || !hit.value) throw new Error(`${file} has no ${name} literal`);
  return hit.value;
}

describe('PLACEHOLDER_JWT_SECRETS', () => {
  it.each(EXAMPLE_ENV_FILES)('covers every non-empty JWT literal in %s (an empty one is refused by the schema)', (file) => {
    const literals = exampleLiterals(file);
    expect(literals.map((l) => l.name).sort()).toEqual(['JWT_REFRESH_SECRET', 'JWT_SECRET']);
    for (const { value } of literals) {
      if (value) expect(PLACEHOLDER_JWT_SECRETS.has(value)).toBe(true);
    }
  });

  it('the two dev example files really do ship literals (the scan is not matching nothing)', () => {
    for (const file of ['.env.example', 'backend/.env.example']) {
      expect(exampleLiterals(file).filter((l) => l.value).length).toBe(2);
    }
  });

  it('covers every `:-` JWT fallback in a root docker-compose*.yml', () => {
    const files = readdirSync(REPO).filter((f) => /^docker-compose.*\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const src = readFileSync(join(REPO, file), 'utf8');
      for (const m of src.matchAll(/\$\{JWT_(?:REFRESH_)?SECRET:-([^}]+)\}/g)) {
        expect(PLACEHOLDER_JWT_SECRETS.has(m[1].trim())).toBe(true);
      }
    }
  });
});

describe('placeholderJwtSecretNames', () => {
  const jwtPh = exampleValue('backend/.env.example', 'JWT_SECRET');
  const refreshPh = exampleValue('backend/.env.example', 'JWT_REFRESH_SECRET');

  it('production + placeholder JWT_SECRET ⇒ named', () => {
    expect(placeholderJwtSecretNames({ NODE_ENV: 'production', JWT_SECRET: jwtPh, JWT_REFRESH_SECRET: REAL_B }))
      .toEqual(['JWT_SECRET']);
  });

  it('production + placeholder JWT_REFRESH_SECRET ⇒ named', () => {
    expect(placeholderJwtSecretNames({ NODE_ENV: 'production', JWT_SECRET: REAL_A, JWT_REFRESH_SECRET: refreshPh }))
      .toEqual(['JWT_REFRESH_SECRET']);
  });

  it('production + both placeholders ⇒ both named; padding does not hide one', () => {
    expect(placeholderJwtSecretNames({ NODE_ENV: 'production', JWT_SECRET: ` ${jwtPh} `, JWT_REFRESH_SECRET: refreshPh }))
      .toEqual(['JWT_SECRET', 'JWT_REFRESH_SECRET']);
  });

  it('production + the root .env.example values ⇒ both named', () => {
    expect(placeholderJwtSecretNames({
      NODE_ENV: 'production',
      JWT_SECRET: exampleValue('.env.example', 'JWT_SECRET'),
      JWT_REFRESH_SECRET: exampleValue('.env.example', 'JWT_REFRESH_SECRET'),
    })).toEqual(['JWT_SECRET', 'JWT_REFRESH_SECRET']);
  });

  it('production + real secrets ⇒ nothing', () => {
    expect(placeholderJwtSecretNames({ NODE_ENV: 'production', JWT_SECRET: REAL_A, JWT_REFRESH_SECRET: REAL_B })).toEqual([]);
  });

  it.each(['development', 'test', undefined])('NODE_ENV=%s keeps the placeholders working (local setups use them on purpose)', (nodeEnv) => {
    expect(placeholderJwtSecretNames({ NODE_ENV: nodeEnv, JWT_SECRET: jwtPh, JWT_REFRESH_SECRET: refreshPh })).toEqual([]);
  });

  it('the refusal message names the variables and never carries a placeholder value', () => {
    const msg = placeholderJwtSecretMessage(['JWT_SECRET', 'JWT_REFRESH_SECRET']);
    expect(msg).toContain('JWT_SECRET and JWT_REFRESH_SECRET are set to the public placeholder');
    expect(msg).toContain('openssl rand -hex 32');
    for (const p of PLACEHOLDER_JWT_SECRETS) expect(msg).not.toContain(p);
  });
});

describe('env.ts boot path', () => {
  const saved = { ...process.env };
  let exitSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env = { ...saved, DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://x', JWT_SECRET: REAL_A, JWT_REFRESH_SECRET: REAL_B };
    // Keep the unrelated encryption-key boot checks out of the way.
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.XERO_CLIENT_ID;
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.MS_GRAPH_CLIENT_ID;
    delete process.env.GITHUB_OAUTH_CLIENT_ID;
    delete process.env.GITHUB_MCP_API_KEY;
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as any);
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    process.env = saved;
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  const loadEnv = () => {
    let mod: any;
    jest.isolateModules(() => {
      jest.doMock('dotenv', () => ({ __esModule: true, default: { config: () => ({}) } }));
      mod = require('./env');
    });
    return mod;
  };

  it('exits(1) in production when JWT_SECRET is an example placeholder — and logs no secret value', () => {
    const jwtPh = exampleValue('backend/.env.example', 'JWT_SECRET');
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = jwtPh;
    expect(loadEnv).toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(String(errSpy.mock.calls[0][0])).toContain('Refusing to start: JWT_SECRET is set to the public placeholder');
    const logged = errSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(logged).not.toContain(jwtPh);
    expect(logged).not.toContain(REAL_B);
  });

  it('exits(1) in production when JWT_REFRESH_SECRET is the root .env.example placeholder', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_REFRESH_SECRET = exampleValue('.env.example', 'JWT_REFRESH_SECRET');
    expect(loadEnv).toThrow('process.exit(1)');
    expect(String(errSpy.mock.calls[0][0])).toContain('Refusing to start: JWT_REFRESH_SECRET is set to the public placeholder');
  });

  it('loads normally in production with real secrets', () => {
    process.env.NODE_ENV = 'production';
    const mod = loadEnv();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mod.env.NODE_ENV).toBe('production');
  });

  it('loads normally in test with the placeholders', () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = exampleValue('backend/.env.example', 'JWT_SECRET');
    process.env.JWT_REFRESH_SECRET = exampleValue('backend/.env.example', 'JWT_REFRESH_SECRET');
    loadEnv();
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
