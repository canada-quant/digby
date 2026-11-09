/**
 * Migration + rollback CONTRACT fixtures for the admin account-security
 * controls (goal 6c5459d9, todo 44de011d, 2026-11-09).
 *
 * WHAT THIS PINS, AND WHY IT IS NOT REDUNDANT WITH THE NEIGHBOURS
 * --------------------------------------------------------------
 * `src/scripts/migration-schema-parity.test.ts` already polices every
 * `ADD COLUMN` from 20261101000000 on for NAME parity with `schema.prisma`, and
 * pins the anti-edit sha256 for applied migrations. It does NOT pin any of the
 * properties below, and those are the ones the operator runbook's rollback
 * promise actually rests on:
 *
 *   1. NULLABILITY. Parity checks that `deactivatedAt` exists in the schema; it
 *      cannot see that the column is nullable in BOTH the SQL and the Prisma
 *      model. Rollback safety is exactly the nullability (see #2), so pinning
 *      only the name would pin the wrong half.
 *   2. ADDITIVE-ONLY. The one reason a rolled-back build can ignore this
 *      migration without a dump restore is that nothing is dropped, backfilled,
 *      renamed or rewritten. A future "tidy-up" that adds a DEFAULT, a
 *      `NOT NULL`, or an `UPDATE` to this file silently destroys that property
 *      while leaving every existing test green.
 *   3. THE DOC CONTRACT. `docs/SUPPORT_RUNBOOK.md` §5.5 tells an operator the
 *      rollback order and the partial-outcome behaviour. Docs drift silently;
 *      the assertions on the doc text make a doc that contradicts the code fail
 *      here instead of in front of a customer.
 *
 * Deliberately NOT duplicated here: column↔schema name parity, the migration
 * sha256 pin, and the account-security behaviour tests (those live in
 * `account-security.service.test.ts` and pin the service, not the SQL).
 *
 * Static-file pattern follows the established repo convention
 * (`loop-metrics-session-idx.f32.test.ts`, `hooks.retired-target.9df506cc.test.ts`):
 * `__dirname`-relative, no DB, no app singletons, no env. Never `process.cwd()`
 * — jest may run from `backend/`, and a cwd-relative path silently reads
 * nothing.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

/** `__dirname` is backend/src/modules/auth → three up is backend/. */
const BACKEND = join(__dirname, '..', '..', '..');
/** …and four up is the repo root. */
const REPO = join(BACKEND, '..');

const MIGRATION_DIR = '20261108220000_admin_user_security_controls';
const MIGRATION_PATH = join(BACKEND, 'prisma', 'migrations', MIGRATION_DIR, 'migration.sql');
const SCHEMA_PATH = join(BACKEND, 'prisma', 'schema.prisma');
const RUNBOOK_PATH = join(REPO, 'docs', 'SUPPORT_RUNBOOK.md');

const read = (p: string): string => readFileSync(p, 'utf8');

/**
 * Extract ONE `model X { … }` block from schema.prisma.
 *
 * LOAD-BEARING, not tidiness. `deactivatedAt` exists TWICE in this schema — on
 * `User` (the column this migration adds) and on `Membership` (an unrelated,
 * pre-existing field, same name and same `DateTime?` type). A file-wide
 * multiline `^\s*deactivatedAt\s+DateTime\?$` therefore matches the MEMBERSHIP
 * field, so it would still pass if `User.deactivatedAt` lost its `?` — the
 * exact property this test exists to guard, silently unguarded. Scoping the
 * match to the `model User` block is what makes the assertion falsifiable.
 */
function modelBlock(schema: string, model: string): string {
  const start = schema.search(new RegExp(`^model\\s+${model}\\s*\\{`, 'm'));
  if (start === -1) throw new Error(`model ${model} not found in schema.prisma`);
  const end = schema.indexOf('\n}', start);
  if (end === -1) throw new Error(`model ${model} block is not terminated`);
  return schema.slice(start, end);
}

/**
 * Strip `--` line comments.
 *
 * THIS IS LOAD-BEARING, not tidiness. The migration's own header explains that
 * "nothing is dropped or renamed" and that no default is "backfilled" — prose
 * that a naive `/\b(DROP|UPDATE|DEFAULT)\b/` scan matches, failing the fixture
 * on the very comment that documents its safety. The anti-edit sha256 guard
 * permits the header to be read this way; only real statements are asserted on.
 */
function stripComments(sql: string): string {
  return sql
    .split('\n')
    .map((line) => {
      const i = line.indexOf('--');
      return i === -1 ? line : line.slice(0, i);
    })
    .join('\n');
}

const SQL_RAW = read(MIGRATION_PATH);
const SQL = stripComments(SQL_RAW);

/** Normalised statements, so assertions do not depend on how the file is wrapped. */
const STATEMENTS = SQL.split(';')
  .map((s) => s.replace(/\s+/g, ' ').trim())
  .filter(Boolean);

describe('migration 20261108220000 — additive-only shape (the rollback contract)', () => {
  it('exists at the path the runbook names', () => {
    // A path typo would make every assertion below vacuous, so this comes first.
    expect(SQL_RAW.length).toBeGreaterThan(200);
    expect(SQL_RAW).toContain('deactivatedAt');
  });

  it('the comment-stripper leaves real DDL behind (guards a vacuous pass)', () => {
    // If stripComments ate the whole file, every "contains nothing dangerous"
    // assertion below would pass on an empty string. Assert the positives first.
    expect(SQL).toContain('ALTER TABLE "users"');
    expect(SQL).toContain('CREATE INDEX');
    expect(SQL).not.toContain('--');
  });

  it('adds EXACTLY three columns, all on users, all nullable', () => {
    const adds = [...SQL.matchAll(/ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?"([^"]+)"\s+([A-Z]+(?:\(\d+\))?)/gi)].map(
      (m) => ({ column: m[1], type: m[2] }),
    );

    expect(adds).toEqual([
      { column: 'deactivatedAt', type: 'TIMESTAMP(3)' },
      { column: 'deactivatedBy', type: 'TEXT' },
      { column: 'deactivationReason', type: 'TEXT' },
    ]);

    // Exactly three — no fourth column quietly joined the migration.
    expect(adds).toHaveLength(3);

    // Nullable in the SQL. Scoped to the ALTER statement ON PURPOSE: the
    // partial index predicate is `WHERE "deactivatedAt" IS NOT NULL`, which is
    // legitimate and required — a blanket ban on the phrase would fail on the
    // very clause that makes the index partial. NOT NULL as a COLUMN
    // constraint is the thing that would force a backfill to exist.
    const alterStatement = STATEMENTS.find((s) => /^ALTER TABLE/i.test(s))!;
    expect(alterStatement).not.toMatch(/NOT\s+NULL/i);
    // No DEFAULT = no backfill of existing rows, and no rewrite of the table.
    expect(alterStatement).not.toMatch(/\bDEFAULT\b/i);
    // Every ADD is guarded, so a partially-applied migration is re-runnable.
    expect([...SQL.matchAll(/ADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS)/gi)]).toHaveLength(0);
  });

  it('creates exactly one index, it is PARTIAL, and it is guarded', () => {
    const creates = [...SQL.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([\w]+)"?/gi)].map(
      (m) => m[1],
    );
    expect(creates).toEqual(['users_deactivatedAt_idx']);

    // Partial is the point: only switched-off rows are indexed, so the admin
    // list never scans the active majority. A full index here would still be
    // correct, but it would be a silent, unmeasured regression in write cost.
    expect(SQL).toMatch(/ON\s+"users"\s*\(\s*"deactivatedAt"\s*\)\s*WHERE\s+"deactivatedAt"\s+IS\s+NOT\s+NULL/i);
  });

  it('destroys and backfills NOTHING — no DROP, UPDATE, DELETE, rename or rewrite', () => {
    // Each of these would break "a rolled-back build simply ignores the new
    // shape", and the comment header promises none of them.
    const banned: Array<[string, RegExp]> = [
      ['DROP', /\bDROP\b/i],
      ['TRUNCATE', /\bTRUNCATE\b/i],
      ['UPDATE (backfill)', /\bUPDATE\b/i],
      ['DELETE', /\bDELETE\b/i],
      ['INSERT', /\bINSERT\b/i],
      ['RENAME', /\bRENAME\b/i],
      ['ALTER COLUMN', /\bALTER\s+COLUMN\b/i],
      ['SET NOT NULL', /\bSET\s+NOT\s+NULL\b/i],
      ['ADD CONSTRAINT', /\bADD\s+CONSTRAINT\b/i],
    ];
    const offenders = banned
      .filter(([, re]) => re.test(SQL))
      .map(([name]) => name);
    expect(offenders).toEqual([]);

    // Only two statements exist in total: the ALTER and the CREATE INDEX.
    // Any third statement is a new capability nobody documented or tested.
    expect(STATEMENTS).toHaveLength(2);
    expect(STATEMENTS[0]).toMatch(/^ALTER TABLE "users"/i);
    expect(STATEMENTS[1]).toMatch(/^CREATE INDEX/i);
  });

  it('schema.prisma keeps all three OPTIONAL (nullable) — the property rollback rests on', () => {
    // migration-schema-parity pins the NAMES; nothing pins `?`. A dropped `?`
    // would make Prisma demand a value the migration never backfilled, and
    // would invalidate §5.5's "old build ignores these columns" claim.
    //
    // SCOPED TO `model User` — see modelBlock(). `Membership.deactivatedAt`
    // has the identical `DateTime?` shape, so an unscoped file-wide match
    // would pass even with `User.deactivatedAt` made required.
    const schema = read(SCHEMA_PATH);
    const user = modelBlock(schema, 'User');

    expect(user).toMatch(/^\s*deactivatedAt\s+DateTime\?\s*$/m);
    expect(user).toMatch(/^\s*deactivatedBy\s+String\?\s*$/m);
    expect(user).toMatch(/^\s*deactivationReason\s+String\?\s*$/m);

    // Prove the scoping is doing real work rather than matching something
    // else: the same specifiers must NOT appear in the User block as required
    // (non-optional) fields.
    expect(user).not.toMatch(/^\s*deactivatedAt\s+DateTime\s*$/m);
    expect(user).not.toMatch(/^\s*deactivatedBy\s+String\s*$/m);
    expect(user).not.toMatch(/^\s*deactivationReason\s+String\s*$/m);
  });

  it('the model-scoped guard cannot be satisfied by Membership.deactivatedAt', () => {
    // Regression guard for the vacuous pin itself. `Membership.deactivatedAt`
    // exists in this schema with the exact shape the User assertion looks for;
    // if modelBlock() ever stops scoping, this test fails instead of the
    // User nullability check silently passing on the wrong model.
    const schema = read(SCHEMA_PATH);
    const membership = modelBlock(schema, 'Membership');

    expect(membership).toMatch(/^\s*deactivatedAt\s+DateTime\?\s*$/m);
    // The two provenance fields are User-only: Membership must not carry them,
    // so a match there could never be a legitimate substitute.
    expect(membership).not.toMatch(/^\s*deactivatedBy\s/m);
    expect(membership).not.toMatch(/^\s*deactivationReason\s/m);
    // And the two blocks are genuinely different slices of the file.
    expect(membership).not.toMatch(/^\s*deactivatedBy\s+String\?/m);
  });
});

describe('docs/SUPPORT_RUNBOOK.md §5.5 — the operator contract matches the SQL', () => {
  const doc = read(RUNBOOK_PATH);
  /**
   * Prose-normalised copy: blockquote markers stripped and runs of whitespace
   * collapsed, so an assertion on a SENTENCE does not fail merely because
   * markdown wrapped it across lines (or inside a `>` blockquote). Assertions
   * about exact structure still run against `doc`.
   */
  const flat = doc
    .split('\n')
    .map((l) => l.replace(/^\s*>\s?/, ''))
    .join(' ')
    .replace(/\s+/g, ' ');

  it('has a §5.5 worked example naming this migration', () => {
    expect(doc).toContain('### 5.5 Worked example — the admin account-security migration');
    expect(doc).toContain(MIGRATION_DIR);
    expect(doc).toContain('backend/prisma/migrations/');
  });

  it('states the CODE-BEFORE-SQL rollback order and why', () => {
    // The order is the whole doc's load-bearing instruction: drop the columns
    // under a new build and every deactivation fails P2022.
    expect(doc).toContain('Rollback order — code first, then SQL');
    expect(flat).toMatch(/Roll the application back/i);
    expect(flat).toMatch(/Only then, if at all/i);
    expect(flat).toMatch(/P2022|column does not exist/i);
  });

  it('keeps the §5.3 snapshot caveat rather than contradicting it', () => {
    // §5.5 narrows §5.3 for ONE additive migration; it must never be readable
    // as "the schema rolls back now".
    expect(doc).toContain('### 5.3 THE SCHEMA DOES NOT ROLL BACK');
    expect(flat).toMatch(/snapshot \/ restore caveat/i);
    expect(flat).toMatch(/is \*\*not\*\* additive/i);
  });

  it('documents the partial outcome when the Redis cutoff fails, with the remedy', () => {
    expect(doc).toContain('accessTokensCutOff');
    // The remedy is the idempotent re-revoke — a partial result is not a retry
    // of the whole deactivation, and the provenance must not be rewritten.
    expect(flat).toMatch(/re-run the deactivation/i);
    expect(flat).toMatch(/idempotent/i);
  });

  it('documents reactivation NOT resurrecting sessions', () => {
    expect(flat).toMatch(/Reactivation does not resurrect any session/i);
    expect(flat).toMatch(/mints no credentials/i);
  });

  /**
   * The §5.5 section text, prose-normalised, BOUNDED at the next top-level
   * `## ` heading.
   *
   * Slicing `flat` to end-of-file (the earlier form) proved nothing: a sentence
   * that moved into a LATER section still passed, because everything after
   * §5.5 was in scope. Bounded on the RAW doc at `^## ` and flattened after, so
   * the boundary is a real heading rather than a substring that a `#### ` or a
   * `### ` subsection would also match.
   */
  function section55(raw: string): string {
    const lines = raw.split('\n');
    const start = lines.findIndex((l) => l.startsWith('### 5.5 Worked example'));
    if (start === -1) throw new Error('§5.5 heading not found');
    const rest = lines.slice(start + 1);
    const nextTop = rest.findIndex((l) => /^## /.test(l));
    const body = nextTop === -1 ? rest : rest.slice(0, nextTop);
    return body
      .map((l) => l.replace(/^\s*>\s?/, ''))
      .join(' ')
      .replace(/\s+/g, ' ');
  }

  it('names the provenance columns and the 500-char reason truncation', () => {
    expect(doc).toContain('deactivatedAt');
    expect(doc).toContain('deactivatedBy');
    expect(doc).toContain('deactivationReason');

    // Asserted on the PROSE-NORMALISED copy, not the raw file. A bare
    // `toContain('500')` is satisfied by §5.3's unrelated "it may work, it may
    // 500" ("Old code + new schema → undefined behaviour") — two sections
    // above §5.5 — so it pinned nothing about truncation. The normalised copy
    // unwraps the blockquote/line breaks so the SENTENCE can be matched whole.
    expect(flat).toMatch(/truncated to 500 chars/i);

    // …and prove the sentence is §5.5's, not §5.3's. The slice is bounded at
    // the next `## ` heading, so this is a real containment claim: §5.3's
    // sentence sitting outside §5.5 cannot satisfy it from elsewhere.
    const s55 = section55(doc);
    expect(s55).toMatch(/truncated to 500 chars/i);
    // §5.3's HTTP-status sentence must not be inside the §5.5 slice at all.
    expect(s55).not.toMatch(/it may work, it may 500/i);
    // Guard the boundary itself: if section55() ever regressed to
    // slice-to-EOF, §6's licence text would appear in the slice and the
    // containment assertions above would weaken silently.
    expect(s55).not.toMatch(/Support entitlements/i);
  });

  it('records that a pre-migration deactivatedAt is FILLED, not preserved (F5)', () => {
    // account-security.service.ts:307 is
    //   alreadyOff ? (target.deactivatedAt ?? new Date()) : new Date()
    // so a NULL from before the migration is replaced with the RE-RUN time.
    // The earlier draft said a repeat keeps the ORIGINAL timestamp, which
    // would have told an operator that a recovered date was the real lockout.
    const s55 = section55(doc);
    expect(s55).toMatch(/target\.deactivatedAt \?\? new Date\(\)/);
    expect(s55).toMatch(/fills it(?: with)? the re-run time/i);
    expect(s55).toMatch(/re-asserted the lockout/i);
    expect(s55).not.toMatch(/keeps the \*\*original\*\*/i);
  });

  it('scopes the provenance columns honestly — DB-level only, no UI reader, no backfill', () => {
    // Review finding F1. Without these, the section implies an operator can
    // read who/why/when in the admin list, and that a pre-migration gap can be
    // filled in later. Neither is true: `getAdminUsers` selects `isActive`
    // only, and there are no provenance readers in the frontend at all.
    expect(flat).toMatch(/nothing reads them for the admin UI/i);
    expect(flat).toMatch(/database-level audit trail/i);
    expect(flat).toMatch(/Nothing is backfilled, so the trail starts/i);
    expect(flat).toMatch(/there is nothing to fill it from/i);

    // The migration file's own ROLLBACK comment claims a UI display it never
    // had. It also cannot be corrected in place — not because this file is
    // checksum-pinned (it is not), but because an APPLIED migration is never
    // edited: the repair is a NEW migration. So the runbook has to say so
    // rather than inherit the claim.
    expect(flat).toMatch(/migration'?s own header overstates this/i);
    expect(flat).toMatch(/an applied migration file is never edited/i);

    // Review A: the earlier draft justified "cannot be corrected" with a
    // checksum pin that does not exist for this file. migration-schema-parity
    // pins ONLY 20261101234500 (APPLIED_CHECKSUM 79d1ee28…), so a claim that
    // THIS file is sha-pinned is false and must not creep back in.
    expect(flat).not.toMatch(/migration file is sha-pinned/i);
    expect(flat).toMatch(/this file is not itself checksum-pinned/i);
  });

  it('does not claim deactivatedAt drives revocation (review B)', () => {
    // Review finding B: the draft said the column "is the anchor the
    // access-token cutoff uses". It is not — revokeAllUserAccess computes the
    // cutoff as Math.floor(Date.now()/1000) + 1 (account-security.service.ts
    // :175), and neither middleware/auth.ts nor password-change-cutoff.ts
    // reads deactivatedAt. That false causal link made the "date the lockout
    // elsewhere" advice look load-bearing for security when it is only a
    // reporting distinction.
    expect(flat).not.toMatch(/anchor the access-token cutoff uses/i);
    expect(flat).toMatch(/This column does not drive revocation/i);
    expect(flat).toMatch(/Math\.floor\(Date\.now\(\) \/ 1000\) \+ 1/);
  });

  it('describes the real multi-column write, not a lone timestamp UPDATE', () => {
    // Review finding F3: the earlier draft showed `UPDATE users SET
    // "deactivatedAt" = …`, which understates the statement. Deactivation
    // issues ONE prisma.user.update carrying isActive + all provenance
    // columns; that breadth is exactly why dropping any column breaks the
    // whole path with P2022 rather than just losing the timestamp.
    expect(flat).toMatch(/prisma\.user\.update/i);
    expect(flat).toMatch(/one multi-column `?UPDATE`?/i);
    expect(flat).not.toMatch(/UPDATE users SET "deactivatedAt" = /);
  });
});
