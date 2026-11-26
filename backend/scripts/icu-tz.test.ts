/**
 * Time-zone data override for the backend image (backend/icu-tz/).
 *
 * Node 20's own time-zone database stops at 2025c. From 2026-11-01 British
 * Columbia, Alberta, Manitoba and the western Northwest Territories no longer
 * change their clocks (2026e), so the server was one hour behind for every
 * user there until the image began loading the files in backend/icu-tz/.
 * Measured on production 2026-11-25 01:41Z: a visitor in Victoria was told
 * 5:41 pm when it was 6:41 pm.
 *
 * These tests run the SAME check the image build runs, on this machine's Node:
 *   - on Node 20 (CI) that exercises the override itself;
 *   - on a Node that already ships 2026e or later it exercises the path that
 *     retires the override.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const BACKEND = resolve(__dirname, '..');
const DIR = join(BACKEND, 'icu-tz');
const manifest = JSON.parse(readFileSync(join(DIR, 'manifest.json'), 'utf8')) as {
  tzdata: string;
  sha256: Record<string, string>;
  expect: Array<{ zone: string; at: string; offsetMinutes: number }>;
};

/** A child process, so ICU reads the variable at start-up the way the server does. */
function inChild(code: string, env: NodeJS.ProcessEnv, args: string[] = []): string {
  return execFileSync(process.execPath, ['-e', code, ...args], { env, encoding: 'utf8' }).trim();
}

const bareEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.ICU_TIMEZONE_FILES_DIR;
  return env;
};

const OFFSETS = `
const expect = JSON.parse(process.argv[1]);
const off = (zone, iso) => {
  const d = new Date(iso); const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d)) p[x.type] = x.value;
  return Math.round((Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - d.getTime()) / 60000);
};
process.stdout.write(JSON.stringify(expect.map(e => off(e.zone, e.at))));
`;

describe('backend/icu-tz — time-zone data newer than Node 20 ships', () => {
  const bundled = inChild('process.stdout.write(process.versions.tz)', bareEnv());
  const overrideNeeded = bundled < manifest.tzdata;

  it('the four data files match the checksums recorded in the manifest', () => {
    expect(Object.keys(manifest.sha256).sort()).toEqual(['metaZones.res', 'timezoneTypes.res', 'windowsZones.res', 'zoneinfo64.res']);
    for (const [file, sum] of Object.entries(manifest.sha256)) {
      expect(createHash('sha256').update(readFileSync(join(DIR, file))).digest('hex')).toBe(sum);
    }
  });

  it('with the override, a server reports the offsets users in the changed zones actually have', () => {
    const got = JSON.parse(inChild(OFFSETS, { ...process.env, ICU_TIMEZONE_FILES_DIR: DIR }, [JSON.stringify(manifest.expect)])) as number[];
    expect(got).toEqual(manifest.expect.map(e => e.offsetMinutes));
    // The owner-visible case: 01:41 UTC on 2026-11-25 is 6:41 pm in Victoria, not 5:41 pm.
    const victoria = inChild(
      `process.stdout.write(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date('2026-11-25T01:41:00Z')))`,
      { ...process.env, ICU_TIMEZONE_FILES_DIR: DIR },
    );
    expect(victoria.replace(/\s+/g, ' ')).toMatch(/^6:41/);
  });

  it('the manifest pins the three provinces the 2026 change moved, and a zone it did not', () => {
    const at = (zone: string) => manifest.expect.filter(e => e.zone === zone && e.at.startsWith('2026-11-25')).map(e => e.offsetMinutes);
    expect(at('America/Vancouver')).toEqual([-420]);
    expect(at('America/Edmonton')).toEqual([-360]);
    expect(at('America/Winnipeg')).toEqual([-300]);
    expect(at('America/Toronto')).toEqual([-300]);
    expect(at('America/Los_Angeles')).toEqual([-480]);
  });

  it('the build-time check passes on this Node', () => {
    const run = spawnSync(process.execPath, [join(DIR, 'verify.cjs')], { env: { ...process.env, ICU_TIMEZONE_FILES_DIR: DIR }, encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(overrideNeeded ? `time-zone data ${manifest.tzdata} is in effect` : 'override not needed');
  });

  describe('on a copy of the directory', () => {
    let copy: string;
    beforeEach(() => {
      copy = mkdtempSync(join(tmpdir(), 'icu-tz-'));
      cpSync(DIR, copy, { recursive: true });
    });
    afterEach(() => rmSync(copy, { recursive: true, force: true }));

    const verify = (args: string[] = []) =>
      spawnSync(process.execPath, [join(copy, 'verify.cjs'), ...args], { env: { ...process.env, ICU_TIMEZONE_FILES_DIR: copy }, encoding: 'utf8' });

    it('a damaged data file fails the build when the override is needed (it would otherwise be skipped silently)', () => {
      appendFileSync(join(copy, 'zoneinfo64.res'), 'x');
      const run = verify(['--prune']);
      if (overrideNeeded) {
        expect(run.status).toBe(1);
        expect(run.stderr).toContain('does not match its recorded checksum');
      } else {
        expect(run.status).toBe(0);
      }
    });

    it('a missing data file fails the build when the override is needed', () => {
      rmSync(join(copy, 'metaZones.res'));
      const run = verify(['--prune']);
      if (overrideNeeded) {
        expect(run.status).toBe(1);
        expect(run.stderr).toContain('metaZones.res is missing');
      } else {
        expect(run.status).toBe(0);
      }
    });

    it('--prune keeps the files while this Node is older, and removes them once Node ships data as new', () => {
      const run = verify(['--prune']);
      expect(run.status).toBe(0);
      const left = readdirSync(copy).filter(f => f.endsWith('.res'));
      expect(left.length).toBe(overrideNeeded ? 4 : 0);
      // Either way a server started with the variable pointing here reports the right offsets.
      const got = JSON.parse(inChild(OFFSETS, { ...process.env, ICU_TIMEZONE_FILES_DIR: copy }, [JSON.stringify(manifest.expect)])) as number[];
      expect(got).toEqual(manifest.expect.map(e => e.offsetMinutes));
    });

    it('a manifest naming an OLDER version than this Node ships retires the override instead of pinning old data', () => {
      const m = JSON.parse(readFileSync(join(copy, 'manifest.json'), 'utf8'));
      m.tzdata = '2000a';
      writeFileSync(join(copy, 'manifest.json'), JSON.stringify(m));
      const run = verify(['--prune']);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('override removed');
      expect(readdirSync(copy).filter(f => f.endsWith('.res'))).toEqual([]);
    });
  });

  describe('the image wiring (backend/Dockerfile)', () => {
    const dockerfile = readFileSync(join(BACKEND, 'Dockerfile'), 'utf8');
    const production = dockerfile.slice(dockerfile.indexOf('AS production'));
    const live = production.split('\n').filter(l => !l.trim().startsWith('#')).join('\n');

    it('the production stage copies the files, points ICU at them and runs the check — in that order', () => {
      const copy = live.indexOf('COPY icu-tz /opt/icu-tz');
      const env = live.indexOf('ENV ICU_TIMEZONE_FILES_DIR=/opt/icu-tz');
      const check = live.indexOf('RUN node /opt/icu-tz/verify.cjs --prune');
      expect(copy).toBeGreaterThan(-1);
      expect(env).toBeGreaterThan(copy);
      expect(check).toBeGreaterThan(env);
    });

    it('the data is committed, never downloaded while the image builds', () => {
      expect(live).not.toMatch(/icu-data|zoneinfo64\.res/);
      for (const file of Object.keys(manifest.sha256)) expect(existsSync(join(DIR, file))).toBe(true);
    });

    it('.dockerignore does not drop the directory from the build context', () => {
      const ignore = readFileSync(join(BACKEND, '.dockerignore'), 'utf8').split('\n').map(l => l.trim());
      expect(ignore.some(l => /^\/?icu-tz\b|\*\.res$|\*\.cjs$|\*\.json$/.test(l))).toBe(false);
    });
  });
});
