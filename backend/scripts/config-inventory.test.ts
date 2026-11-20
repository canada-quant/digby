/**
 * Config-surface ratchet (roadmap SEC-10, 2026-11-20).
 *
 * Runs backend/scripts/config-inventory.mjs (a plain Node ES module, so it runs as a child process) in --check mode
 * over the real repo: CI fails when the backend starts reading an env var that is documented nowhere (an env
 * example, a docs/*.md table, a compose file or the chart) and is not on the allowlist of today's undocumented set,
 * when an allowlisted name has since been documented or is no longer read (the list only shrinks), or when
 * docs/CONFIG_INVENTORY.md no longer matches the code. Then it proves the scan and the ratchet on a fixture tree.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';

const SCRIPT = join(__dirname, 'config-inventory.mjs');
const run = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 180_000 });

describe('config inventory ratchet (SEC-10)', () => {
  // The generated docs/CONFIG_INVENTORY.md is deliberately NOT gated here (#142): it lists every reader file and
  // scan counts, so a PR green on its own branch would turn main red once another PR touching env reads merged.
  it('the repo passes --check: no new undocumented env read, no stale allowlist line', () => {
    const r = run(['--check']);
    // On failure the script names each problem and its fix (document the setting, drop the line, or --write).
    if (r.status !== 0) throw new Error(`config-inventory --check failed:\n${r.stdout}\n${r.stderr}`);
    expect(r.stdout).toContain('config inventory OK.');
  }, 180_000);

  describe('on a fixture tree', () => {
    let root: string;
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    const ALLOWLIST = 'backend/scripts/config-inventory.allowlist.txt';

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'config-inventory-'));
      write('backend/src/app.ts', [
        "const flag = (name: string): boolean => process.env[name] === '1';",
        "export const KILL_ENV = 'CONST_NAMED_DISABLED';",
        'export function settings(env: NodeJS.ProcessEnv = process.env) {',
        '  process.env.WRITTEN_ONLY = "x"; // a write, never a read',
        "  return [process.env.DOCUMENTED_ONE, env.ALIAS_READ, flag('HELPER_READ'), process.env[KILL_ENV], process.env.NEW_THING];",
        '}',
        '',
      ].join('\n'));
      write('backend/src/app.test.ts', 'process.env.ONLY_IN_A_TEST;\n');
      write('selfhost.env.example', 'DOCUMENTED_ONE=\n');
      write('docs/SETTINGS.md', '| `ALIAS_READ` | a docs table row documents it |\n');
      write('docker-compose.selfhost.yml', 'services:\n  backend:\n    environment:\n      - HELPER_READ=${HELPER_READ:-}\n      - CONST_NAMED_DISABLED=${CONST_NAMED_DISABLED:-}\n');
      write(ALLOWLIST, '# fixture\n');
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('finds every read form (direct, aliased, helper, const-named) and ignores writes and test files', () => {
      const r = run(['--root', root, '--json']);
      expect(r.status).toBe(0);
      const inv = JSON.parse(r.stdout);
      const names = inv.vars.map((v: { name: string }) => v.name);
      expect(names).toEqual(['ALIAS_READ', 'CONST_NAMED_DISABLED', 'DOCUMENTED_ONE', 'HELPER_READ', 'NEW_THING']);
      const byName = Object.fromEntries(inv.vars.map((v: { name: string }) => [v.name, v]));
      expect(byName.DOCUMENTED_ONE.documented).toEqual(['env example']);
      expect(byName.ALIAS_READ.documented).toEqual(['docs']);
      expect(byName.HELPER_READ.documented).toEqual(['compose']);
      expect(byName.CONST_NAMED_DISABLED.switch).toBe(true);
      expect(byName.NEW_THING.documented).toEqual([]);
    });

    it('a NEW undocumented read fails --check by name; documenting it makes --check pass', () => {
      expect(run(['--root', root, '--write']).status).toBe(0); // the inventory doc itself is current
      const failing = run(['--root', root, '--check']);
      expect(failing.status).toBe(1);
      expect(failing.stdout).toContain('NEW undocumented env read NEW_THING');
      write('selfhost.env.example', 'DOCUMENTED_ONE=\nNEW_THING=\n');
      expect(run(['--root', root, '--write']).status).toBe(0);
      const passing = run(['--root', root, '--check']);
      expect(passing.stdout).toContain('config inventory OK.');
      expect(passing.status).toBe(0);
    });

    it('the allowlist only shrinks: a documented or no-longer-read line fails; --write-allowlist writes today\'s set', () => {
      write(ALLOWLIST, '# fixture\nNEW_THING\nDOCUMENTED_ONE\nGONE_SETTING\n');
      run(['--root', root, '--write']);
      const r = run(['--root', root, '--check']);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('DOCUMENTED_ONE is documented now');
      expect(r.stdout).toContain('GONE_SETTING is no longer read');
      expect(r.stdout).not.toContain('NEW undocumented env read NEW_THING');
      run(['--root', root, '--write-allowlist']);
      expect(readFileSync(join(root, ALLOWLIST), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(['NEW_THING']);
      expect(run(['--root', root, '--check']).status).toBe(0);
    });

    it('a stale docs/CONFIG_INVENTORY.md fails --check-doc but not the CI --check', () => {
      write(ALLOWLIST, '# fixture\nNEW_THING\n');
      run(['--root', root, '--write']);
      expect(run(['--root', root, '--check-doc']).status).toBe(0);
      // A new file reading an already-documented setting changes the report (reader list, file count) but not
      // the documented surface: the CI gate must stay green, or every such PR would turn main red after merge.
      write('backend/src/more.ts', 'export const x = process.env.DOCUMENTED_ONE;\n');
      expect(run(['--root', root, '--check']).status).toBe(0);
      const r = run(['--root', root, '--check-doc']);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('docs/CONFIG_INVENTORY.md is stale');
    });
  });
});
