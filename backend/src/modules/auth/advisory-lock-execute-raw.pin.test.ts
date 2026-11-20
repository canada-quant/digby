/**
 * Pin: Postgres advisory locks are taken with $executeRaw, never $queryRaw.
 *
 * pg_advisory_xact_lock() / pg_advisory_lock() return `void`. Prisma 7's
 * driver-adapter client cannot deserialize a void column, so
 * `tx.$queryRaw\`SELECT pg_advisory_xact_lock(...)\`` throws at runtime
 * ("Failed to deserialize column of type 'void'"). The first self-host admin
 * registration took this path and answered 500 — found by the helm-kind run
 * (SEC-7). Unit tests with a mocked Prisma could not see it, so this pin
 * scans the source instead.
 */
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.resolve(__dirname, '..', '..');
const VOID_LOCK = /\$queryRaw(?:Unsafe)?\s*(?:`|\(\s*['"`])[^`'"]*pg_advisory(?:_xact)?_lock\s*\(/;

function* tsFiles(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* tsFiles(p);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) yield p;
  }
}

describe('advisory locks use $executeRaw (void result)', () => {
  it('no source file takes pg_advisory(_xact)_lock through $queryRaw', () => {
    const offenders: string[] = [];
    for (const f of tsFiles(SRC)) {
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      lines.forEach((l, i) => { if (VOID_LOCK.test(l)) offenders.push(`${path.relative(SRC, f)}:${i + 1}`); });
    }
    expect(offenders).toEqual([]);
  });

  it('the pattern catches the shape that broke registration', () => {
    expect(VOID_LOCK.test('await tx.$queryRaw`SELECT pg_advisory_xact_lock(${KEY}::bigint)`;')).toBe(true);
    expect(VOID_LOCK.test("await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', k);")).toBe(true);
    expect(VOID_LOCK.test('await tx.$executeRaw`SELECT pg_advisory_xact_lock(${KEY}::bigint)`;')).toBe(false);
    expect(VOID_LOCK.test("await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', k);")).toBe(false);
  });
});
