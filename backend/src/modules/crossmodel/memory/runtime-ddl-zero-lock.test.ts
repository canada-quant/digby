/**
 * Repo-wide zero-lock runtime DDL invariant (ported from the main product line).
 *
 * Prevents nightly `pg_dump` + runtime DDL deadlocks:
 *   1. `ddl-guard.ts` wraps every `CREATE TABLE`, `CREATE [UNIQUE] INDEX`, and
 *      `ALTER TABLE ... ADD COLUMN` inside a `DO $$` catalog pre-check
 *      (`to_regclass`, `pg_indexes`, `information_schema.columns`) +
 *      `SET LOCAL lock_timeout = '3000ms'`, taking ZERO locks once objects exist.
 *   2. `ARCHIVE_DDL` (`memory-archive.ts`) carries zero-lock guards on all 4
 *      statements (table + 3 indexes).
 *   3. Static repo scan across ALL non-test TypeScript files in `backend/src/`
 *      fails if any bare `ALTER TABLE` or non-concurrent `CREATE [UNIQUE] INDEX`
 *      appears outside a zero-lock guard (`guardCreateIndexSql` / `guardAddColumnSql`
 *      / `DO $$ ... lock_timeout`).
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  guardCreateTableSql,
  guardCreateIndexSql,
  guardAddColumnSql,
  PG_INDEX_EXISTS_SQL,
  RUNTIME_DDL_LOCK_TIMEOUT_MS,
} from './ddl-guard';

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { $executeRawUnsafe: jest.fn(), $queryRawUnsafe: jest.fn() },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { ARCHIVE_DDL } from './memory-archive';

describe('ddl-guard helpers', () => {
  it('guardCreateTableSql wraps CREATE TABLE in to_regclass check + lock_timeout', () => {
    const sql = guardCreateTableSql('digby_test', 'CREATE TABLE IF NOT EXISTS digby_test (id text PRIMARY KEY)');
    expect(sql).toContain("IF to_regclass('digby_test') IS NULL THEN");
    expect(sql).toContain(`SET LOCAL lock_timeout = '${RUNTIME_DDL_LOCK_TIMEOUT_MS}ms'`);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS digby_test (id text PRIMARY KEY);');
  });

  it('guardCreateIndexSql wraps CREATE INDEX in pg_indexes check + lock_timeout', () => {
    const sql = guardCreateIndexSql(
      'digby_test',
      'digby_test_idx',
      'CREATE INDEX IF NOT EXISTS digby_test_idx ON digby_test (id)',
    );
    expect(sql).toContain('SELECT 1 FROM pg_indexes');
    expect(sql).toContain("tablename = 'digby_test' AND indexname = 'digby_test_idx'");
    expect(sql).toContain(`SET LOCAL lock_timeout = '${RUNTIME_DDL_LOCK_TIMEOUT_MS}ms'`);
  });

  it('guardAddColumnSql wraps ALTER TABLE in information_schema.columns check + lock_timeout', () => {
    const sql = guardAddColumnSql(
      'digby_memory',
      'last_hit_at',
      'ALTER TABLE digby_memory ADD COLUMN last_hit_at timestamptz',
    );
    expect(sql).toContain('SELECT 1 FROM information_schema.columns');
    expect(sql).toContain("table_name = 'digby_memory' AND column_name = 'last_hit_at'");
    expect(sql).toContain(`SET LOCAL lock_timeout = '${RUNTIME_DDL_LOCK_TIMEOUT_MS}ms'`);
  });

  it('ARCHIVE_DDL guards both table creation and all 3 indexes with lock_timeout', () => {
    expect(ARCHIVE_DDL).toHaveLength(4);
    expect(ARCHIVE_DDL[0]).toContain("IF to_regclass('digby_memory_archive') IS NULL THEN");
    expect(ARCHIVE_DDL[0]).toContain('SET LOCAL lock_timeout');
    for (const idxSql of ARCHIVE_DDL.slice(1)) {
      expect(idxSql).toContain('SELECT 1 FROM pg_indexes');
      expect(idxSql).toContain('SET LOCAL lock_timeout');
    }
    expect(PG_INDEX_EXISTS_SQL).toContain('FROM pg_indexes');
  });
});

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      walkTsFiles(full, out);
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.includes('testkit')
    ) {
      out.push(full);
    }
  }
  return out;
}

describe('repo-wide static runtime-DDL zero-lock invariant (backend/src)', () => {
  const backendSrcRoot = path.resolve(__dirname, '../../..');
  const files = walkTsFiles(backendSrcRoot);

  it('finds backend/src TypeScript files to scan', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('contains zero unguarded bare ALTER TABLE or non-concurrent CREATE [UNIQUE] INDEX in runtime SQL', () => {
    const violations: string[] = [];
    const ddlLineRe = /\b(ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX(?!\s+CONCURRENTLY))\b/i;

    for (const file of files) {
      const rel = path.relative(backendSrcRoot, file);
      if (rel.endsWith('ddl-guard.ts')) continue;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
        if (!ddlLineRe.test(line)) continue;

        const windowStart = Math.max(0, i - 8);
        const windowEnd = Math.min(lines.length, i + 4);
        const ctx = lines.slice(windowStart, windowEnd).join('\n');
        const isGuarded =
          /guard(?:CreateIndex|AddColumn|GraphIndex)Sql\s*\(/.test(ctx) ||
          (/DO\s*\$\$/.test(ctx) && /SET\s+LOCAL\s+lock_timeout/i.test(ctx));

        if (!isGuarded) {
          violations.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('gates any CREATE INDEX CONCURRENTLY behind a read-only pg_indexes pre-check', () => {
    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(backendSrcRoot, file);
      if (rel.endsWith('ddl-guard.ts')) continue;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
        if (!/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(lines[i])) continue;
        const ctx = lines.slice(Math.max(0, i - 10), i + 1).join('\n');
        if (!/PG_INDEX_EXISTS_SQL|pg_indexes/.test(ctx)) {
          violations.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
