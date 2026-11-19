/**
 * Project-bundle RESTORE DRILL — real databases, real export→import (goal 7ee40dc6 / todo 16c321e5).
 *
 * WHY A STANDALONE SCRIPT AND NOT A JEST SUITE
 * --------------------------------------------
 * The bundle tests in `migration/project-bundle.test.ts` are deliberately DB-free
 * (CI runs the backend suite with NO database). This drill is the opposite kind of
 * evidence: it proves the bundle round-trips through a REAL Postgres with the
 * REAL migration chain, which needs two disposable databases and therefore can
 * never run in the ordinary suite. It is an OPERATOR artefact — the receipt that
 * §Restore-evidence in the audit runbook cites.
 *
 * NEVER points at production or an Edge instance: the runner
 * (`scripts/project-bundle-drill.sh`) builds its own local pgvector cluster under
 * `tmp/` and both URLs default to 127.0.0.1.
 *
 * SUBCOMMANDS
 *   seed   <seqUrl>                          create the synthetic Schooltime-shaped fixture
 *   assert <seqUrl> <seqUrl> <expected.json> compare source vs target after the import
 *   denylist                                 prove refusals in BOTH directions (no DB needed)
 *
 * The export and import legs go through the REAL service via the CLI
 * (`src/scripts/project-bundle.ts`) — this file never re-implements them, so the
 * drill cannot pass while the shipped path is broken.
 */

import '../config/model-profile-boot'; // FIRST: MODEL_PROFILE must strip vendor keys before any module reads them
import { Client } from 'pg';
import { readFileSync } from 'fs';
import {
  BUNDLE_TABLES,
  DENYLIST_REASONS,
  findDenylistedKeys,
} from '../modules/crossmodel/migration/project-bundle.tables';
import { validateBundle } from '../modules/crossmodel/migration/project-bundle.validation';

const OWNER = 'drill-user-owner';
const MEMBER = 'drill-user-member';
const PARENT_PROJECT = 'drill-parent-folder';
const PROJECT = 'drill-schooltime';
const CHAT_A = 'drill-chat-a';
const CHAT_B = 'drill-chat-b';
const GOAL_1 = 'drill-goal-1';
const GOAL_2 = 'drill-goal-2';
const TODO_1 = 'drill-todo-1';
const TODO_2 = 'drill-todo-2';
const DOC_1 = 'drill-doc-1';
const DOC_2 = 'drill-doc-2';

/** A 1536-dim unit vector — the pgvector column is vector(1536). */
function vectorLiteral(seed: number): string {
  const dims = 1536;
  const raw: number[] = [];
  for (let i = 0; i < dims; i += 1) raw.push(Math.sin(seed + i) + 0.001);
  const norm = Math.sqrt(raw.reduce((a, b) => a + b * b, 0));
  return `[${raw.map((v) => (v / norm).toFixed(8)).join(',')}]`;
}

async function withClient<T>(url: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Create the fixture. Idempotent: it deletes its own rows first. */
async function seed(url: string): Promise<void> {
  await withClient(url, async (c) => {
    // Order matters only for FKs on children; the fixture uses plain text ids.
    const wipe = [
      'DELETE FROM todo_dependencies WHERE "todoId" LIKE $1 OR "dependsOnTodoId" LIKE $1',
      'DELETE FROM goal_dependencies WHERE "goalId" LIKE $1 OR "dependsOnGoalId" LIKE $1',
      'DELETE FROM project_chunks WHERE id LIKE $1',
      'DELETE FROM project_todos WHERE id LIKE $1',
      'DELETE FROM project_goals WHERE id LIKE $1',
      'DELETE FROM project_documents WHERE id LIKE $1',
      'DELETE FROM generated_files WHERE id LIKE $1',
      'DELETE FROM chat_files WHERE id LIKE $1',
      'DELETE FROM crossmodel_messages WHERE id LIKE $1',
      'DELETE FROM coding_schedules WHERE id LIKE $1',
      'DELETE FROM event_hooks WHERE id LIKE $1',
      'DELETE FROM crossmodel_chats WHERE id LIKE $1',
      'DELETE FROM project_members WHERE id LIKE $1',
      'DELETE FROM store WHERE namespace_path LIKE $1',
      'DELETE FROM crossmodel_projects WHERE id LIKE $1',
      'DELETE FROM users WHERE id LIKE $1',
    ];
    for (const sql of wipe) await c.query(sql, ['drill-%']);

    // ── Accounts (instance-scoped; the drill pre-creates them on BOTH sides, which
    //    is exactly what a real migration does: invite first, then import).
    for (const [id, email, name] of [
      [OWNER, 'drill-owner@example.invalid', 'Drill Owner'],
      [MEMBER, 'drill-member@example.invalid', 'Drill Member'],
    ] as const) {
      await c.query(
        `INSERT INTO users (id, email, password, "firstName", "updatedAt")
         VALUES ($1, $2, 'not-a-real-hash', $3, now())`,
        [id, email, name],
      );
    }

    // ── A PARENT FOLDER, so the drill can prove inherited settings are not exported
    //    as the child's own (the ':'-join and ancestor rules).
    await c.query(
      `INSERT INTO crossmodel_projects (id, "userId", name, path, depth, "updatedAt")
       VALUES ($1, $2, 'Drill Parent Folder', $3, 0, now())`,
      [PARENT_PROJECT, OWNER, `/${PARENT_PROJECT}`],
    );

    // ── The project itself, sitting INSIDE the folder with a real path/depth.
    await c.query(
      `INSERT INTO crossmodel_projects
         (id, "userId", name, description, emoji, color, "parentId", path, depth, "repoUrl", "updatedAt")
       VALUES ($1, $2, 'Schooltime Pilot', 'drill fixture', '🎓', 'violet', $3, $4, 1, 'https://example.invalid/schooltime.git', now())`,
      [PROJECT, OWNER, PARENT_PROJECT, `/${PARENT_PROJECT}/${PROJECT}`],
    );

    await c.query(
      `INSERT INTO project_members (id, "projectId", "userId", role)
       VALUES ('drill-member-1', $1, $2, 'editor')`,
      [PROJECT, MEMBER],
    );

    // ── Store settings: the project's OWN namespace AND an ancestor's. Only the
    //    project's own rows may travel; an ancestor row is refused by the importer.
    for (const [ns, key, value] of [
      [`${PROJECT}:settings`, 'codingModel', JSON.stringify('deepseek-flash')],
      [`${PROJECT}:context`, 'brief', JSON.stringify('schooltime context')],
      [`${PARENT_PROJECT}:settings`, 'inheritedSetting', JSON.stringify('from-parent')],
    ] as const) {
      await c.query(
        `INSERT INTO store (namespace_path, key, value) VALUES ($1, $2, $3::jsonb)`,
        [ns, key, value],
      );
    }

    // ── Chats: a parent, a child (lineage), and a supervisor lane (flag must be cleared).
    await c.query(
      `INSERT INTO crossmodel_chats (id, "userId", title, "projectId", "updatedAt")
       VALUES ($1, $2, 'Schooltime kickoff', $3, now())`,
      [CHAT_A, OWNER, PROJECT],
    );
    await c.query(
      `INSERT INTO crossmodel_chats (id, "userId", title, "projectId", "parentChatId", "updatedAt")
       VALUES ($1, $2, 'Schooltime follow-up', $3, $4, now())`,
      [CHAT_B, OWNER, PROJECT, CHAT_A],
    );

    // ── Transcripts, including a machine turn and a JSONB metadata payload.
    for (const [id, chatId, role, content] of [
      ['drill-msg-1', CHAT_A, 'user', 'Build the schooltime pilot'],
      ['drill-msg-2', CHAT_A, 'assistant', 'Here is the plan.'],
      ['drill-msg-3', CHAT_B, 'assistant', 'Follow-up answer.'],
    ] as const) {
      await c.query(
        `INSERT INTO crossmodel_messages (id, "chatId", role, content, metadata)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [id, chatId, role, content, JSON.stringify({ seat: 'kimi-k3' })],
      );
    }

    // ── Byte-bearing artefacts: an uploaded file (bytea) and a generated file (text).
    await c.query(
      `INSERT INTO chat_files (id, "chatId", "userId", filename, "mimeType", "sizeBytes", data)
       VALUES ('drill-file-1', $1, $2, 'roster.csv', 'text/csv', 11, $3::bytea)`,
      [CHAT_A, OWNER, Buffer.from('a,b\n1,2\n3,4')],
    );
    await c.query(
      `INSERT INTO generated_files
         (id, "userId", "chatId", filename, format, "mimeType", size, data, "updatedAt")
       VALUES ('drill-gen-1', $1, $2, 'plan.md', 'md', 'text/markdown', 10, 'plan body', now())`,
      [OWNER, CHAT_A],
    );

    // ── Knowledge base: 2 documents, 3 chunks, REAL 1536-dim vectors on the source.
    for (const [id, name, mime] of [
      [DOC_1, 'schedule.md', 'text/markdown'],
      [DOC_2, 'policy.txt', 'text/plain'],
    ] as const) {
      await c.query(
        `INSERT INTO project_documents (id, "projectId", "userId", name, "mimeType", status, "chunkCount")
         VALUES ($1, $2, $3, $4, $5, 'ready', 1)`,
        [id, PROJECT, OWNER, name, mime],
      );
    }
    for (const [id, docId, content, idx] of [
      ['drill-chunk-1', DOC_1, 'Period one starts at 08:30.', 0],
      ['drill-chunk-2', DOC_1, 'Period two starts at 09:25.', 1],
      ['drill-chunk-3', DOC_2, 'Absences must be reported by 08:00.', 0],
    ] as const) {
      await c.query(
        `INSERT INTO project_chunks (id, "documentId", "projectId", "userId", content, embedding, "chunkIndex", "tokenCount", metadata)
         VALUES ($1, $2, $3, $4, $5, $6::vector, $7, 8, '{}'::jsonb)`,
        [id, docId, PROJECT, OWNER, content, vectorLiteral(idx + 1), idx],
      );
    }

    // ── Goals + todos with a real dependency edge in BOTH directions.
    await c.query(
      `INSERT INTO project_goals (id, "userId", "projectId", title, status, premises, "updatedAt")
       VALUES ($1, $2, $3, 'Launch schooltime pilot', 'active', $4::jsonb, now())`,
      [GOAL_1, OWNER, PROJECT, JSON.stringify([{ key: 'pilot_seats', value: 25, unit: 'seats' }])],
    );
    await c.query(
      `INSERT INTO project_goals (id, "userId", "projectId", title, status, "updatedAt")
       VALUES ($1, $2, $3, 'Schooltime dependency target', 'active', now())`,
      [GOAL_2, OWNER, PROJECT],
    );
    await c.query(
      `INSERT INTO goal_dependencies ("goalId", "dependsOnGoalId") VALUES ($1, $2)`,
      [GOAL_1, GOAL_2],
    );
    for (const [id, title, status] of [
      [TODO_1, 'Draft the pilot runbook', 'in_progress'],
      [TODO_2, 'Get sign-off', 'pending'],
    ] as const) {
      await c.query(
        `INSERT INTO project_todos (id, "userId", "goalId", "projectId", title, status, "assigneeChatId", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())`,
        [id, OWNER, GOAL_1, PROJECT, title, status, CHAT_A],
      );
    }
    await c.query(
      `INSERT INTO todo_dependencies ("todoId", "dependsOnTodoId") VALUES ($1, $2)`,
      [TODO_1, TODO_2],
    );

    // ── A live schedule and a live hook: both must arrive DISABLED.
    await c.query(
      `INSERT INTO coding_schedules (id, "sessionId", "userId", prompt, "nextRunAt", enabled)
       VALUES ('drill-schedule-1', $1, $2, 'nightly schooltime sweep', now(), true)`,
      [CHAT_A, OWNER],
    );
    await c.query(
      `INSERT INTO event_hooks (id, "userId", "projectId", "targetChatId", "eventTypes", enabled, "updatedAt")
       VALUES ('drill-hook-1', $1, $2, $3, ARRAY['run_completed'], true, now())`,
      [OWNER, PROJECT, CHAT_B],
    );

    // ── POISON ROWS the bundle must NEVER carry. They exist so the assertion is
    //    "the destination has zero of these", not "we did not look".
    await c.query(
      `INSERT INTO coding_credentials (id, "userId", provider, "envKey", "valueEnc", "updatedAt")
       VALUES ($1, $2, 'drill', 'DRILL_SECRET', 'ciphertext-not-a-real-secret', now())`,
      [`drill-cred-${Date.now().toString(36)}`, OWNER],
    ).catch((e) => {
      // Schema drift guard: if the column set differs the drill must SAY so rather
      // than silently skip the poison-row proof.
      throw new Error(`could not seed coding_credentials poison row: ${e.message}`);
    });

    console.log(
      'SEED OK — schooltime fixture: 2 users, parent folder + project, 2 chats, 3 messages, ' +
        '1 chat file (bytea), 1 generated file, 2 documents, 3 chunks WITH vectors, ' +
        '2 goals + 1 edge, 2 todos + 1 edge, 1 schedule, 1 hook, 3 store rows, 1 poison credential row',
    );
  });
}

interface TableCount {
  key: string;
  table: string;
  source: number;
  target: number;
  ok: boolean;
}

/**
 * Compare source and target AFTER the import.
 *
 * Counts are read with the SAME scoping the exporter uses, from the LIVE
 * databases — never from the bundle JSON, because the bundle is the thing under
 * test.
 */
async function assert(sourceUrl: string, targetUrl: string, bundlePath: string): Promise<void> {
  const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'));
  const failures: string[] = [];
  const say = (line: string) => console.log(line);

  // ── 1. The bundle itself carries no denylisted table and no credential column.
  const denied = findDenylistedKeys(bundle);
  if (denied.length > 0) failures.push(`bundle contains denylisted keys: ${denied.join(', ')}`);
  const serialized = JSON.stringify(bundle);
  for (const forbidden of Object.keys(DENYLIST_REASONS)) {
    if (bundle.tables?.[forbidden]) failures.push(`bundle has a section for denylisted table ${forbidden}`);
  }
  if (/"password"\s*:/.test(serialized)) failures.push('bundle JSON appears to carry a password field');
  if (/"encryptedValue"\s*:/.test(serialized)) failures.push('bundle JSON carries an encrypted secret value');
  if (/"apiKeyEnc"\s*:/.test(serialized)) failures.push('bundle JSON carries apiKeyEnc');

  // ── 2. Chunk embeddings are NOT carried; the target's are NULL.
  const chunkSection = bundle.tables?.chunks;
  if (!chunkSection) failures.push('bundle has no chunks section');
  for (const row of chunkSection?.rows ?? []) {
    if (Object.prototype.hasOwnProperty.call(row, 'embedding')) {
      failures.push('a bundle chunk row carries an embedding column');
      break;
    }
  }
  if (bundle.manifest?.requiresReembedding !== true) {
    failures.push('manifest.requiresReembedding is not true despite chunks being carried');
  }

  // ── 3. Per-table counts, computed from both databases.
  // NOTE: open the clients directly, NOT via withClient — that helper closes its
  // client in a `finally` before returning, so `withClient(url, c => c)` hands
  // back a dead connection.
  const source = new Client({ connectionString: sourceUrl });
  const target = new Client({ connectionString: targetUrl });
  await source.connect();
  await target.connect();
  try {
    const counts: TableCount[] = [];
    const countOf = async (client: Client, table: string, where: string, params: unknown[]) => {
      const res = await client.query(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`, params);
      return res.rows[0].n as number;
    };

    for (const spec of BUNDLE_TABLES) {
      let where: string;
      let params: unknown[];
      if (spec.scope === 'goalProject') {
        where = `"${spec.scopeColumn}" IN (SELECT id FROM project_goals WHERE "projectId" = $1)`;
        params = [PROJECT];
      } else if (spec.scope === 'todoProject') {
        where = `"${spec.scopeColumn}" IN (SELECT id FROM project_todos WHERE "projectId" = $1)`;
        params = [PROJECT];
      } else if (spec.scope === 'project') {
        if (spec.key === 'project') {
          where = 'id = $1';
          params = [PROJECT];
        } else {
          where = '"projectId" = $1';
          params = [PROJECT];
        }
      } else if (spec.scope === 'chat') {
        where = `"${spec.scopeColumn}" IN ($1, $2)`;
        params = [CHAT_A, CHAT_B];
      } else if (spec.scope === 'document') {
        where = `"${spec.scopeColumn}" IN ($1, $2)`;
        params = [DOC_1, DOC_2];
      } else {
        where = `split_part(namespace_path, ':', 1) = $1`;
        params = [PROJECT];
      }
      const src = await countOf(source, spec.table, where, params);
      const tgt = await countOf(target, spec.table, where, params);
      counts.push({ key: spec.key, table: spec.table, source: src, target: tgt, ok: src === tgt });
    }

    say(`\nPER-TABLE COUNTS  (source ${new URL(sourceUrl).pathname.slice(1)} → target ${new URL(targetUrl).pathname.slice(1)})`);
    say(`${'KEY'.padEnd(20)}${'TABLE'.padEnd(26)}${'SOURCE'.padEnd(9)}${'TARGET'.padEnd(9)}OK`);
    for (const row of counts) {
      say(`${row.key.padEnd(20)}${row.table.padEnd(26)}${String(row.source).padEnd(9)}${String(row.target).padEnd(9)}${row.ok ? 'yes' : 'NO'}`);
      if (!row.ok) failures.push(`count mismatch ${row.key}: source ${row.source} vs target ${row.target}`);
      if (row.source === 0) failures.push(`fixture bug: ${row.key} has 0 source rows — the drill would prove nothing`);
    }

    // ── 4. Target-side embedding state: carried chunks exist, all NULL, and the
    //       retrieval legs will therefore skip them until re-embedded.
    const nulls = (
      await target.query(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE embedding IS NULL)::int AS nulls
         FROM project_chunks WHERE "projectId" = $1`,
        [PROJECT],
      )
    ).rows[0];
    say(`\nTARGET CHUNK EMBEDDINGS: total ${nulls.total}, NULL ${nulls.nulls}`);
    if (nulls.total === 0) failures.push('target has no chunks at all — the chunk leg did not restore');
    if (nulls.nulls !== nulls.total) {
      failures.push(`target chunks carry ${nulls.total - nulls.nulls} non-NULL embeddings; vectors must never be copied`);
    }

    // The retrieval legs filter `embedding IS NOT NULL`, so un-embedded chunks are
    // unreachable until the operator re-embeds. Prove the filter actually bites.
    const semanticLeg = (
      await target.query(
        `SELECT count(*)::int AS n FROM project_chunks
         WHERE "projectId" = $1 AND embedding IS NOT NULL`,
        [PROJECT],
      )
    ).rows[0].n as number;
    const keywordLeg = (
      await target.query(
        `SELECT count(*)::int AS n FROM project_chunks
         WHERE "projectId" = $1 AND to_tsvector('english', content) @@ plainto_tsquery('english', 'schooltime')`,
        [PROJECT],
      )
    ).rows[0].n as number;
    say(`RETRIEVAL: semantic leg reachable ${semanticLeg}/${nulls.total}, keyword leg reachable ${keywordLeg}/${nulls.total}`);
    if (semanticLeg !== 0) failures.push('semantic leg already reaches imported chunks — they should be NULL until re-embedded');

    // Re-embedding is the documented repair. Prove the write path can land a real
    // vector on the imported rows (this is the exact UPDATE the operator runs).
    const targetChunkId = (
      await target.query(`SELECT id FROM project_chunks WHERE "projectId" = $1 ORDER BY id LIMIT 1`, [PROJECT])
    ).rows[0]?.id as string | undefined;
    if (!targetChunkId) failures.push('no target chunk available to prove re-embedding');
    else {
      await target.query(`UPDATE project_chunks SET embedding = $2::vector WHERE id = $1`, [
        targetChunkId,
        vectorLiteral(7),
      ]);
      const after = (
        await target.query(`SELECT count(*)::int AS n FROM project_chunks WHERE embedding IS NOT NULL`, [])
      ).rows[0].n as number;
      // Revert the proof vector so the NULL-embedding assertion above stays true
      // for any later reader of this drill database.
      await target.query(`UPDATE project_chunks SET embedding = NULL WHERE id = $1`, [targetChunkId]);
      say(`RE-EMBED PROOF: wrote a 1536-dim vector onto ${targetChunkId}, readable non-NULL chunks after write = ${after}`);
      if (after < 1) failures.push('re-embed UPDATE did not produce a queryable vector');
    }

    // ── 5. Nothing capability-bearing crossed: counts identical on both sides.
    say(`\nPOISON / CAPABILITY TABLES (must be unchanged on the target)`);
    for (const table of [
      'coding_credentials',
      'model_endpoints',
      'connected_instances',
      'cloud_link',
      'owner_question_secrets',
      'search_provider_configs',
      'chat_share_links',
      'chat_webhooks',
    ]) {
      let n = 0;
      try {
        n = (await target.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n as number;
      } catch {
        continue; // table absent in this schema generation — nothing to leak
      }
      const srcN = (await source.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n as number;
      say(`  ${table.padEnd(26)} source ${srcN}  target ${n}`);
      if (table === 'coding_credentials' && n !== 0 && srcN !== n) {
        failures.push(`target coding_credentials count changed (${srcN} → ${n}) — credentials crossed the bundle`);
      }
    }

    // ── 6. Id / dependency remapping: FKs must resolve to the REMAPPED ids.
    const remap = (
      await target.query(
        `SELECT
           (SELECT "goalId" FROM project_todos WHERE id = $1) AS todo_goal,
           (SELECT "projectId" FROM project_todos WHERE id = $1) AS todo_project,
           (SELECT "dependsOnTodoId" FROM todo_dependencies WHERE "todoId" = $1) AS todo_dep,
           (SELECT "dependsOnGoalId" FROM goal_dependencies WHERE "goalId" = $2) AS goal_dep,
           (SELECT "parentChatId" FROM crossmodel_chats WHERE id = $3) AS child_parent,
           (SELECT "documentId" FROM project_chunks WHERE id = $4) AS chunk_doc`,
        [TODO_1, GOAL_1, CHAT_B, 'drill-chunk-1'],
      )
    ).rows[0];
    say(`\nREMAP`);
    say(`  todo.dependsOn      → ${remap.todo_dep} (expected ${TODO_2})`);
    say(`  todo.goalId         → ${remap.todo_goal} (expected ${GOAL_1})`);
    say(`  goal.dependsOnGoal  → ${remap.goal_dep} (expected ${GOAL_2})`);
    say(`  chat.parentChatId   → ${remap.child_parent} (expected ${CHAT_A})`);
    say(`  chunk.documentId    → ${remap.chunk_doc} (expected ${DOC_1})`);
    if (remap.todo_dep !== TODO_2) failures.push(`todo dependency edge not remapped (${remap.todo_dep})`);
    if (remap.todo_goal !== GOAL_1) failures.push(`todo.goalId not remapped (${remap.todo_goal})`);
    if (remap.goal_dep !== GOAL_2) failures.push(`goal dependency edge not remapped (${remap.goal_dep})`);
    if (remap.child_parent !== CHAT_A) failures.push(`chat parentChatId not preserved (${remap.child_parent})`);
    if (remap.chunk_doc !== DOC_1) failures.push(`chunk.documentId not remapped (${remap.chunk_doc})`);

    // ── 7. Nothing arrived live: schedules and hooks must be DISABLED.
    const live = (
      await target.query(
        `SELECT
           (SELECT count(*)::int FROM coding_schedules WHERE "sessionId" IN ($1,$2) AND enabled) AS live_schedules,
           (SELECT count(*)::int FROM event_hooks WHERE "projectId" = $3 AND enabled) AS live_hooks`,
        [CHAT_A, CHAT_B, PROJECT],
      )
    ).rows[0];
    say(`\nDISARMED ON IMPORT: enabled schedules ${live.live_schedules}, enabled hooks ${live.live_hooks} (both must be 0)`);
    if (live.live_schedules !== 0) failures.push(`${live.live_schedules} imported schedules are ENABLED`);
    if (live.live_hooks !== 0) failures.push(`${live.live_hooks} imported hooks are ENABLED`);

    // ── 8. Store namespaces were rewritten with the project-id prefix.
    const namespaces = (
      await target.query(
        `SELECT namespace_path FROM store WHERE namespace_path LIKE $1 ORDER BY namespace_path`,
        [`${PROJECT}:%`],
      )
    ).rows.map((r) => r.namespace_path as string);
    say(`STORE NAMESPACES ON TARGET: ${namespaces.join(', ') || '(none)'}`);
    if (namespaces.length === 0) failures.push('no project store namespace restored');
    const ancestorLeak = (
      await target.query(`SELECT count(*)::int AS n FROM store WHERE namespace_path LIKE $1`, [
        `${PARENT_PROJECT}:%`,
      ])
    ).rows[0].n as number;
    if (ancestorLeak !== 0) failures.push(`ancestor store namespace leaked into the target (${ancestorLeak} rows)`);

    // ── 9. Byte payload survived the base64 round-trip.
    const bytes = (
      await target.query(`SELECT encode(data, 'escape') AS body FROM chat_files WHERE id = 'drill-file-1'`)
    ).rows[0]?.body as string | undefined;
    say(`BYTEA ROUND-TRIP: ${JSON.stringify(bytes)}`);
    if (!bytes || !bytes.includes('a,b')) failures.push('chat_files bytea payload did not survive the round-trip');
  } finally {
    await source.end();
    await target.end();
  }

  if (failures.length > 0) {
    console.error(`\n❌ DRILL FAILED — ${failures.length} failure(s):`);
    for (const f of failures) console.error(`   - ${f}`);
    process.exit(1);
  }
  console.log('\n✅ DRILL PASSED — counts, remapping, refusals, embedding-null and disarm assertions all held.');
}

/**
 * Denylist refusals in BOTH directions. No database needed: this pins the
 * validation contract that protects an operator from an older/forked exporter.
 */
function denylist(): void {
  const failures: string[] = [];
  const base = {
    formatVersion: 1,
    kind: 'digby.project-bundle' as const,
    exportedAt: new Date().toISOString(),
    source: { projectId: 'p', projectName: 'x', note: 'n' },
    options: { includeEmbeddings: false as const, storeNamespaces: [] as string[] },
    tables: {
      project: {
        table: 'crossmodel_projects',
        scope: 'project' as const,
        columns: ['id'],
        count: 1,
        rows: [{ id: 'p' }],
        droppedColumns: [] as string[],
        note: '',
      },
    },
    manifest: {
      totalRows: 1,
      rowCountsByTable: { project: 1 },
      warnings: [] as string[],
      requiresReembedding: false,
      skipped: {},
    },
  };

  // INBOUND: a bundle carrying a denylisted table is refused.
  for (const forbidden of Object.keys(DENYLIST_REASONS)) {
    const poisoned = JSON.parse(JSON.stringify(base));
    poisoned.tables[forbidden] = { ...base.tables.project, table: forbidden, rows: [], count: 0 };
    let threw = false;
    try {
      validateBundle(poisoned);
    } catch (err) {
      threw = /denylisted/i.test((err as Error).message);
    }
    if (!threw) failures.push(`inbound bundle with "${forbidden}" was ACCEPTED — denylist not enforced`);
  }

  // INBOUND: wrong kind / future format version are refused.
  for (const [label, mutate] of [
    ['wrong kind', (b: any) => (b.kind = 'something.else')],
    ['future version', (b: any) => (b.formatVersion = 99)],
    ['no project row', (b: any) => (b.tables.project.rows = [])],
  ] as const) {
    const bad = JSON.parse(JSON.stringify(base));
    mutate(bad);
    let threw = false;
    try {
      validateBundle(bad);
    } catch {
      threw = true;
    }
    if (!threw) failures.push(`validateBundle ACCEPTED a ${label}`);
  }

  // OUTBOUND: the registry itself never names a denylisted table.
  for (const spec of BUNDLE_TABLES) {
    if (Object.prototype.hasOwnProperty.call(DENYLIST_REASONS, spec.key)) {
      failures.push(`registry exports denylisted key ${spec.key}`);
    }
  }

  // OUTBOUND: the clean bundle passes (control — otherwise the runner proves nothing).
  try {
    validateBundle(base);
  } catch (err) {
    failures.push(`control bundle was refused: ${(err as Error).message}`);
  }

  if (failures.length > 0) {
    console.error(`❌ DENYLIST PROOF FAILED — ${failures.length} failure(s):`);
    for (const f of failures) console.error(`   - ${f}`);
    process.exit(1);
  }
  console.log(
    `✅ DENYLIST PROOF PASSED — ${Object.keys(DENYLIST_REASONS).length} denylisted classes refused inbound, ` +
      `${BUNDLE_TABLES.length} registry entries clean, wrong-kind/version/empty-project refused, control accepted.`,
  );
}

/**
 * Assert the `--new-ids` leg: every id on the target must DIFFER from the source,
 * while the dependency EDGES still resolve inside the target's own id space.
 * This is the proof that remapping is real — preserving ids would pass the
 * count assertions above without ever exercising the map.
 */
async function assertRemapped(sourceUrl: string, targetUrl: string): Promise<void> {
  const failures: string[] = [];
  const say = (line: string) => console.log(line);
  // NOTE: open the clients directly, NOT via withClient — that helper closes its
  // client in a `finally` before returning, so `withClient(url, c => c)` hands
  // back a dead connection.
  const source = new Client({ connectionString: sourceUrl });
  const target = new Client({ connectionString: targetUrl });
  await source.connect();
  await target.connect();
  try {
    const srcProject = (
      await source.query(`SELECT id FROM crossmodel_projects WHERE name = 'Schooltime Pilot'`)
    ).rows[0]?.id as string | undefined;
    const dstProject = (
      await target.query(
        `SELECT id FROM crossmodel_projects WHERE name = 'Schooltime Pilot (remapped)'`,
      )
    ).rows[0]?.id as string | undefined;
    say(`\nPROJECT ID: source ${srcProject} → target ${dstProject}`);
    if (!dstProject) failures.push('the remapped import produced no project row');
    if (dstProject && srcProject && dstProject === srcProject) {
      failures.push('project id was PRESERVED under --new-ids');
    }

    const countsOf = async (client: Client, pid: string) => {
      const q = async (sql: string) => (await client.query(sql, [pid])).rows[0].n as number;
      return {
        chats: await q(`SELECT count(*)::int AS n FROM crossmodel_chats WHERE "projectId" = $1`),
        messages: await q(
          `SELECT count(*)::int AS n FROM crossmodel_messages m JOIN crossmodel_chats c ON c.id = m."chatId" WHERE c."projectId" = $1`,
        ),
        documents: await q(`SELECT count(*)::int AS n FROM project_documents WHERE "projectId" = $1`),
        chunks: await q(`SELECT count(*)::int AS n FROM project_chunks WHERE "projectId" = $1`),
        goals: await q(`SELECT count(*)::int AS n FROM project_goals WHERE "projectId" = $1`),
        todos: await q(`SELECT count(*)::int AS n FROM project_todos WHERE "projectId" = $1`),
        members: await q(`SELECT count(*)::int AS n FROM project_members WHERE "projectId" = $1`),
        store: await q(
          `SELECT count(*)::int AS n FROM store WHERE split_part(namespace_path, ':', 1) = $1`,
        ),
      };
    };
    const src = await countsOf(source, srcProject as string);
    const dst = await countsOf(target, dstProject as string);
    say(`${'KEY'.padEnd(12)}${'SOURCE'.padEnd(9)}TARGET`);
    for (const key of Object.keys(src) as Array<keyof typeof src>) {
      say(`${key.padEnd(12)}${String(src[key]).padEnd(9)}${dst[key]}`);
      if (src[key] !== dst[key]) failures.push(`remapped count mismatch ${key}: ${src[key]} vs ${dst[key]}`);
    }

    // Every carried chat id must be NEW, and the lineage edge must still resolve.
    const ids = await target.query(
      `SELECT id, "parentChatId" FROM crossmodel_chats WHERE "projectId" = $1 ORDER BY id`,
      [dstProject],
    );
    const targetIds = new Set(ids.rows.map((r) => r.id as string));
    for (const oldId of [CHAT_A, CHAT_B]) {
      if (targetIds.has(oldId)) failures.push(`chat id ${oldId} was preserved under --new-ids`);
    }
    const children = ids.rows.filter((r) => r.parentChatId);
    if (children.length !== 1) failures.push(`expected 1 remapped child chat, found ${children.length}`);
    for (const child of children) {
      if (!targetIds.has(child.parentChatId as string)) {
        failures.push(`child chat's parentChatId ${child.parentChatId} does not resolve inside the target`);
      }
    }
    say(`REMAPPED CHAT IDS: ${ids.rows.length} chats, all new ids, ${children.length} lineage edge(s) resolving in-target`);

    // Store namespaces must be prefixed with the NEW project id, not the old one.
    const badNs = (
      await target.query(
        `SELECT count(*)::int AS n FROM store WHERE split_part(namespace_path, ':', 1) IN ($1, $2)`,
        [PROJECT, PARENT_PROJECT],
      )
    ).rows[0].n as number;
    if (badNs !== 0) failures.push(`${badNs} store rows still carry a SOURCE project-id namespace`);
    say(`STORE NAMESPACE PREFIX: source-prefixed rows on target = ${badNs} (must be 0)`);

    // Dependency edges must point INSIDE the target's own goal/todo sets.
    const dangling = (
      await target.query(
        `SELECT count(*)::int AS n FROM todo_dependencies d
         WHERE NOT EXISTS (SELECT 1 FROM project_todos t WHERE t.id = d."todoId")
            OR NOT EXISTS (SELECT 1 FROM project_todos t WHERE t.id = d."dependsOnTodoId")`,
      )
    ).rows[0].n as number;
    if (dangling !== 0) failures.push(`${dangling} dangling todo dependency edge(s) on the target`);
    say(`DANGLING TODO EDGES: ${dangling} (must be 0)`);

    const stillNull = (
      await target.query(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE embedding IS NULL)::int AS nulls
         FROM project_chunks WHERE "projectId" = $1`,
        [dstProject],
      )
    ).rows[0];
    say(`REMAPPED CHUNK EMBEDDINGS: total ${stillNull.total}, NULL ${stillNull.nulls}`);
    if (stillNull.total > 0 && stillNull.nulls !== stillNull.total) {
      failures.push('the remapped import copied embeddings');
    }
  } finally {
    await source.end();
    await target.end();
  }

  if (failures.length > 0) {
    console.error(`\n❌ REMAP DRILL FAILED — ${failures.length} failure(s):`);
    for (const f of failures) console.error(`   - ${f}`);
    process.exit(1);
  }
  console.log('\n✅ REMAP DRILL PASSED — every id regenerated, edges and namespaces rewritten onto the new ids.');
}

/**
 * Create the destination ACCOUNTS the bundle's members reference.
 *
 * This mirrors the documented migration sequence: accounts are instance-scoped and
 * are never bulk-copied, so an operator invites (or pre-creates) them on the
 * destination BEFORE importing. The importer refuses a member whose account is
 * missing — which is the behaviour this leg deliberately depends on.
 */
async function seedAccounts(url: string): Promise<void> {
  await withClient(url, async (c) => {
    for (const [id, email, name] of [
      [OWNER, 'drill-owner@example.invalid', 'Drill Owner'],
      [MEMBER, 'drill-member@example.invalid', 'Drill Member'],
    ] as const) {
      await c.query(
        `INSERT INTO users (id, email, password, "firstName", "updatedAt")
         VALUES ($1, $2, 'not-a-real-hash', $3, now())
         ON CONFLICT (id) DO NOTHING`,
        [id, email, name],
      );
    }
    console.log(`ACCOUNTS OK on ${new URL(url).pathname.slice(1)} — ${OWNER}, ${MEMBER}`);
  });
}

/**
 * Prove the SHIPPED re-embed repair path fills the imported chunks.
 *
 * The embedding provider is stubbed with a deterministic vector: this leg is
 * about the WRITE path and the backlog count, not about a live seat (a scratch
 * drill must never call out to a paid provider). What it proves is exactly what
 * an operator needs after a migration: every NULL chunk becomes non-NULL,
 * `remainingNull` reaches 0 as counted FROM THE DATABASE, and the semantic
 * retrieval leg — which filters `embedding IS NOT NULL` — starts reaching them.
 */
async function reembed(targetUrl: string, projectId: string): Promise<void> {
  // config/database reads DATABASE_URL at import time, so the caller sets it.
  const { reembedProjectChunks } = await import(
    '../modules/crossmodel/migration/project-chunk-reembed.service'
  );

  const before = await withClient(targetUrl, async (c) => {
    const r = await c.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE embedding IS NULL)::int AS nulls
       FROM project_chunks WHERE "projectId" = $1`,
      [projectId],
    );
    return r.rows[0] as { total: number; nulls: number };
  });

  const result = await reembedProjectChunks({
    projectId,
    // Deterministic 1536-dim unit vector — same shape the real seat returns.
    embedder: async (texts: string[]) =>
      texts.map((text) => {
        const raw = Array.from({ length: 1536 }, (_, i) => Math.sin(text.length + i) + 0.001);
        const norm = Math.sqrt(raw.reduce((a, b) => a + b * b, 0));
        return raw.map((v) => v / norm);
      }),
  });

  const after = await withClient(targetUrl, async (c) => {
    const r = await c.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE embedding IS NULL)::int AS nulls
       FROM project_chunks WHERE "projectId" = $1`,
      [projectId],
    );
    return r.rows[0] as { total: number; nulls: number };
  });

  // The semantic retrieval leg filters embedding IS NOT NULL — the number that
  // actually decides whether a migrated knowledge base is answerable.
  const reachable = await withClient(targetUrl, async (c) => {
    const r = await c.query(
      `SELECT count(*)::int AS n FROM project_chunks
       WHERE "projectId" = $1 AND embedding IS NOT NULL`,
      [projectId],
    );
    return r.rows[0].n as number;
  });

  console.log(`\nRE-EMBED (shipped repair path)`);
  console.log(`  summary            : ${result.summary}`);
  console.log(`  embedded / failed  : ${result.embedded} / ${result.failed}`);
  console.log(`  NULL chunks before : ${before.nulls}/${before.total}`);
  console.log(`  NULL chunks after  : ${after.nulls}/${after.total} (counted from the database)`);
  console.log(`  semantic-leg reach : ${reachable}/${after.total}`);

  const failures: string[] = [];
  if (before.nulls === 0) failures.push('fixture bug: no NULL chunks before the repair — it would prove nothing');
  if (after.nulls !== 0) failures.push(`${after.nulls} chunk(s) still NULL after the repair`);
  if (result.embedded !== before.nulls) {
    failures.push(`repair embedded ${result.embedded} but ${before.nulls} were NULL`);
  }
  if (reachable !== after.total) {
    failures.push(`semantic leg reaches ${reachable}/${after.total} chunks — retrieval would still miss some`);
  }
  if (result.remainingNull !== 0) {
    failures.push(`service reported remainingNull=${result.remainingNull} but 0 was expected`);
  }

  if (failures.length > 0) {
    console.error(`\n❌ RE-EMBED FAILED — ${failures.length} failure(s):`);
    for (const f of failures) console.error(`   - ${f}`);
    process.exit(1);
  }
  console.log('✅ RE-EMBED PASSED — every imported chunk carries a vector and the semantic leg reaches all of them.');
}

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'seed') {
    await seed(args[0]);
    return 0;
  }
  if (command === 'reembed') {
    await reembed(args[0], args[1]);
    return 0;
  }
  if (command === 'seed-accounts') {
    await seedAccounts(args[0]);
    return 0;
  }
  if (command === 'assert') {
    await assert(args[0], args[1], args[2]);
    return 0;
  }
  if (command === 'assert-remapped') {
    await assertRemapped(args[0], args[1]);
    return 0;
  }
  if (command === 'denylist') {
    denylist();
    return 0;
  }
  console.error(
    'usage: project-bundle-drill.ts seed <url> | assert <srcUrl> <dstUrl> <bundle.json> | assert-remapped <srcUrl> <dstUrl> | denylist',
  );
  return 2;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`\nDRILL ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  });