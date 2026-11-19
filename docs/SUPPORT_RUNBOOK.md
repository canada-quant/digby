# Support runbook — customer self-hosted instances

> **Audience:** a support engineer or operator answering a ticket against a
> **customer's own** Digby instance (the `docker-compose.selfhost*.yml` stack).
> Not Digby's hosted fleet — for that see `docs/REMOTE_OPS.md`, `docs/BACKUPS.md`
> and `docs/FLEET_AUDIT_PLAYBOOK.md`.
>
> **Status:** every command here was read out of this repository at the paths
> cited. Where a procedure is *not* exercised by any automated gate, it says so
> instead of implying it is tested. Created for todo `63514e72` (Phase 3
> Enterprise productization).

The customer-facing install/update guide is `docs/SELF_HOST.md` (and its
byte-identical help-centre copy `frontend/content/help/self-host.md`). This
document is the **support-side** view: how to identify what a customer is
running, triage the common failures, and do an upgrade or rollback without
making it worse.

---

## 0. First: establish which of the two shapes you are on

Almost every support dead-end starts with assuming the wrong stack. There are
two, and they share no container names.

| | Hosted fleet (Digby's own) | Customer self-hosted |
|---|---|---|
| Compose file | `docker-compose.prod.yml` / `deploy-select.sh` | `docker-compose.selfhost.yml` (source) or `docker-compose.selfhost.published.yml` (images) |
| Backend container | `admin-backend-blue` / `admin-backend-green` | `digby-backend` |
| Rollback | `./rollback.sh` (nginx colour flip) | **not `rollback.sh`** — see §5 |
| DB | AWS RDS ca-central-1 | the customer's own `digby-postgres` container |

Ask the customer for:

```bash
docker ps --format '{{.Names}}' | sort
```

- `admin-backend-blue|green` → hosted fleet; this document is the wrong one.
- `digby-backend` / `digby-frontend` / `digby-postgres` → self-hosted; continue.

**`rollback.sh` in the repo root applies ONLY to the hosted blue-green stack.**
It flips nginx between colours using `/opt/crossmodel/.active-color`. On a
self-hosted box it will exit 1 (`No .active-color file found`) — that is correct
behaviour, not a broken tool. Do not try to make it work there.

---

## 1. Identify exactly what the instance is running

The build stamp is the single most useful fact in any ticket. It is answerable
three ways (all three documented in `docs/SELF_HOST.md` §"Checking which
revision an instance runs"):

```bash
# 1. what the running backend was BUILT from (no credentials needed)
curl -s http://localhost:8080/api/health | grep -o '"revision":"[^"]*"'

# 2. the same value straight off the image (works before the container starts)
docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' \
  "$(docker inspect --format '{{.Image}}' digby-backend)"

# 3. what the checkout on the host actually is
git -C /opt/digby rev-parse HEAD    # DIGBY_REPO_DIR if moved
```

`revision` is reported by `backend/src/app.ts` from `buildRevision()`
(`backend/src/modules/crossmodel/platform/build-revision.ts`).

**Interpreting a disagreement — this is the part that misleads support:**

- **`revision: null`** — the image was built without `DEPLOY_SHA`. The build is
  real, it just carries no provenance. Do **not** report "unknown version" as a
  fault; it is a missing stamp. The path that always sets it is
  `scripts/selfhost/auto-update.sh`, which exports `DEPLOY_SHA` after the
  fast-forward.
- **Image label agrees with the checkout, but `revision` disagrees** — the
  customer is running a container from an older image than the one on disk.
  They have not recreated the container. `docker compose up -d` (not
  `restart`) is what replaces it.
- **Published-image installs (`DIGBY_IMAGE_TAG`)** have no checkout at all.
  Skip check 3; compare the image tag instead:
  `docker inspect --format '{{.Config.Image}}' digby-backend`.

If all three are unavailable, the honest answer is "this instance's build is
not identifiable" — say that rather than guessing from `docker ps` uptime.

---

## 2. Health and log collection (the first five minutes)

```bash
# is the stack actually up, and is anything restart-looping?
docker compose -f docker-compose.selfhost.yml ps
# liveness + DB connectivity
curl -s http://localhost:8080/api/health
```

Per-service logs (container names are fixed in `docker-compose.selfhost.yml`):

```bash
docker logs --tail 200 digby-backend
docker logs --tail 200 digby-frontend
docker logs --tail 200 digby-worker
docker logs --tail 100 digby-migrate    # one-shot; a failed upgrade shows HERE
docker logs --tail 100 digby-caddy
docker logs --tail 100 digby-postgres
```

`digby-migrate` is the one-shot that runs `npx prisma migrate deploy`. The
**backend, relay and worker** each declare `depends_on: migrate` (the frontend
depends on `backend`, so it inherits the ordering indirectly). **A failed
migration therefore presents as "the whole stack won't come up"** — check
`digby-migrate` before anything else when an upgrade left the instance down.

Ask for `docker compose ps` + `digby-migrate` + `digby-backend` tails together.
Without the migrate log an upgrade ticket is not diagnosable.

---

## 3. Triage table — the failures that actually arrive

| Symptom | Most likely cause | Check | Fix |
|---|---|---|---|
| Stack won't start after upgrade | migration failed | `docker logs digby-migrate` | §5 rollback to the previous tag, then restore |
| Stack runs, 502 from Caddy | backend unhealthy / still starting | `docker logs digby-backend`; `curl localhost:4000/health` from inside the network | wait for `digby-migrate`, then backend |
| Chat answers nothing | **no model provider key** | `grep -E 'DEEPSEEK\|MOONSHOT\|ZAI\|DASHSCOPE' .env` | install at least one key (§`selfhost.env.example` "Required") |
| Double Checker always "skipped" | single-model instance — checker resolves to the lead's own model | `Account → Admin → Endpoints → Model roles` | **not a bug.** Point the checker at a different model, or accept the skip. `CHECKER_SAME_MODEL_GUARD_DISABLED=1` forces a same-model two-sample run |
| Login fails / session won't stick behind TLS | `COOKIE_SECURE` mismatch | `.env` | `COOKIE_SECURE=true` only with real HTTPS; `false` on LAN http |
| Redirect to wrong host | `SELFHOST_PUBLIC_URL` stale — frontend bakes `NEXT_PUBLIC_API_URL` at build time | `.env` vs address bar | fix `.env`, then **rebuild** `--build`, a restart is not enough |
| Everyone is a plain member, no admin surfaces | no account promoted — promotion is **fail-closed by default** (2026-11-11) | `docker exec digby-postgres psql -U admin -d admin_db -c "select email,role from users;"` | set `SELFHOST_ADMIN_EMAIL` to the operator's address and re-sign-in **while no usable admin exists**, or promote by hand (§ below). The first registered user is **not** an admin unless `SELFHOST_ADMIN_FIRST_SIGNUP=1` was set before signup. A deactivated/deleted admin does not block recovery |
| "not set up on this instance" on Integrations | feature keys unset | `Account → Admin → Setup` lists missing env names | install the keys; it is a config state, not an error |
| An abusive IP / account / guest must be blocked | — | `GET /api/crossmodel/admin/security/denylist` (admin) | `POST` the same path with `{subjectType, subjectValue, reason, permanent}`. Subjects: `account`, `guest`, `email`, `ip`, `cidr`. A temporary ban needs `expiresAt`; `permanent:true` means forever. Lift with `DELETE …/:id` — a **soft** revoke that keeps the row (who lifted it, when, why) as history. Takes effect at once on the process that wrote it, within 5 s elsewhere |

`Account → Admin → Setup` is the fastest triage surface on any self-hosted
instance: it names every unconfigured feature **and the env var still missing**,
so it usually ends the ticket without a log dive.

Promote an admin by hand (the documented escape hatch when the instance already
has an admin — `SELFHOST_ADMIN_EMAIL` only promotes while none exists):

```bash
docker exec digby-postgres psql -U admin -d admin_db \
  -c "UPDATE users SET role='ADMIN' WHERE email='them@example.com';"
```

---

## 4. Upgrade

### 4.1 Before anything — take a backup

**This step is not optional and the customer will skip it.** There are no
down-migrations in this repository (`backend/prisma/migrations/` carries only
forward migrations; there is no `down.sql` anywhere), so **an image rollback
does not roll back the schema.** The backup is the only path back.

```bash
docker exec digby-postgres pg_dump -U admin -d admin_db | gzip > digby-pre-upgrade-$(date +%F-%H%M).sql.gz
```

Also back up the coding-workspaces volume if the customer has uncommitted
session work: `digby_coding_workspaces`. Both are named in `docs/SELF_HOST.md`
§Backups.

> **Honest limitation:** the restore side of this for a self-hosted instance is
> *not* covered by any automated test in this repository, and
> `scripts/backup/digby-backup.sh` / `docs/BACKUPS.md` are written for Digby's
> **hosted** stack (RDS + S3 + AWS Backup), **not** a customer compose box.
> A self-host restore is `gunzip -c <dump>.sql.gz | docker exec -i digby-postgres psql -U admin -d admin_db` — correct by construction, never rehearsed. Say so if asked; do not
> claim it is a tested procedure.

### 4.2 Published-image installs (the common case)

```bash
cd digby
docker compose -f docker-compose.selfhost.published.yml pull
docker compose -f docker-compose.selfhost.published.yml up -d
```

Pin deliberately rather than tracking `latest`:

```bash
DIGBY_IMAGE_TAG=1.0.3 docker compose -f docker-compose.selfhost.published.yml up -d
```

Tag families (`docs/SELF_HOST.md` §Pinning a release): `latest`, `<version>`
(e.g. `1.0.3`), and `sha-<40-char-commit>` — the tightest pin.

### 4.3 Source installs

```bash
git pull
DEPLOY_SHA=$(git rev-parse HEAD) docker compose -f docker-compose.selfhost.yml up -d --build
```

`DEPLOY_SHA` is what makes step 1 answerable later. The `migrate` service
applies schema migrations on the way up — do not run `prisma migrate deploy` by
hand on a self-host box; the stack already does it and a manual run against a
half-migrated DB is worse than waiting.

> #### ⚠ A stale `migrate` image no-ops silently — verify it applied
>
> The migrations `digby-migrate` applies are **baked into that image at build
> time**, not read from the host checkout. If the migrate image is older than the
> backend image, it bundles an older migration set and prints:
>
> ```
> 136 migrations found in prisma/migrations
> No pending migrations to apply.
> ```
>
> …and **exits 0**. Nothing fails, the stack comes up healthy, and the backend
> serves against a schema that is however many releases behind — indefinitely.
> Measured on the reference deployment 2026-11-08: backend image built
> `2026-11-03`, host checkout at `11ea3ac4` with 149 migrations, database at
> **136** — five days of drift with a green stack. The same box had no
> `digby-selfhost-update.timer` installed and `auto-update.sh` defaults to
> `DIGBY_REPO_DIR=/opt/digby` while the tree lived at `/opt/crossmodel`, so
> nothing was ever going to catch up on its own.
>
> A customer symptom of this is confusing: `/api/health` is green, the UI loads,
> and only newer features fail — typically with Prisma's
> ``The table `public.<x>` does not exist`` in the backend log.
>
> **Two commands settle it.** Compare what the box has *applied* against what its
> *checkout* carries; the numbers must agree:
>
> ```bash
> # applied (what the DB actually has)
> docker exec digby-postgres psql -U admin -d admin_db -tAc \
>   "select count(*) from _prisma_migrations where finished_at is not null"
> docker exec digby-postgres psql -U admin -d admin_db -tAc \
>   "select migration_name from _prisma_migrations where finished_at is not null
>     order by migration_name desc limit 1"
>
> # available (what the migrate image is capable of applying)
> docker logs digby-migrate 2>&1 | grep -E 'migrations found|No pending'
> ls -d backend/prisma/migrations/*/ | wc -l     # the host checkout
> ```
>
> The `docker logs digby-migrate` line is the cheap check and it is the one that
> catches the silent no-op: it prints `N migrations found in prisma/migrations`.
> If that **N** is lower than the checkout's count, the image is stale.
>
> `-U admin -d admin_db` are the real role/database names
> (`docker-compose.selfhost.yml` hardcodes the `postgresql://admin:…@postgres:5432/admin_db`
> DSN in every service). Do **not** use `-U "$POSTGRES_USER" -d "$POSTGRES_DB"`:
> those are container-only env vars, unset in a host shell, so the command expands
> to an empty `-U`/`-d` and fails.
>
> If **available < checkout**, the migrate image is stale: rebuild it before
> upgrading —
> `docker compose -f docker-compose.selfhost.yml build migrate` then `up -d`.
> If **applied < available**, migrations are genuinely pending and the run above
> is what applies them. Never "fix" either case by copying SQL into `psql` by
> hand; that leaves `_prisma_migrations` wrong and the next upgrade fails
> differently.
>
> Also confirm something will keep the box current at all:
> `systemctl list-timers digby-selfhost-update.timer` — **no timer means no
> unattended updates**, and a `DIGBY_REPO_DIR` that does not match where the
> tree actually lives means the timer, once installed, would fail every run.

### 4.4 The sanctioned unattended path

`scripts/selfhost/auto-update.sh`, driven by
`deploy/selfhost/digby-selfhost-update.{service,timer}` (10-minute timer,
no-op when up to date). It **fast-forwards only** and **refuses a dirty
checkout** — that refusal is protection, not a fault. Knobs: `DIGBY_REPO_DIR`
(default `/opt/digby`), `DIGBY_BRANCH`, `DIGBY_COMPOSE_PROFILES`,
`DIGBY_UPDATE_FORCE=1` (hard-reset instead of bailing).

> **`DIGBY_REPO_DIR` alone is not sufficient under systemd.** A `Type=oneshot`
> gets **no `HOME`/`USER`**, so git cannot find `$HOME/.gitconfig` and ssh cannot
> find your key; and a checkout owned by a different user than the unit runs as
> fails with `detected dubious ownership`, which needs a **system-wide**
> `safe.directory` (`/etc/gitconfig`), not `--global`. Both are required for the
> unit to work at all — see **§8.3**.

A failed `docker compose up -d --build` now **resets the checkout to the
pre-update revision** and exits non-zero, so the next fire retries instead of
reporting `up to date` forever on a stale image.

If a customer's ticket is "it updated itself and broke", the timer is the
suspect: `systemctl list-timers digby-selfhost-update.timer` and
`journalctl -u digby-selfhost-update.service -n 100`.

### 4.5 Version support, support windows and end-of-life

**There is no version EOL table in this repository, and this section does not
invent one.** That is a deliberate, stated position rather than an omission:
what a customer is owed is carried by their **contract and licence token**, not
by a product-version matrix. Read this before answering "is version X still
supported?"

#### What actually identifies a version

`GET /api/health` reports `revision`, the exact commit baked into the image
(`org.opencontainers.image.revision`). It is the only version identity the
software itself can prove — a tag is a label someone applied, a revision is
what is running. Published installs choose their version with
`DIGBY_IMAGE_TAG` (default `latest`); the registry serves these families:

| Tag family | Example | Meaning |
|---|---|---|
| `<version>` | `1.0.3` | a released version |
| `sha-<40-char commit>` | `sha-139c1b10…` | the tightest pin: exact source |
| `latest` | — | newest release; advances on every `v*` tag push |
| `*-build` | `1.0.3-build` | build-stage image |

Measured 2026-11-08 against `ghcr.io/canada-quant/digby-backend`: `1.0.0`,
`1.0.1`, `1.0.2`, `1.0.3`, `latest` and their `sha-…` tags all resolve for an
**anonymous** pull. A pin does not expire.

#### What upgrade support is actually tested

`install-smoke.yml` in `canada-quant/digby` installs the **previous** release,
registers an admin account, upgrades that same instance to the release under
test, and asserts the pre-upgrade account can still log in. It fires on
`release: published`, on manual dispatch, and on a **weekly** cron
(`17 5 * * 1`). The continuously-tested window is therefore **one release
back** — not "any version to any version". There are no down-migrations
(`down.sql` count = 0), so an upgrade is one-way for the schema.

#### Where the support commitment actually lives

| Question | Answer source |
|---|---|
| Is this customer owed support, and how fast? | licence token `support.tier` (`none`/`standard`/`priority`/`premium`), `support.until`, `support.slaHours` |
| When does entitlement stop? | `expiresAt` + a **30-day** grace window (`EXPIRY_GRACE_DAYS = 30`); after it entitlements are gone, but the seat cap enforces throughout |
| Security notification and patched-release window | commercial licence only (`LICENSE-COMMERCIAL.md`); AGPL users are owed no such commitment |
| Is a specific old version still supported? | the signed agreement — not this repo |

`unsupported version` in `licence.token.ts` is a **token payload** version
(`p.v !== 1`), *not* a product version — a customer on an old release is not
rejected by it. And an instance with no licence is a complete product (§6).

#### Withdrawn releases

`v1.0.0` was withdrawn and must not be installed (`SELF_HOST.md` → *Pinning a
release*). It was withdrawn for content, not because a support window elapsed.
No other release has been retired, and none carries an announced end-of-life
date.

> **If the business wants a real version-support commitment** ("we support the
> last N releases for M months"), that is an owner decision with a staffing
> consequence and needs a matrix maintained at release time. Until one is
> issued, support answers from the contract — and this section is the reason.

---

## 5. Rollback

**There is no rollback script for the self-hosted stack, and `rollback.sh` is
not it** (see §0). Rollback is "run the previous image/tag", done by hand.

### 5.1 Image rollback (published installs)

```bash
# 1. find the previous tag — ask, or read it from the image list
docker images | grep -E 'digby-(backend|frontend)'

# 2. bring the stack up on that tag
DIGBY_IMAGE_TAG=<previous-version> \
  docker compose -f docker-compose.selfhost.published.yml up -d
```

### 5.2 Source rollback

```bash
git checkout <previous-sha>          # or the previous release tag
DEPLOY_SHA=$(git rev-parse HEAD) docker compose -f docker-compose.selfhost.yml up -d --build
```

### 5.3 THE SCHEMA DOES NOT ROLL BACK

**This is the single most important support fact in this document.**

`prisma migrate deploy` is forward-only, and this repository ships **no down
migrations** (verified: no `down.sql` under `backend/prisma/migrations/`). So:

- New code + old schema → usually fine, migrations were applied.
- **Old code + new schema → undefined behaviour.** It may work, it may 500.
- Therefore an image rollback is only safe if the rolled-back release predates
  any migration the newer one applied.

Decide by asking: **did the upgrade include a migration?** Compare
`backend/prisma/migrations/` between the two revisions. If it did, a rollback
needs the pre-upgrade dump restored *first* —

```bash
gunzip -c digby-pre-upgrade-<TS>.sql.gz | docker exec -i digby-postgres psql -U admin -d admin_db
```

— which discards everything written since the backup. **Say that out loud to
the customer before doing it.** When the choice is "restore from last night" vs
"fix forward", fixing forward is usually right on a customer instance; a data
loss they did not agree to is never the support engineer's call.

> **Gap, stated:** the self-host **rollback** path remains unrehearsed — treat
> every rollback as a first-time procedure on that box, take the dump first, and
> do not promise a tested outcome.
>
> The self-host **restore** half is no longer prose: `scripts/backup/edge-restore-drill.sh`
> is that rehearsal with the acceptance checks moved inside it (row-count parity,
> pgvector present, zero null embeddings, source untouched), and it exits non-zero
> on any of them. Run it before you need it:
>
> ```bash
> # The self-host compose network does not publish 5432, so dump from inside the
> # database container (SOURCE_DOCKER_CONTAINER is only ever SELECTed):
> sudo SOURCE_DOCKER_CONTAINER=digby-postgres ./scripts/backup/edge-restore-drill.sh --docker
> ```
>
> Passwords are redacted from everything it prints, so its output is safe to
> paste into a ticket or to leave in `journalctl -u`.
>
> A drill that has never been run on *this* box still proves nothing — the script
> makes it cheap and unambiguous, not automatic.

### 5.4 After a rollback

Re-check §1 — confirm `revision` / image tag actually moved. A `docker compose
up -d` that silently kept the old container looks identical in `docker ps`.

### 5.5 Worked example — the admin account-security migration (`20261108220000`)

The general rule is §5.3: the schema does not roll back. This one migration is
the case where an image rollback is safely possible **without** restoring a
dump, and it is worth knowing exactly why — it is the shape you check for
before promising a customer anything, and it is the shape to aim for when
writing a new migration.

Source: `backend/prisma/migrations/20261108220000_admin_user_security_controls/migration.sql`
(merged 2026-11-08). It adds provenance columns to the admin "switch this
account off" control, so the database can answer **who** locked an account,
**why**, and **when**.

> **Honest scope, stated up front:** the deactivation path **writes** these
> columns, but as of 2026-11-09 **nothing reads them for the admin UI** —
> `getAdminUsers` (`crossmodel.controller.ts`, the `/admin/users` list) selects
> `isActive` and never the three provenance columns, and there is no provenance
> display in the admin tab. So today this is a **database-level audit trail**,
> queryable in SQL, not a list column an operator will see on screen. Do not
> promise a customer "the admin page shows who locked it" until a reader ships.
> This matters for a rollback: dropping the columns loses a record that only
> SQL currently surfaces.
>
> **Nothing is backfilled, so the trail starts 2026-11-08.** Accounts locked
> *before* this migration keep `deactivatedBy = NULL` and
> `deactivationReason = NULL` permanently, and there is no retrospective path
> to recover them — the actor was never recorded anywhere. Do not offer a
> "fill in the history" job; there is nothing to fill it from.
>
> **The migration's own header overstates this.** Its `ROLLBACK` comment says
> the reader that degrades is "the admin UI's why/who/when display". That
> display has never existed. Nor can the comment simply be corrected in place:
> `20261108220000` is an **already-applied** migration, and this repository's
> rule is that an applied migration file is never edited — the repair is a
> **NEW** migration. That rule is pinned for the outage migration
> `20261101234500` by `migration-schema-parity.test.ts` (an applied checksum,
> `79d1ee28…`); this file is not itself checksum-pinned, so the rule is policy
> and `_prisma_migrations` bookkeeping rather than a gate that would fail CI.
> Read the comment as intent, not as shipped behaviour; this section is the
> accurate statement.

#### What it changes

Three nullable columns on `users`, plus one **partial** index:

```sql
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "deactivatedAt"      TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deactivatedBy"      TEXT,
  ADD COLUMN IF NOT EXISTS "deactivationReason" TEXT;

CREATE INDEX IF NOT EXISTS "users_deactivatedAt_idx"
  ON "users" ("deactivatedAt")
  WHERE "deactivatedAt" IS NOT NULL;
```

**Additive and nullable — that is the whole reason it is rollback-safe.** No
`NOT NULL`, no `DEFAULT`, no backfill, no `DROP`, no `UPDATE`, no table rewrite.
Every pre-existing row keeps `deactivatedAt = NULL`, and NULL is a real state
here meaning *"never switched off"*, not *"data missing"* — inventing a
deactivation date for accounts nobody locked would be a guess recorded as a
fact.

So this is the **documented exception** to §5.3's "old code + new schema →
undefined behaviour": a rolled-back build never selects these columns, so it
ignores them and runs exactly as before. The index costs it nothing.

The partial index is also deliberate: only the (rare) switched-off rows are
indexed, so the admin user list never scans the active majority.

#### Rollback order — code first, then SQL

For **any** migration the order is: snapshot, then roll the application back,
then (only if you must) roll the SQL back. Reversing the last two is the trap.

1. **Snapshot first** — §4.1, not optional, and say so to the customer.
2. **Roll the application back** to the pre-migration revision (§5.1 / §5.2).
3. **Only then, if at all**, drop the index and the three columns.

Why: the *previous* build ignores these columns, so it is happy either way. The
*new* build writes them — deactivating issues **one** `prisma.user.update`
against `users` that sets `isActive`, `deactivatedAt` and (on a first
deactivation) `deactivatedBy` + `deactivationReason` in a single statement —
one multi-column `UPDATE`, not a lone timestamp write. Drop the columns while
the new build is still serving and **every** deactivation fails with **P2022
(column does not exist)** until the code catches up. Code first, schema second.

Dropping the three columns is lossless for *behaviour* — `users.isActive`
already existed and is still enforced at login and at refresh, and the admin
list falls back to `isActive` alone. What you lose is the **history**: who
locked each account, why, and when. That record is not reproducible, so if a
customer needs it, keep the columns (they are harmless) rather than dropping
them.

> **Snapshot / restore caveat:** for *this* migration you do not need the
> restore. The dump in step 1 is still mandated by §4.1 as the general rule,
> and §5.3's warning stands in full for any migration that is **not** additive —
> and for any that backfills a column, adds a `NOT NULL` without a default, or
> drops or renames anything. Check the `.sql` for those before choosing.

#### The lifecycle these columns support

Useful to support because the states look confusing from outside.

**Deactivation records provenance once.** Deactivating writes
`isActive = false`, `deactivatedAt = now`, `deactivatedBy = <admin>`, and
`deactivationReason` (truncated to 500 chars, or NULL when no reason was given).

**Re-running a deactivation is idempotent on the evidence, not on the work.**
On an already-inactive account the path keeps the **existing**
`deactivatedAt` / actor / reason — that record is evidence, so a second admin
clicking "deactivate" again must not rewrite who really did it — but it **does
re-run the revocation**. A repeat is a deliberate *"make sure it is really
off"*, so the side effects are re-applied rather than skipped. Both properties
are pinned by tests, so a "cleanup" that drops either one fails CI.

> **One case where the timestamp is NOT original, and you must not misread it.**
> The anti-rewrite rule preserves an existing `deactivatedAt`; it cannot
> invent one that never existed. An account locked **before** this migration
> has `deactivatedAt = NULL`, so the first re-run **fills it with the re-run
> time** — the code is `target.deactivatedAt ?? new Date()`. The actor and
> reason stay NULL, because those are only written on the transition from
> active. So for a pre-migration lockout, `deactivatedAt` is *"when an admin
> last re-asserted the lockout"*, not *"when the account was locked"*. Date the
> real lockout from the audit ledger, not from this column.
>
> **This column does not drive revocation.** Revocation is computed from the
> wall clock: `revokeAllUserAccess` writes the cutoff as
> `Math.floor(Date.now() / 1000) + 1` (`account-security.service.ts:175`), and
> neither `middleware/auth.ts` nor `password-change-cutoff.ts` reads
> `deactivatedAt` at all. So a filled-in timestamp never weakens or extends the
> lockout — it only affects what an operator *reads*. (Ignore the
> `schema.prisma` comment implying this column anchors the cutoff; that framing
> is wrong for the same reason.)

**Reactivation does not resurrect any session.** Switching the account back on
clears all three provenance columns (the account is no longer off, so a stale
`deactivatedAt` would make the admin list assert something untrue; the audit
ledger keeps the history) and **mints no credentials**. The refresh-token rows
were deleted at deactivation and are *gone* — reactivation does not recreate
them, the user signs in again. The access-token cutoff is deliberately left in
place: it only rejects tokens issued *before* it, so signing in afterwards
works normally.

> **The one partial outcome to expect, and how to retry it.** Both deactivation
> and an admin password reset revoke in a load-bearing order: **refresh rows
> are deleted first**, then the access-token cutoff is written at *now + 1
> second*, then live runs are cancelled. The order is not cosmetic — a
> refresh call already in flight could otherwise mint a token with an `iat`
> *after* the cutoff and survive the lockout.
>
> The cutoff lives in Redis. **If Redis is unavailable, the account is still
> locked and the refresh rows are still revoked, but live access tokens are
> not** — the operation reports ``accessTokensCutOff: false`` rather than
> claiming success. That honesty is the correct behaviour, so do not treat it
> as a failure: the admin UI shows the partial result, and a device holding a
> live token keeps working until it expires (15 min: `JWT_EXPIRES_IN=15m` in
> every shipped compose file — it was `7d` until 2026-11-17, which meant a
> leaked access cookie outlived logout by a week).
> **Tell the customer that plainly.** The remedy is to **re-run the
> deactivation once Redis is healthy** — see the idempotent re-revoke above;
> the frozen provenance is left alone and the revocation is re-applied.

**Last-administrator protection.** Deactivating the last active administrator is
refused, and the refusal is re-checked *after* the write (a concurrency guard):
if two admins switch themselves off simultaneously, the write is reverted and
the instance is never left with nobody who can administer it. The guard counts
both admin classes — `role = 'ADMIN'` and, on production only, the owner
e-mail fallback. On a self-hosted instance the owner-email leg is deliberately
absent, so a self-host must keep a real `ADMIN` row active.

Deactivation never deletes user data — the rows stay, only the switch and the
credentials change, and it is reversible by construction. That is the answer
when a customer asks whether locking a departed employee destroys their work.

### 5.6 Automatic security containment — rollback and operating notes

The attack-BREADTH detector can contain an identity **automatically**, so it
needs a rollback path that does not depend on a deploy. Full note:
**`docs/SECURITY_CONTAINMENT_ROLLOUT_2026-11-09.md`** — read it before changing
or rolling back any containment slice.

First move, no deploy required:

```bash
SECURITY_AUTO_CONTAINMENT_DISABLED=1   # then restart the backend container
```

It stops the **automatic action only**. Detection, telemetry, redacted alerts
and every **manual** admin control keep working — a kill switch must never leave
an operator powerless. The slices carry **no migration**, so §5.3 does not apply
to them; roll the application back per §5.1 / §5.2. Rollback does **not**
un-revoke a session already revoked — a wrongly contained user signs in again.

Two things support must not misread: a quiet detector (`security_attack_observe`
returning **0 rows/24h**) is the **correct resting state**, not a broken arm; and
the **guest arm is deliberately unwired** — the guest session id is not a
verified identity (query/body shadow the cookie, and the id is an unsigned
shape-checked UUID), so no guest can be auto-contained today.

---

## 6. Support entitlements — what a licence does and does not do

Full procedure: `docs/ENTERPRISE_LICENSING.md`. What support must know:

**An instance with no licence is a complete product.** `resolveLicence`
(`backend/src/modules/crossmodel/org/licence.service.ts`) returns `NO_LICENCE`
for a tenant with no row: **every entitlement allowed, unlimited seats, nothing
gated.** So "the customer has no licence" is *never* an explanation for a
feature being unavailable — look at configuration instead. Getting this backwards
is the most expensive mistake available here.

| State | Meaning | Entitlements | Seat cap |
|---|---|---|---|
| `unlicensed` | no row | everything allowed | unlimited |
| `licensed` | token verifies | granted by the token | enforced on **new** seats |
| `degraded` | row exists, token does not verify | grace window only, if expired | still enforced |

- **Grace window is 30 days** (`EXPIRY_GRACE_DAYS`). Inside it the tenant keeps
  entitlements; past it they are gone. The seat cap enforces throughout — a
  lapsed tenant cannot grow for free.
- **Overage never removes a person.** The cap refuses *adding* a seat. No
  existing member is deactivated, downgraded or hidden. `seats.overage` is
  reported for reconciliation.
- **Only (re)configuration is gated, never login or message-send.**
  `requireLicenceEntitlement` is called from admin mutation paths only. An
  Enterprise tenant with a lapsed contract keeps working; it just cannot change
  SSO/SCIM/SIEM/audit settings until it renews. This is deliberate — gating
  login would make our billing system cause an outage.

**Which entitlements actually gate a surface today** (the other two are sellable
but unwired, and refusing nothing):

| Entitlement | Gated? | Where |
|---|---|---|
| `sso.oidc`, `sso.saml` | yes | `org-sso.routes.ts` |
| `scim.provisioning` | yes | `scim-tokens.routes.ts` |
| `audit.siem` | yes | `audit-sink.routes.ts` |
| `audit.export` | yes | `audit.routes.ts` |
| `branding.whitelabel` | yes | `org-branding.routes.ts` |
| `rbac.advanced` | **no** | deliberately ungated |
| `deployment.airgap` | **no** | no surface yet |

### Reading a customer's licence state (support needs `licence:read`)

```http
GET /api/crossmodel/orgs/:orgId/licence
GET /api/crossmodel/orgs/:orgId/licence/entitlements
```

`licence:read` is held by **OWNER, ADMIN and BILLING** — seats and support terms
are commercial facts the payer may see. **No read route ever returns the token.**

Installing or removing a licence is `licence:manage` — **OWNER alone**, and it
binds the company commercially. A support engineer should not hold it; walk the
customer's owner through it:

```http
PUT    /api/crossmodel/orgs/:orgId/licence          { "token": "DGL1.…" }
POST   /api/crossmodel/orgs/:orgId/licence/preview  { "token": "DGL1.…" }   # writes nothing
DELETE /api/crossmodel/orgs/:orgId/licence
```

Always `preview` first — `tenantMismatch: true` names the tenant the token was
actually issued for, which catches a token pasted from the wrong customer file.
A token that does not fully verify is **rejected, not stored**, so a bad paste
leaves the existing licence untouched.

> **Honest gaps** (`docs/ENTERPRISE_LICENSING.md` §8): no hosted issuance
> service, no revocation list, no HSM/KMS custody, and key rotation is manual
> and invalidates every installed licence at once.
>
> **A customer-facing licence UI DOES exist — do not repeat the older claim
> that it does not.** It is **Account → Admin → Licence**
> (`frontend/app/crossmodel/account/LicenceSection.tsx`, mounted at
> `AdminTab.tsx`, `section === 'licence'`). Coverage is asymmetric: the
> **licensed** branch has a real-DOM render test
> (`LicenceSection.licensed.test.tsx`); the **unlicensed** branch is pinned by a
> source-level contract test (`LicenceSection.test.tsx` — node-environment
> vitest, no jsdom, so it asserts the contract at source level rather than
> rendering). Do not call that "render tests for both branches". What the screen
> does NOT give a customer is issuance: it previews and installs a token an
> operator mints out of band, and shows entitlements. So: tell a customer to
> open Account → Admin → Licence to *install and inspect* a licence; never tell
> them the screen does not exist, and never imply they can *issue* one from it.

---

## 7. Edge pairing (Self-Hosted → Cloud)

An instance paired to a cloud Digby reports its tenant and entitlements over
`GET /instances/self`. Contract: `docs/DIGBY_EDGE_CONNECTED_FEATURES.md`;
walkthrough: `docs/DIGBY_EDGE_TESTING.md`.

Support-relevant facts:

- **Pairing is authenticated registration, not a licence.** An unpaired edge is
  fully functional. `docs/DIGBY_EDGE_CONNECTED_FEATURES.md` §5 lists which
  features genuinely *require* pairing — most do not.
- **Entitlement sync REPORTS; it does not enforce on the edge.** Edge-side
  enforcement continues to read the edge's own licence row.
- **Revocation is immediate and parity-safe**: a revoked token and an unknown
  token return the *same* 401 body, so the endpoint cannot be used to enumerate
  valid instances. Revoking twice is idempotent.
- **`attributed: false`** means the instance is bound to no tenant — it predates
  the binding migration or was paired before an org existed. **There is no route
  to bind it retroactively**; the customer must re-pair. Do not promise an admin
  fix for this.

### Verifying a pairing on a box

`scripts/framework-audit/probe-edge-pairing.js` mints its own throwaway org,
exercises the real HTTP + database surface, and deletes the fixture. Run it with
the runner, which resolves the backend container for **either** stack shape:

```bash
bash scripts/framework-audit/prodq.sh probe-edge-pairing.js
```

Grep the verdict — `EP|VERDICT|PASS|22/22` on a healthy instance. **A failing
run now names its arms** (`…|failed=self_unlicensed_permissive`), and a failing
arm's own line carries `|CHECK=FAIL`; before 2026-11-08 a failing arm printed
only its diagnostic and the verdict named nothing. If you see a bare diagnostic
in an old ticket, that ticket cannot tell you which arm failed — re-run it.

`EP|licensed_arm|SKIPPED|no_signing_key_fails_closed` is **expected and not a
failure**: minting a valid token needs the licensing CA private key, which was
deliberately discarded, so the licensed branch is unreachable live and fails
closed. It is a `log()`, not a check — which is why the denominator is 22.

---

## 8. Reference deployment (the self-host baseline we actually run)

`digby.example.test` is Digby's own **self-hosted** reference deployment, and it is
also fleet **box C** — the one that exercises the Edge pairing path against a
real self-hosted stack rather than the hosted blue-green pair.

What is materially different about it, and why support should care:

- It runs the self-host compose stack with its **own postgres** — there is
  **no `admin-backend-blue|green` container on it at all**. This is a different
  stack, not an older build. Any tool that resolves only the blue/green pair
  reports "no container" here; `prodq.sh` now falls back to the self-host names
  (§7). **That fallback is new** — before it, every probe on this box died at
  container resolution and produced no verdict for reasons unrelated to the
  feature under test.
  **Get the name right — the container and the image differ.** The backend's
  container is **`digby-backend`** (that is what `docker-compose.selfhost.yml`
  sets via `container_name:`); **`digby-selfhost-backend` is the IMAGE name.**
  Measured on the reference box 2026-11-08: `docker ps … | grep -x
  digby-selfhost-backend` → `NO_MATCH`. `prodq.sh` therefore tries
  `digby-backend` FIRST, then `digby-selfhost-backend`. When a probe reports it
  cannot find the container, run `docker compose -f docker-compose.selfhost.yml
  ps` and use the name in the SERVICE column — never guess from an image tag.
- Its build provenance comes from `GET /api/health` `revision` (§1), not from a
  deploy run. A deploy **run conclusion does not describe a self-hosted box**:
  the deploy job syncs the script tree to `/opt/crossmodel` independently of the
  image rollout, so a *failed* image build can still leave a *newer* script on
  disk, and a *green* deploy can leave a stale container. **Hash the deployed
  file and compare it with `git show origin/main:<path> | sha256sum` before
  believing any verdict from it — in either direction.**

### 8.1 Where the stack actually lives (three roots, not one)

Measured on the reference box 2026-11-08 — support must not assume any of these
three are interchangeable:

| Root | What it is | Is it a git checkout? |
|---|---|---|
| `/opt/crossmodel` | the tree the hosted `deploy-blue-green.sh` **rsyncs** (`COMPOSE_DIR`) | **no** |
| `/opt/digby-selfhost` | the **live self-host compose root** — `docker inspect` reports `config_files=/opt/digby-selfhost/docker-compose.selfhost.yml` on every `digby-*` container | **yes — since 2026-11-08** (was `no`; see §8.3) |
| `/opt/digby` | the default in `deploy/selfhost/*.service` and `auto-update.sh` | **does not exist** |

The running stack is therefore driven from `/opt/digby-selfhost`, carrying its
**own root-owned `.env`** (9 keys, including `SELFHOST_PUBLIC_URL` /
`SELFHOST_BIND_ADDR` / `SELFHOST_PORT` / `SELFHOST_ADMIN_EMAIL`). Do **not**
build from `/opt/crossmodel`: it holds the *hosted* `.env` (78 keys) and a
different `deploy/selfhost/Caddyfile`. Both relative bind mounts in the compose
file (`./deploy/selfhost/Caddyfile`, `./branding`) resolve against the compose
root, so building from the wrong root silently swaps the live Caddyfile.

`name: digby-selfhost` is pinned **inside** the compose file, so the project
name and the named volumes (`digby-selfhost_digby_postgres_data`, …) are
unchanged by *which directory* you run from — the data survives. That is what
makes a rebuild safe; it is not permission to rebuild from the wrong tree.

### 8.2 Reference deployment — verified state (2026-11-08)

A full rebuild + re-probe was run on the box and **passed**:

- Rebuilt from main `8de1c202`, proven by an aggregate manifest over the build
  inputs (`2746` files, sha256 `c884696a…`) computed on **both** the box and
  `origin/main` and compared equal — not inferred from `.deploy-sha`.
- New image ids: backend `8943e28c58d6`, worker `9916d4f95ba3`, relay
  `d4856b92785b`, migrate `c80dcada0490`, frontend `26b1e6b3dcd1`.
  `org.opencontainers.image.revision` = `8de1c202…` on the backend image.
- `digby-migrate` then reported **`149 migrations found`** (it previously said
  136 and no-opped — the exact §4.3 silent failure). Applied = 149, unfinished =
  0, checkout = 149.
- `EP|VERDICT|PASS|22/22` — with the probe file byte-identical to main
  (`a9296e36…`) **and** the runner byte-identical to main (`510caeb2…`). The
  eight org-binding arms that had been failing (`org_stamped`,
  `self_attributed`, `self_unlicensed_permissive`, `self_revoke_idempotent`,
  `unattributed`, `list_shows_org`, `audit_paired`, `audit_revoked`) all pass.

> **Both hashes matter.** A verdict from a stale *probe* and a verdict from a
> stale *runner* are two different false results. On first attempt this box
> returned `22/22` through a runner reading `17604dbd…` — an older copy that
> predates the `|| rc=$?` cleanup fix and could not name `digby-backend`. The
> verdict was only accepted after re-running with main's runner installed.

> **Gap, stated:** no document previously named this deployment at all, and its
> pairing verdict path had been **unproven**. It is now captured (§8.2). The
> remaining gap is not the verdict — it is that **nothing keeps the box current
> unattended** (§8.3).

### 8.3 Keeping the box current — the unattended update path (CLOSED 2026-11-08)

`deploy/selfhost/digby-selfhost-update.{service,timer}` drive
`scripts/selfhost/auto-update.sh`, whose first act is `git fetch origin "$BRANCH"`.
A **source-rsync-provisioned** box (which this one is) shipped with no `.git` and no
repository credential, so the unit failed `status=128` on every fire and the timer was
deliberately left `disabled`. **That is now fixed and proven**; this section is the
procedure and the evidence.

#### Why the published-image path was NOT used

The obvious fix — point the box at the published ghcr.io images — is **wrong for this
box**, and measurably so:

| | published images | box C |
|---|---|---|
| built from | public tree `3b8e98bc` | private main |
| migrations | **145** | **149** |
| `20261108080000_phase3_edge_org_binding` | **absent** | present |

`23fa8256` (the Edge↔cloud tenant binding) is **not an ancestor of** the public source
`3b8e98bc`, and the published `latest` predates it. Adopting published images would move
the box **backwards across a schema boundary** and re-break the eight org-binding probe
arms that §8.2 just got green. The running stack also has no `image:` refs to swap at
all — every application service `build:`s from the tree. So box C takes the **deploy-key
route**; a *customer* box installed from `install.sh` legitimately uses published tags
(§4.2) and does not share this fault.

#### What was provisioned

1. **Read-only deploy key.** `ssh-keygen -t ed25519` on the box →
   `~root/.ssh/digby-selfhost-deploy`, public half registered on the private repo as a
   deploy key with **`read_only: true`**. Least privilege: it can fetch, never push.
2. **Host key verified, not learned blind.** `ssh-keyscan` output is checked against the
   fingerprints GitHub publishes at `https://api.github.com/meta`
   (`SHA256_ED25519` / `SHA256_RSA`) **before** anything is written to `known_hosts`.
   > Gotcha: `api.github.com/meta` publishes the **bare** base64 (`+DiY3wvv…`) while
   > `ssh-keygen -lf` prints it prefixed `SHA256:`. Comparing the raw strings refuses a
   > perfectly good host key — strip the prefix on both sides.
3. **A real checkout** at `/opt/digby-selfhost` (`git init` + `origin` =
   `ssh://git@github.com/example-org/crossmodel.git`), reset to the revision the running
   images were built from so the first update is a clean fast-forward.
4. **Operator state excluded locally**, in `.git/info/exclude` — **not** `.gitignore`:
   `.env`, `.env.local`, `.deploy-sha`, `.admin-credentials`, `branding/`. These are
   properties of the box, not of the source tree.
   > This matters: `auto-update.sh` **refuses to run on a dirty tree**. Any untracked
   > file left in the checkout (the provisioning script itself was the first offender)
   > makes the timer fail forever with `ERROR: working tree has local changes`.
   > `git status --porcelain` must print **nothing**.

#### Two unit defects that only appear under systemd

Both were measured on this box, and neither is visible by running the script by hand:

1. **systemd gives the oneshot no `HOME`.** A `systemd-run` probe printed `HOME=[]`.
   Without `HOME`, git never reads `$HOME/.gitconfig` and ssh never finds
   `$HOME/.ssh/config` or the identity file. Fixed by `Environment=HOME=/root` in the
   drop-in.
2. **`dubious ownership`.** `/opt/digby-selfhost` is owned by `ubuntu`; the unit runs as
   `root`. Because of (1), a `git config --global safe.directory` is **useless here** —
   it lives in a file git cannot find. It must be written **system-wide**:
   `git config --system --add safe.directory /opt/digby-selfhost` → `/etc/gitconfig`,
   which git reads regardless of `HOME`.

The drop-in `/etc/systemd/system/digby-selfhost-update.service.d/10-digby-repo-dir.conf`
carries all of it, and **must** reset `ExecStart=` before setting it — the shipped unit
points at `/opt/digby`, which does not exist on this box:

```ini
[Service]
Environment=DIGBY_REPO_DIR=/opt/digby-selfhost
Environment=DIGBY_BRANCH=main
Environment=HOME=/root
Environment=USER=root
ExecStart=
ExecStart=/opt/digby-selfhost/scripts/selfhost/auto-update.sh
```

#### Verified evidence (2026-11-08)

- **Bounded manual run, rc=0.** `Result=success`, `ExecMainStatus=0`. The journal shows
  it doing real work, not no-opping: `updating 8de1c202 -> 8f9ef261`,
  `building revision 8f9ef261…`, `update complete`.
- All five images rebuilt at `revision=8f9ef261` (backend `e04c6786fa67`, frontend
  `1f403537b372`, worker `98de9f18bd31`, relay `7256299835f7`, migrate `7d9cd2e41bca`).
- Stack healthy, `RestartCount=0` on every service, `/api/health` 200, `digby-migrate`
  `No pending migrations to apply.`, zero `coding_messages` errors.
- **Live probe after the update: `EP\|VERDICT\|PASS\|22/22`**, probe `a9296e36…` and
  runner `510caeb2…` both byte-identical to main.
- **Timer enabled and firing.** First fire `16:31:21Z` → `Result=success`,
  `ExecMainStatus=0`, journal `up to date (8f9ef261)` **in the same second** — a clean
  no-op, which is the anti-redeploy-loop condition: it fetches and compares, and only
  rebuilds when `origin/main` has actually moved.

> **Verifying it yourself:**
> ```bash
> systemctl show digby-selfhost-update.service -p Environment   # DIGBY_REPO_DIR=/opt/digby-selfhost
> systemctl is-enabled digby-selfhost-update.timer               # enabled
> systemctl list-timers digby-selfhost-update.timer
> journalctl -u digby-selfhost-update.service -n 20 -o cat      # "up to date (<sha>)" = healthy
> git -C /opt/digby-selfhost status --porcelain                 # must be EMPTY
> ```
> A dirty `git status` is the one failure mode to check first: it makes every fire
> refuse with `working tree has local changes`.

### 8.3a Surviving a re-image — the boot-time key reconciliation

Everything in §8.3 depends on material that lives **only on the box**: the
read-only deploy key in `~root/.ssh/digby-selfhost-deploy` and the checkout at
`$DIGBY_REPO_DIR`. A box rebuilt from an image comes up with neither, so
`digby-selfhost-update.service` returns to exiting `128` on every fire and the
box stops updating **silently** — the timer still runs, still reports failure,
and nothing changes.

`deploy/selfhost/digby-selfhost-bootstrap-key.service` closes that: a
`Type=oneshot` unit ordered `Before=` the update service/timer, which runs
`scripts/selfhost/bootstrap-update-key.sh` once per boot.

**It DISCOVERS the checkout — and that is load-bearing.** The first cut of this
unit hardcoded `ExecStart=-/opt/digby/scripts/selfhost/bootstrap-update-key.sh`
plus `Environment=DIGBY_REPO_DIR=/opt/digby`, and **`/opt/digby` does not exist on
this box** (§8.3: the live compose root is `/opt/digby-selfhost`). The *update*
unit survives the same trap only because §8.3 installs an operator drop-in that
resets `ExecStart=`. A re-imaged box — the only box this unit exists for — has no
drop-in, so the hardcoded unit would have come up `active (exited)` with
`Result=success` while reconciling **nothing**, and the timer would have carried
on exiting `128`: the exact silent failure the residual closes, reintroduced by a
path literal. `ExecStart` therefore probes `/opt/digby-selfhost` then `/opt/digby`,
exports the root it found as `DIGBY_REPO_DIR` for the delegated
`provision-update-checkout.sh`, and exits 0 loudly when neither exists.
`scripts/selfhost/bootstrap-unit.test.sh` pins this behaviourally (it replays the
`ExecStart` shim against all three layouts; the old unit fails it 12/16).

**Custody, which is the part that can go wrong quietly:**

| Property | Why |
|---|---|
| Private half stored as an SSM **SecureString** (`/digby/selfhost/update-deploy-key`) | Never in the image, never in the repo. Same custody shape `scripts/deploy/sync-db-secret.sh` already uses for the DB credential. |
| Read at boot by the box's **instance role** (`ssm:GetParameter`, with decryption) | No human copies a key onto a host; no shared admin credential is needed. |
| Written under `umask 077`, mode `0600` in a `0700` dir | No window where the file exists more permissively. The shell creates it 0600 from the first byte. |
| Only a **public fingerprint** is logged | Enough to match the repo's deploy-key list; useless for reconstruction. |
| A parameter that does not parse as a key is **removed**, not kept | A broken key left in place is worse than a missing one: provisioning would accept its existence and fail later at `git fetch` with an opaque SSH error. |
| Missing parameter / denied role ⇒ **exit 0** (`ExecStart=-…`) | Fail-soft on purpose: a box that cannot fetch its update key is still a working product. Blocking boot would trade a *stale* box for a *dead* one. The absence is loud on stderr and visible via the checks below. |

**Rotating the key** (do this alongside every other host credential):
generate a new pair, register the public half on the repo as a **read-only**
deploy key, store the private half in the SecureString, delete the old deploy
key, then `systemctl start digby-selfhost-bootstrap-key.service` and re-run the
§8.3 verification block.

```bash
systemctl status digby-selfhost-bootstrap-key.service   # active (exited) = reconciled
journalctl -u digby-selfhost-bootstrap-key.service -n 20 -o cat
#   "deploy key already present"        → idempotent no-op, nothing fetched
#   "installed deploy key (public fingerprint: SHA256:…)"  → fetched; match against the repo
#   "SKIP: cannot read /digby/…"        → fail-soft; create the parameter or grant the role
```

### 8.4 Rollback on this box

Before the rebuild the previous images were tagged
`digby-selfhost-<svc>:rollback-<UTC timestamp>` and the live compose file and
`.env` were snapshotted to
`/opt/crossmodel-backups/cfg-<UTC timestamp>/` (env mode 600). An image rollback
is therefore `docker tag` the `rollback-*` tag back to `:latest` and re-run
`docker compose up -d` — **but see §5.3: the schema does not roll back.** If the
upgrade you are reversing applied a migration, restore the pre-upgrade dump
first, which discards everything written since it.

The rebuild in §8.2 applied **no new migration** (`digby-migrate` said
`No pending migrations to apply.` — 149 were already applied by the preceding
firing), so a plain image rollback to `rollback-20261108-152207` was
schema-safe *from that cutover*. That was checked, not assumed.

1. **No rehearsed self-host restore or rollback drill.** Both procedures are
   written from the real scripts but neither is exercised by CI.
2. **No supported-versions / EOL / support-window policy exists in this repo.**
   Support commitments are commercial (`LICENSE-COMMERCIAL.md`) and carried in
   the licence token (`support.tier` / `until` / `slaHours`) — there is no
   technical statement of "we support versions X..Y". Do not invent one.
3. **~~No customer-facing licence UI~~ — CLOSED 2026-11-08.** Account → Admin →
   **Licence** now renders the licence and support terms, the held-vs-known
   entitlement list, verify-then-install, and uninstall (with confirmation).
   Client `frontend/lib/api/org-licence.ts`, panel
   `frontend/app/crossmodel/account/LicenceSection.tsx`, tests in
   `LicenceSection.test.tsx`. It reads `GET /orgs/:orgId/licence`, the
   `/entitlements` view, and writes only through the documented
   preview → install → delete routes. Note the deliberate display rule: an
   **unlicensed** tenant renders as a calm neutral state ("everything
   available"), never as an error — see §6.
4. **No admin/support web console for a customer instance** — everything here is
   shell + API.
5. **`selfhost.env.example` is not exhaustive.** Several compose-referenced
   variables are undocumented there (e.g. `OPENAI_API_KEY`,
   `GOOGLE_GEMINI_API_KEY`, `XAI_GROK_API_KEY`, `ANTHROPIC_API_KEY`,
   `COHERE_API_KEY`, `HF_API_KEY`, `STT_API_KEY`, `STT_MODEL`, `YTDLP_PATH`,
   `TICKET_DISPATCH_ENABLED`, `PLATFORM_ENGINEER_CHAT_ID`,
   `TICKET_DISPATCH_DAILY_CAP`, `DEPLOY_HEALTH_PROBE_BASE_URL`). Treat a
   question about one as "not documented", not "not supported".
6. **~~Box C's pairing verdict is still uncaptured~~ — CLOSED 2026-11-08.** The
   verdict was captured: `EP|VERDICT|PASS|22/22` on the reference box, with both
   the probe (`a9296e36…`) and the runner (`510caeb2…`) byte-identical to main
   (§8.2). What replaces it as a gap is **#7** — nothing updates the box.
7. **~~No unattended update path on a source-rsync-provisioned box~~ — CLOSED
   2026-11-08.** The box now has a real checkout driven by a **read-only** deploy
   key, `DIGBY_REPO_DIR` in the live compose root, and a timer that fires: one
   bounded manual run returned `ExecMainStatus=0` and rebuilt the stack to
   `8f9ef261`, and the first timer fire returned `Result=success` with an
   `up to date (8f9ef261)` no-op (§8.3). The deploy key must still be rotated
   alongside any other host credential — but a box **re-provisioned from
   scratch** no longer depends on an operator remembering: the key is now
   restored at boot from an SSM SecureString by
   `scripts/selfhost/bootstrap-update-key.sh` (see §8.3a below).
   `scripts/selfhost/bootstrap-update-key.test.sh` pins its custody contract
   (17 asserts) — the key never reaches stdout/stderr, it lands 0600 in a 0700
   dir, a broken key is removed rather than left for provisioning to trip on,
   and a missing parameter fails SOFT so a stale box never becomes a dead one.

### 8.5 Self-host secret custody — a separate identity, and the guard that keeps it separate

**Status, stated plainly: the policy and its guard are committed; the principal
itself is NOT created yet, and neither are the parameters.** This section
documents the intended split so the next operator (or firing) does not have to
rediscover it, and so the *wrong* shortcut is visibly refused.

#### Why two identities

`/digby/selfhost/update-deploy-key` holds the private half of the box's
read-only deploy key (§8.3a). The identity that can read that key must **not** be
the identity that can also reboot production, drive backups, reach RDS or
authorise IAM. Those are different blast radii and they belong to different
principals.

| Identity | Holds | Deliberately does NOT hold |
|---|---|---|
| `digby-operator` (cloud lane) | EC2 read/diagnostics, the `docs/iam/digby-operator-*.json` grants | **no** `/digby/selfhost/*` SSM access |
| `digby-selfhost-deployer` (proposed) | SSM read/write **only** on `/digby/selfhost*`, decrypt via `alias/aws/ssm` | no EC2 lifecycle, no backup, no RDS, no IAM |

**The tempting shortcut, and why it is refused.** `ssm:PutParameter` on
`/digby/selfhost/*` is denied to `digby-operator` (probed 2026-11-10:
`AccessDeniedException … no identity-based policy allows`, RC 254 — as is
`GetParameter`, `DeleteParameter` and `GetParametersByPath`). The one-line "fix"
is to bolt those grants onto `digby-operator`. That would hand **the cloud deploy
credential** access to the **self-host private key** — collapsing the split that
exists to contain exactly that. Use the dedicated principal instead.

#### The artifact (paste-ready)

`docs/iam/digby-selfhost-deployer-policy.json` — three statements: the
`/digby/selfhost` path and its subtree, `alias/aws/ssm` decrypt restricted to
`kms:ViaService = ssm.ca-central-1.amazonaws.com`, every SSM statement
region-pinned to `ca-central-1`. Same shape as the two existing
`docs/iam/digby-operator-*.json` artifacts.

To create the principal (owner-attended console — the lane cannot):

1. IAM → Users → **Create user** `digby-selfhost-deployer` (no console access).
2. Attach the JSON above as an inline policy (or a customer-managed policy of the
   same name).
3. Prefer a role assumed only by the self-host provisioning path over a
   long-lived user key; if a user key is unavoidable, rotate it with the other
   host credentials.
4. Create `/digby/selfhost/update-deploy-key` as a **SecureString** (the §8.3a
   boot unit fails soft until it exists).
5. Grant the **box's instance role** `ssm:GetParameter` (with decryption) on that
   one parameter. This is a *third* identity and it is not optional: §8.3a reads
   the key at **boot, as the instance role**, not as `digby-selfhost-deployer`.
   The deployer principal above serves the *operator* path; the box cannot read
   the parameter without its own grant. Because the boot unit fails soft
   (`ExecStart=-…`, exit 0), a missing grant is **silent apart from stderr** —
   the box still boots and still looks healthy while auto-update stays
   unprovisioned.

**`AUDIT_SINK_SECRET_KEY` and `DIGBY_LICENCE_PUBLIC_KEY` do NOT go in SSM.**
Both are read from **process env** at runtime — `audit-sink.service.ts` reads
`AUDIT_SINK_SECRET_KEY`, and `resolveLicencePublicKeyKeyPem` reads
`DIGBY_LICENCE_PUBLIC_KEY`. The backend contains **no SSM SDK call sites at all**
(no `SSMClient`, no `GetParameterCommand`), so an SSM parameter created for
either would be written and never read: a silent no-op that *looks* provisioned
in the console. They belong in the box's `.env`, which
`docker-compose.prod.yml` and `docker-compose.selfhost.yml` each forward
explicitly on **both** the backend and worker services (there is no `env_file:`,
so an unlisted variable reaches no container). Custody for them is the `.env`
file plus the licence-key handling in `docs/ENTERPRISE_LICENSING.md §2` —
widening the `digby-selfhost-deployer` policy to reach them would be a separate
decision, not a provisioning step.

#### The guard

`scripts/selfhost/selfhost-iam-separation.test.sh` — static, no AWS, no network,
wired into CI by the `scripts/selfhost/*.test.sh` glob in `ci.yml`. It fails if
**either** direction of the split erodes:

* the self-host policy gains any `ec2:(Reboot|Stop|Start|Terminate|Run)`,
  `backup:`, `rds:`, `iam:`, `organizations:` or `sts:AssumeRole` action;
* any `docs/iam/digby-operator-*.json` gains a `/digby/selfhost` resource, or
  `ssm:PutParameter` on that path;
* an SSM resource becomes a wildcard (which would reach `/example/ca/rds/*`);
* an SSM statement loses its `ca-central-1` region condition;
* the bootstrap script's default parameter drifts outside `/digby/selfhost`.

It carries two negative controls so a matcher that matches nothing cannot pass
silently: the forbidden-action regex must reject `ec2:RebootInstances` and must
accept `ssm:GetParameter`. Mutation-proven on 2026-11-10 — each of the three
erosion classes above was injected into a scratch copy and the guard exited 1.