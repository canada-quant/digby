# Project bundles — reversible, project-scoped migration

> **Status: the capability is new.** Before this, a project could only leave an
> installation as part of a whole-database `pg_dump`, which is not a migration —
> restoring that into a populated destination produces a **clone of the source
> instance** (every other project, every user, the source's pairing and credential
> rows). This document describes the project-scoped path.

Relevant code:

| File | Role |
|---|---|
| `backend/src/modules/crossmodel/migration/project-bundle.tables.ts` | The **registry** — the one place that decides what a bundle may contain, plus `DENYLIST_REASONS`. |
| `backend/src/modules/crossmodel/migration/project-bundle.validation.ts` | **Pure** validation + transport codecs (`validateBundle`, `encodeRow`, `decodeValue`). Deliberately imports no database module so it is testable on any host — `config/database` parses the environment and exits the process when incomplete. |
| `backend/src/modules/crossmodel/migration/project-bundle.service.ts` | `exportProjectBundle()` / `importProjectBundle()` — the parts that need Prisma. Re-exports `validateBundle` for callers. |
| `backend/src/modules/crossmodel/migration/project-bundle.test.ts` | Pins the decisions (denylist both directions, embedding exclusion, scope/ordering invariants, format-version refusal) **and the four defects the scratch-DB drill found** (edge scopes, `Uint8Array` bytea, jsonb binding, hook remap order). DB-free: 23 cases, no database required. |
| `backend/src/scripts/project-bundle-drill.sh` + `src/scripts/project-bundle-drill.ts` | The **restore drill** — builds a disposable local pgvector cluster, applies the real migration chain, seeds a synthetic fixture and round-trips it through the shipped CLI. The receipt a migration record cites; see the audit runbook §8.1. |

---

## 1. What a bundle contains

One project row + everything that project owns, scoped by project / chat /
document id:

| Key | Physical table | Scope |
|---|---|---|
| `project` | `crossmodel_projects` | itself |
| `chats` | `crossmodel_chats` | `projectId` |
| `messages` | `crossmodel_messages` | chat ids |
| `chatFiles` | `chat_files` | chat ids (bytes → base64) |
| `generatedFiles` | `generated_files` | chat ids |
| `documents` | `project_documents` | `projectId` |
| `chunks` | `project_chunks` | document ids — **without `embedding`** |
| `members` | `project_members` | `projectId` |
| `goals` | `project_goals` | `projectId` |
| `todos` | `project_todos` | `projectId` |
| `schedules` | `coding_schedules` | chat ids — imported **disabled** |
| `hooks` | `event_hooks` | `projectId` — imported **disabled** |
| `settings` | `store` | the project's `':'`-joined namespaces (`<projectId>:settings`, `:context`, `:coding-project`, `:code-index`, `:learnings-index`, `:selfmerge`, `:brief`) — read from the rows that actually exist, not predicted. Ancestor namespaces are reported, never copied. |

## 2. What a bundle NEVER contains — and why that is not an omission

`DENYLIST_REASONS` in the registry carries the full justification per class. The
short version, because these are the ones people ask about:

- **Credentials** (`coding_credentials`, `model_endpoints`, `search_provider_configs`,
  `owner_question_secrets`) — these are encrypted under a key derived from the
  source instance's `JWT_SECRET`. The rows are portable; the *plaintext is not*.
  Copying them yields values that fail to decrypt on the destination with
  `Stored API key no longer decrypts (JWT_SECRET drift?)`. **Re-provision by hand.**
- **Pairing** (`connected_instances`, `cloud_link`) — copying these makes the
  destination believe it *is* the source instance and re-publish the same tunnel
  identity. The destination must pair itself (or stay unlinked).
- **Accounts** (`users`) — accounts are instance-scoped with password hashes and
  roles. Migration moves *projects*, not people. The importer **refuses** a bundle
  whose members' accounts do not already exist rather than silently dropping the
  member. **Organisation-level membership (`Membership`) is out of scope entirely** —
  a project bundle carries `project_members` (project RBAC) only, never org
  membership; an org-scoped deployment needs its orgs provisioned separately.
- **Instance config** (`system_setting`) — describes the instance, not a project.
- **Capability URLs / tokens** (`chat_share_links`, `chat_webhooks`) — re-mint on
  the destination instead of publishing the source's.
- **Run state** (`agent_runs`, `run_tool_receipts`, `run_journal_entries`) — a
  restored `running` row with a dead lease corrupts the destination.

Both directions are guarded: the exporter never reads these tables, and
`validateBundle()` **refuses an inbound bundle that contains them** (defence in
depth against a bundle produced by an older or forked exporter).

## 3. Embeddings are regenerated, never copied

`project_chunks.embedding` is `vector(1536)` produced by whichever Embeddings seat
the *source* used. Copy the vector into an instance whose seat differs and you get
a value that is structurally valid and **semantically wrong** — retrieval degrades
silently and nothing errors.

So the exporter drops `embedding` at the SQL level, the importer leaves it `NULL`
(the column is nullable as of migration `20261109211500_project_chunk_embedding_nullable`; before it, importing any chunk failed on a not-null constraint),
and the manifest sets `requiresReembedding: true`. Re-embed on the destination
before expecting KB-grounded answers to work.

> Note a real limitation: the source does **not** retain original document bytes
> (upload extracts text and discards the buffer), so chunk text is the only copy.
> Re-embedding works from that text; re-ingesting from originals is not possible.

## 4. Using it

### The operator CLI (preferred)

```bash
cd backend
# Export — read-only against the source.
npx tsx src/scripts/project-bundle.ts export <projectId> out/bundle.json

# Import — one transaction; refuses rather than half-restoring.
npx tsx src/scripts/project-bundle.ts import out/bundle.json --owner-user <userId> \
  [--new-ids] [--name "Trial copy"]
```

Exit codes: `0` success · `2` bad usage · `3` export failed · `4` import refused/failed.
`--new-ids` regenerates every id instead of preserving it (use it to place the project
*beside* an original on the same instance). Both legs print the per-table
expected/inserted counts, so a restore is verified rather than assumed.

A read-only planning pass is also available — it produces the count manifest an
operator inspects *before* exporting anything:

```bash
npx tsx src/scripts/project-bundle-manifest.ts <projectId> [outDir]
```

### From code

```js
const { exportProjectBundle } = require('.../migration/project-bundle.service');
const bundle = await exportProjectBundle(projectId);
fs.writeFileSync(`bundle-${projectId}.json`, JSON.stringify(bundle, null, 2));
```

Every statement is a `SELECT`. Nothing is locked beyond the individual reads, so an
export can be taken from a live instance. `bundle.manifest.rowCountsByTable` is the
verification anchor; `bundle.manifest.warnings` lists every faithfulness caveat
(disabled schedules/hooks, missing member accounts, user-space flag, re-embedding).

### Import (single transaction)

```js
const { importProjectBundle } = require('.../migration/project-bundle.service');
const report = await importProjectBundle(bundle, { ownerUserId, preserveIds: false });
```

Behaviour worth knowing before running it:

| Situation | What happens |
|---|---|
| Project id already exists | **Refused** with `preserveIds:true` (default). Pass `preserveIds:false` to import beside it. |
| Member account missing on destination | **Refused** — nothing is inserted. |
| Row count mismatch after insert | **Refused and rolled back** — a partial project is worse than none. |
| Bundle contains a denylisted table | **Refused** before any write. |
| Bundle `formatVersion` newer than this build | **Refused** rather than guessed at. |
| Schedules / hooks in the bundle | Inserted **disabled**, `nextRunAt` pushed 24 h out. |
| `shareToken`, `isUserSpace`, `isSupervisor`, `isProjectSupervisor`, `workspaceAt` | Not carried / cleared (see the warnings and the code comments). |
| Parent folder missing on destination | Project lands at folder root; noted in `report.notes`. |

`report.counts` gives `{ expected, inserted, ok }` per table — the thing to attach
to a migration record. `report.notes` lists everything the importer deliberately
changed.

## 5. Rollback

The bundle model makes rollback cheap **because the source is never modified**:

1. **Exporting is read-only.** Nothing on the source changes, so "rollback" of an
   export is *do nothing*.
2. **An import is one transaction.** A failed import leaves no partial project —
   rollback of a *failed* import is automatic.
3. **A successful import can be discarded** by deleting the imported project on the
   destination (its chats/documents/members cascade). Because the source rows were
   never touched, the destination can be wiped and re-imported at will.
4. **A cutover is a usage switch, not a data operation.** Repoint people; do not
   delete source projects. Keep the source readable until you are satisfied.

**NO-DELETE rule.** No step in this procedure deletes or deactivates source data.
If a runbook asks you to delete a source project to "complete" a migration, that
runbook is wrong — stop.

## 6. Known gaps (deliberately not papered over)

- **No HTTP route yet.** The CLI (`src/scripts/project-bundle.ts`) and the service are
  both usable today; a `POST /crossmodel/migration/export` route is the remaining
  follow-on, so an operator drives migrations from a shell rather than the API.
- **Import is parse-then-insert, not a bulk COPY.** Fine for a pilot-sized project;
  a multi-hundred-thousand-message project will be slow. Obvious follow-on:
  `COPY ... FROM STDIN` per table.
- **Vector columns are inserted as NULL, then repaired by a dedicated re-embed pass.**
  `project-chunk-reembed.service.ts` (`reembedProjectChunks`, metric kind
  `project_chunk_reembed`) fills NULL `project_chunks.embedding` rows for one project or
  for the whole instance. It embeds through the **pinned** spec
  (`authoritativeEmbedTargetSpec`), so the vectors land in the same space the live query
  leg searches and a hanging seat cannot stall the repair; every UPDATE is guarded by
  `AND embedding IS NULL` so a re-ingest that wins the race is never overwritten; passes
  are bounded (50 rows / 8-min deadline); and the remaining backlog is counted **from the
  database**, not from the loop counters. Kill switch
  `PROJECT_CHUNK_REEMBED_DISABLED=1`.

  This is deliberately a **separate** service from `embed-backfill.service.ts`, which is
  scoped to `digby_memory` only and has no `project_chunks` path — pointing it at a
  restored knowledge base does nothing. Retrieval skips un-embedded chunks
  (`embedding IS NOT NULL`), so until this pass runs the failure is a thinner answer set
  rather than a wrong one — which is exactly why it must be run, not assumed.

  Parking it: `reembedProjectChunks({ projectId })` after an import; omit `projectId`
  for a whole-instance sweep. The restore drill (`scripts/project-bundle-drill.sh` step 8)
  exercises this path and asserts `remainingNull` reaches 0 and the semantic leg reaches
  100% of chunks.
- **Coding workspace volumes are not bundled.** `digby_coding_workspaces` and
  `digby_coding_session_env` live on disk. Repo-backed projects re-provision via the
  workspace endpoints; otherwise rsync the volume. `workspaceAt` is cleared so the
  destination re-provisions rather than believing a worktree exists.
- **`repoUrl`/`githubLabel` travel with the project** but point at a GitHub account
  row that must exist (and decrypt) on the destination — see §2 on credentials.
- **Ancestor `store` namespaces are reported, not copied.** Settings inheritance
  from parent folders is preserved only for the project's own namespace; a project
  nested under a configured parent may read different effective settings.