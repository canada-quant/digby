/**
 * ENG-5 — the minimal task.toml reader (toml.ts).
 */

import * as fs from 'fs';
import * as path from 'path';
import { parseToml, tomlGet, TomlError } from './toml';

const FIXTURE = path.join(__dirname, '__fixtures__', 'terminal-bench', 'hello-file', 'task.toml');

describe('parseToml — the Harbor task.toml subset', () => {
  it('reads a Terminal-Bench 2.x task.toml (tables, [[array of tables]], dotted headers, floats, booleans, empty arrays)', () => {
    const t = parseToml(fs.readFileSync(FIXTURE, 'utf8'));
    expect(t.schema_version).toBe('1.1');
    expect(t.artifacts).toEqual([]);
    expect(tomlGet(t, 'task.name')).toBe('example/hello-file');
    expect(tomlGet(t, 'task.keywords')).toEqual(['fixture', 'files']);
    expect(tomlGet(t, 'task.authors')).toEqual([{ name: 'Example Author', email: 'author@example.invalid' }]);
    expect(tomlGet(t, 'verifier.timeout_sec')).toBe(120);
    expect(tomlGet(t, 'agent.timeout_sec')).toBe(300);
    expect(tomlGet(t, 'environment.docker_image')).toBe('example.invalid/bench-fixture:hello-file');
    expect(tomlGet(t, 'environment.memory_mb')).toBe(2048);
    expect(tomlGet(t, 'environment.allow_internet')).toBe(true);
    expect(tomlGet(t, 'environment.mcp_servers')).toEqual([]);
    expect(tomlGet(t, 'environment.env')).toEqual({ FIXTURE_MODE: 'on' });
    expect(tomlGet(t, 'verifier.env')).toEqual({});
    expect(tomlGet(t, 'solution.env')).toEqual({});
    expect(tomlGet(t, 'nope.missing')).toBeUndefined();
  });

  it('reads strings (escapes, literal, multi-line), numbers, multi-line arrays with comments, inline tables and dotted keys', () => {
    const t = parseToml([
      'a = "tab\\tquote\\" \\u00e9"',
      "b = 'C:\\raw\\path'",
      'c = """',
      'line one',
      'line two"""',
      "d = '''keep \\n literal'''",
      'e = 1_000',
      'f = -2.5e1',
      'g = [',
      '  "x", # first',
      '  "y",',
      ']',
      'h = { name = "srv", transport = "sse", args = [] }',
      'i.j.k = true',
      'k = [ { n = 1 }, { n = 2 } ]',
      'l = inf',
      '',
      '[deep."quoted key"]',
      'z = 0x1f',
    ].join('\n'));
    expect(t.a).toBe('tab\tquote" é');
    expect(t.b).toBe('C:\\raw\\path');
    expect(t.c).toBe('line one\nline two');
    expect(t.d).toBe('keep \\n literal');
    expect(t.e).toBe(1000);
    expect(t.f).toBe(-25);
    expect(t.g).toEqual(['x', 'y']);
    expect(t.h).toEqual({ name: 'srv', transport: 'sse', args: [] });
    expect(tomlGet(t, 'i.j.k')).toBe(true);
    expect(t.k).toEqual([{ n: 1 }, { n: 2 }]);
    expect(t.l).toBe(Infinity);
    expect((t.deep as any)['quoted key']).toEqual({ z: 31 });
  });

  it('refuses what it does not understand — with the line number', () => {
    const bad = (src: string, re: RegExp) => {
      expect(() => parseToml(src)).toThrow(TomlError);
      expect(() => parseToml(src)).toThrow(re);
    };
    bad('a = 1\na = 2', /line 2: duplicate key "a"/);
    bad('[t]\nx = 1\n[t]\ny = 2', /line 3: table \[t\] is defined twice/);
    bad('when = 2026-01-01', /dates and times are not supported/);
    bad('a = "unterminated', /unterminated string/);
    bad('a = 1 b = 2', /one key = value per line/);
    bad('a = [1, 2', /expected "," or "\]"/);
    bad('t = { x = 1 }\n[t]\ny = 1', /defined twice|inline/);
    bad('= 3', /expected a key/);
  });
});
