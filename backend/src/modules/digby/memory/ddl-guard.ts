/**
 * Zero-lock runtime DDL helpers (ported from the main product line).
 *
 * PostgreSQL's `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` acquires an
 * `ACCESS EXCLUSIVE` lock BEFORE checking column existence, and non-concurrent
 * `CREATE [UNIQUE] INDEX IF NOT EXISTS` acquires a `SHARE` lock BEFORE checking
 * index existence. When a long-running reader (such as nightly `pg_dump` holding
 * `ACCESS SHARE`) overlaps a process cold boot, worker restart, or probe, bare
 * runtime DDL queues behind `pg_dump` and blocks EVERY subsequent query on that
 * table for the duration of the backup.
 *
 * Wrapping each DDL statement in a `DO $$ ... END $$` catalog check (`to_regclass`,
 * `pg_indexes`, `information_schema.columns`) takes ZERO table locks once the
 * object already exists, and bounds first-time creation with `SET LOCAL lock_timeout`.
 *
 * Pure leaf (zero runtime imports) so every memory module and keyless unit test
 * can import it safely.
 */

export const RUNTIME_DDL_LOCK_TIMEOUT_MS = 3000;

/**
 * Wrap `CREATE TABLE IF NOT EXISTS ...` in a `to_regclass` check + bounded
 * `lock_timeout`. Takes zero table/type locks once the table already exists.
 */
export function guardCreateTableSql(
  tableName: string,
  createTableSql: string,
  lockTimeoutMs: number = RUNTIME_DDL_LOCK_TIMEOUT_MS,
): string {
  const cleanSql = createTableSql.trim().replace(/;+$/, '');
  return `DO $$ BEGIN
    IF to_regclass('${tableName}') IS NULL THEN
      SET LOCAL lock_timeout = '${lockTimeoutMs}ms';
      ${cleanSql};
    END IF;
  END $$`;
}

/**
 * Wrap `CREATE [UNIQUE] INDEX IF NOT EXISTS ...` in a `pg_indexes` check +
 * bounded `lock_timeout`. Takes zero `SHARE` locks once the index exists.
 */
export function guardCreateIndexSql(
  tableName: string,
  indexName: string,
  createIndexSql: string,
  lockTimeoutMs: number = RUNTIME_DDL_LOCK_TIMEOUT_MS,
): string {
  const cleanSql = createIndexSql.trim().replace(/;+$/, '');
  return `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename = '${tableName}' AND indexname = '${indexName}'
    ) THEN
      SET LOCAL lock_timeout = '${lockTimeoutMs}ms';
      ${cleanSql};
    END IF;
  END $$`;
}

/**
 * Wrap `ALTER TABLE ... ADD COLUMN ...` in an `information_schema.columns`
 * check + bounded `lock_timeout`. Takes zero `ACCESS EXCLUSIVE` locks once the
 * column exists.
 */
export function guardAddColumnSql(
  tableName: string,
  columnName: string,
  alterSql: string,
  lockTimeoutMs: number = RUNTIME_DDL_LOCK_TIMEOUT_MS,
): string {
  const cleanSql = alterSql.trim().replace(/;+$/, '');
  return `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = '${tableName}' AND column_name = '${columnName}'
    ) THEN
      SET LOCAL lock_timeout = '${lockTimeoutMs}ms';
      ${cleanSql};
    END IF;
  END $$`;
}

/**
 * Read-only catalog probe for `CREATE INDEX CONCURRENTLY` callers:
 * `CONCURRENTLY` cannot run inside a `DO $$` transaction block, AND bare
 * `CREATE INDEX CONCURRENTLY IF NOT EXISTS` still acquires `ShareUpdateExclusiveLock`
 * before noticing an existing index. Probe `pg_indexes` first and skip entirely
 * when the index is already present.
 */
export const PG_INDEX_EXISTS_SQL = `SELECT 1 AS ok FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1 AND indexname = $2 LIMIT 1`;
