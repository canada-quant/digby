# Digby Edge — connected-feature contract

What a paired customer instance ("edge") may do against the cloud it is paired to,
what the cloud may do to it, and what neither side may ever do. This is the
**contract**, not a tutorial: the walkthrough lives in
[`DIGBY_EDGE_TESTING.md`](./DIGBY_EDGE_TESTING.md) and operator setup lives in
[`SELF_HOST.md`](./SELF_HOST.md) §"Connecting this instance to a cloud Digby".

Scope: Phase 3 Enterprise Edge ↔ digby.ai pairing (todo `257adaa4`). The pairing
*plumbing* (code minting, tunnel, revocation) predates this document; the
**tenant binding** and the **entitlement sync** surface are what it adds.

---

## 1. The connection is one authenticated, outbound, bearer-token link

| Property | Value |
|---|---|
| Direction | Edge **dials out** to the cloud (WSS). No inbound port, no port-forward. NAT/CGNAT-safe. |
| Cloud endpoint | `<cloudUrl>/api/crossmodel/instances/tunnel` (also served as `/api/digby/instances/tunnel`) |
| Edge credential | `dgi_<48 hex>` tunnel token, presented as `Authorization: Bearer …` on the tunnel upgrade |
| Cloud storage of it | **sha256 hash only** (`connected_instances.tokenHash`, `@unique`). The plaintext is returned exactly once, at redemption. |
| Edge storage of it | AES-256-GCM at rest in the singleton `cloud_link` row |
| Pairing code | Single-use, 10-minute, consumed **atomically** (`GETDEL`) so two racing redemptions can never both mint a token |
| Revocation | Explicit `status='revoked'` + `revokedAt`; the relay hard-closes the socket (`4403`) on the next heartbeat, and every HTTPS self-route refuses the token immediately |

**Both pairing directions are supported** and both stamp tenant attribution:

- **Cloud mints** → `POST /instances/pair/start` (ADMIN, authed) → edge redeems at
  the **open** `POST /instances/pair/complete`.
- **Edge mints** → `POST /cloud-link/code/start` (ADMIN on the edge) → cloud ADMIN
  redeems at `POST /instances/pair/redeem` → the row materialises when the edge's
  pending dial hits the relay.

The open endpoints are self-authenticating and answer **one uniform `401`** for
every failure — bad code, expired code, already-redeemed code, unknown token,
revoked token. There is deliberately **no state oracle**: a caller cannot
distinguish "wrong code" from "right code, already used".

---

## 2. What the edge may call on the cloud

| Surface | Route | Auth | Notes |
|---|---|---|---|
| Read own identity + tenant + entitlements | `GET /instances/self` | `dgi_` bearer | **Added by `257adaa4`.** Never returns the token, its hash, or the licence token. |
| Revoke itself | `DELETE /instances/self` | `dgi_` bearer | Uniform `401`; idempotent — a second call is `401`, not a second revocation. |
| Hold the tunnel | WS `/instances/tunnel` | `dgi_` bearer | Revoked ⇒ `401` at upgrade, `4403` mid-flight. |

That is the **complete** list. An edge holds no cloud user JWT and therefore
reaches no admin, org, licence, audit or fleet route. It cannot enumerate other
instances; it cannot read another tenant's anything.

### Entitlement sync (`GET /instances/self`)

The one surface this deliverable adds. Response shape:

```json
{
  "instance":  { "id", "name", "status", "protocolVersion", "createdAt", "lastSeenAt", "online" },
  "attributed": true,
  "organization": { "id", "slug", "name" },
  "entitlements": {
    "state":  "unlicensed | licensed | degraded",
    "source": "unlicensed | licence | grace",
    "held":    ["sso.saml", "branding.whitelabel", "…"],
    "known":   ["… every entitlement this build ships …"],
    "missing": ["…"],
    "degradedReason": null
  }
}
```

**Three states, and the third one is the important one:**

- **`attributed: true`** — the edge is bound to a tenant; `entitlements` is that
  tenant's live answer, resolved by re-verifying the licence token on every read.
  It is the *same* resolution the org console uses, so the edge and the console
  can never disagree about what the customer bought.
- **`attributed: false`, `entitlements: null`** — the row predates tenant binding,
  or its org was deleted. **`null`, never an empty list and never a guessed
  default**: "nobody can say whose licence applies" is a different answer from
  "you hold nothing". A client's correct response is to keep its current posture
  rather than change behaviour on a non-answer.
- **`state: 'unlicensed'`** — the tenant has **no licence row**, so `held` is every
  known entitlement. This is the presence-driven rule the whole licence feature is
  built on: *no row ⇒ nothing gated*. Shipping entitlement sync must not dark a
  single self-hosted or Cloud edge, and it does not.

`grace` means the licence expired but is still inside the 30-day window in which
entitlements keep granting (one-directional: configuration keeps working, seat
caps keep enforcing).

---

## 3. What the cloud may do to the edge

| Surface | Direction | Constraint |
|---|---|---|
| Proxy API / SSE **down** the tunnel | cloud → edge | The cloud proxies to the edge's own REST API; the edge serves it from its own data. The cloud stores none of the edge's data. |
| Push a message into one of the edge's chats | `POST /cloud-link/receive` | Tunnel-only (`x-cloud-relay: 1` header the client injects), per-chat rate-limited, requires `state='linked'`, **depth-capped at 3** so two instances cannot ping-pong forever |
| Revoke the pairing | `DELETE /instances/:id` | ADMIN on the cloud, **owner-scoped** — another owner's id is `404`, never `403` |

A cloud-pushed message is framed as **UNTRUSTED machine traffic** and carries
`origin { kind: 'webhook' }` with **no `userTurnAt`** — so it can never anchor or
confirm a pending human decision on the edge. That is the load-bearing rule: the
pairing grants *reach*, never *consent*.

---

## 4. What a paired edge may NEVER do

1. **Choose its own tenant.** Attribution comes solely from the *authenticated*
   pairing admin's default org. The pairing body carries no `organizationId`, and
   an org id smuggled into it is dropped. This is what keeps an **open,
   unauthenticated** redeem endpoint from naming a tenant.
2. **Read the licence token.** Only resolved entitlement *names* cross the wire.
   The token is a signed commercial document; echoing it to a machine would let it
   be carried to another instance. `GET /instances/self` selects explicitly and
   never spreads a row.
3. **Outlive a revocation.** Revocation is enforced at three independent layers —
   the socket (`4403`), the HTTPS self-routes (uniform `401`), and the row
   (`status='revoked'`). There is no read-only grace channel.
4. **Forge an audit trail.** Revocation emits `instance.revoked` even when the
   *edge* triggers it (self-revoke). An attacker who unlinks to cover their tracks
   leaves a row rather than erasing one. An idempotent repeat emits nothing, so a
   retry loop cannot manufacture a chain of events that never happened.
5. **Cross a tenant boundary.** Instances are owner-scoped for humans and
   tenant-bound for entitlements; a foreign id is `404` at every hop.

### The `pairedByUserId` ownership gate (cloud→edge relay)

A paired cloud may push a message **into this edge**, but the authority the
pairing grants is scoped to **the one local account that performed the pairing**
— `cloud_link.pairedByUserId`, stamped when the link row is written (both
directions: cloud-minted redeem and edge-minted device code). The relay refuses
anything outside that scope:

| Check | Refusal |
|---|---|
| The link row must exist and be `state='linked'` | `409` — not linked |
| Relay `depth` must not exceed `MAX_CLOUD_MESSAGE_DEPTH` | `400` — hook depth exceeded |
| The target chat must exist locally | `404` — chat not found |
| **`chat.userId` must equal `cloud_link.pairedByUserId`** | **`403` — chat does not belong to this user** |

That last line is the tenancy boundary, and it is why pairing is *not* a blanket
grant over the instance: a compromised or repurposed cloud credential cannot
reach another local user's chats, coding sessions or agents. The delivered
message is posted **as the chat's owner** (`pairedByUserId`), wrapped once in the
untrusted webhook frame, with a webhook origin and **no** `userTurnAt` — so a
cloud push can never anchor a pending confirmation on the edge.

Practical consequence for operators: pair the edge from the account that should
own cloud-initiated traffic. Re-pairing from a different account rewrites
`pairedByUserId` (the link row is a singleton, replaced on each pairing), and the
old owner immediately loses that route.

---

## 5. Which features actually *require* pairing

| Feature | Requires pairing? | Why |
|---|---|---|
| Chat, models, agents, coding sessions **on the edge itself** | **No** | A self-hosted Digby is complete on its own. Pairing is not a licence gate. |
| Enterprise entitlements on the edge (SSO, SCIM, audit SIEM, white-label) | **No — but the answer is better with it** | Enforcement reads the *edge's own* licence state. `GET /instances/self` tells the edge what the **cloud tenant** holds, for display and reconciliation. |
| Cloud-initiated messages into edge chats | **Yes** | The tunnel is the only transport. |
| Cloud proxy of the edge's API/SSE | **Yes** | Same. |
| Anything the edge does with its own data | **No** | The cloud never holds it. |

**Pairing is not an entitlement.** An unpaired edge is a fully licensed product;
a paired edge is the same product with an outbound control channel and a
tenant-attributed entitlement view.

---

## 6. Audit trail

Two actions, in the tenant's own ledger (`audit_events`, category `instance`):

| Action | Severity | Emitted when |
|---|---|---|
| `instance.paired` | critical | A row is created by either pairing flow |
| `instance.revoked` | critical | A **first** revocation, by an owner or by the edge itself |

`critical` because pairing a *machine* to a tenant is the same weight as inviting
a member: the resulting `dgi_` token can proxy admin API calls down the tunnel and
push messages into the instance's chats.

**An unattributed edge emits nothing**, and that is deliberate: `audit_events`
is tenant-scoped and `organizationId` is `NOT NULL`, so there is no ledger to
write to. Inventing a row under some other org would put a machine the tenant
never owned into their SIEM feed. Those pairings are logged to the app log with
the instance id — the only place the fact belongs until an operator binds them.

The token and its hash are **never** in a detail payload. Name and status only.

---

## 7. Honest residuals (what is NOT proven)

- **No live cross-instance round-trip in CI.** The service-level contract is
  proven by unit tests against a partial Prisma mock; the deployed probe
  (`scripts/framework-audit/probe-edge-pairing.js`) exercises the real database
  and the real HTTP surface, but a full two-instance tunnel handshake is a
  *manual* walkthrough (`DIGBY_EDGE_TESTING.md`), not a CI gate.
- **No UI for the entitlement view.** The route exists and is documented; no
  console renders it yet, so an operator reads it with `curl`.
- **`attributed: false` rows cannot be bound retroactively.** There is no admin
  route to attach an existing instance to an org. Pre-migration edges stay
  unattributed until re-paired. Deliberate (a guessed binding is worse than none),
  but it means an operator must re-pair to gain entitlement reporting.
- **Entitlement sync does not ENFORCE anything on the edge.** It reports. Edge-side
  enforcement continues to read the edge's own licence row. Bridging the two — one
  licence governing both cloud and edge — is a licensing-model decision, not a
  transport one.
- **No mTLS.** Authentication is the bearer token over TLS. The cloud stores only
  its hash, but a compromised edge host holds a live credential until it is revoked.
- **The deployed verdict is per-box, and one box has none (2026-11-08).** The
  probe's arms are proven on the two hosted boxes; the third box is Digby's own
  **self-hosted reference deployment** (`digby.example.test`), which runs a different
  stack — a single backend with its own postgres and **no
  `admin-backend-blue|green` container at all**. Three separate things were
  wrong there, and they are worth separating because only two are fixed:
  - **Its verdict path was blocked at the runner**, not by the feature:
    `scripts/framework-audit/prodq.sh` resolved only the blue/green pair and
    exited 3 elsewhere, so every probe on that box died before it ran. The runner
    now falls back to the self-host backend name (and takes `PRODQ_CONTAINER` as
    an explicit override).
  - **The container name ≠ the image name, and the first fallback got this
    wrong.** The box's container is `digby-backend` (what
    `docker-compose.selfhost.yml` sets via `container_name:`);
    `digby-selfhost-backend` is the **image**. Matching only the image name still
    missed the live box — verified on the box: `docker ps … | grep -x
    digby-selfhost-backend` → `NO_MATCH`. The runner now tries
    `digby-backend` first, then `digby-selfhost-backend`.
  - **The box's database was five days behind its own code — now migrated
    (2026-11-08).** Measured before: 136 migrations applied, newest
    `20261102013000`, **zero** org/phase3 migrations; `to_regclass('public.organizations')`
    → false, `memberships` → false, `audit_events` → false, while
    `connected_instances` → true. The probe stopped at its schema arms
    (`EP|error|relation "organizations" does not exist`, `EP|VERDICT|FAIL|1/5`).
    The cause was **not** a pairing defect and **not** an unmigrated repo — the
    host checkout carried all 149 migrations; its **`migrate` image** was built
    2026-11-03 and bundled only 136, so it printed `No pending migrations to
    apply.` and exited 0 against a 149-migration checkout. That silent no-op is
    why five days of drift sat behind a green `/api/health`.
    **Since migrated:** a verified backup first, then `prisma migrate deploy`
    applied the exact 13-migration pending set → **149/149 applied, 0 unfinished
    or rolled back**; `organizations`, `memberships`, `audit_events`,
    `audit_sinks`, `org_licences`, `org_identity_providers`, `federated_identities`,
    `scim_tokens`, `org_branding_revisions`, `branding_packs` all present;
    `OrgRole` now `OWNER,ADMIN,MEMBER,BILLING`. The 4 schema arms therefore PASS
    and the probe reports a real `/22` — **not** the old `/5` schema short-circuit.
  - **The `/22` verdict on that box is FAIL 14/22, and the 8 failures are image
    staleness, not the feature (2026-11-08).** Post-migration the probe returned
    `EP|VERDICT|FAIL|14/22|failed=org_stamped,self_attributed,self_unlicensed_permissive,self_revoke_idempotent,unattributed,list_shows_org,audit_paired,audit_revoked`.
    Every self-host image on that box was built **2026-11-03**, while the
    org-binding code those 8 arms exercise landed **2026-11-08** (`23fa8256`) and
    is absent from the running `dist` (`instances.service` in the container has no
    `organizationId` symbol). This is old code against a new schema — which is why
    the schema arms pass while the org arms fail. **Remedy is a rebuild from current
    main plus a re-probe**, not a pairing fix. Nothing self-healed it at the time: no
    `digby-selfhost-update.timer` was installed on the box, and `auto-update.sh`
    defaults `DIGBY_REPO_DIR=/opt/digby` while the tree lives at `/opt/crossmodel`.
    **The rebuild happened later that day** (`8de1c202`, then `8f9ef261`), and the
    timer gap was closed with a read-only deploy key + real checkout — the probe is
    now `EP|VERDICT|PASS|22/22` and the timer fires (`up to date (…)`, rc=0). See
    `docs/SUPPORT_RUNBOOK.md` §8.2–8.3. The lesson below stands regardless of that
    repair: *a stale image is not a broken feature.*
  - **Never read the box's `/22` without its build date.** Because A/B pass 22/22
    and C reads 14/22, a reader who compares only the numerators will call the
    feature broken on self-host. Compare the *image build date* against the landing
    date of the arms that fail before drawing any conclusion.
  - **A deploy run conclusion does not describe that box.** Deploy syncs the
    script tree to `/opt/crossmodel` independently of the image rollout, so a
    failed image build can leave a newer *script* on disk and a green deploy can
    leave a stale *container*. Hash the deployed probe and compare with
    `git show origin/main:<path> | sha256sum` before believing either signal.
- **A failing probe arm now names itself (fixed 2026-11-08).** `check(name, pass,
  line)` used to print the diagnostic *instead of* the verdict, so a failing arm
  rendered as a plausible healthy line and `EP|VERDICT|FAIL|21/22` named no arm —
  which is how the `self_unlicensed_permissive` assertion bug survived a full
  cycle. A failing arm now emits `…|CHECK=FAIL` and the verdict line carries
  `|failed=<arm,…>`. The 22/22 denominator is unchanged (`licensed_arm` remains a
  SKIP `log()`, not a 23rd check); `EP|licensed_arm|SKIPPED|…` is expected, not a
  failure. Pinned by `scripts/framework-audit/probe-edge-pairing.test.sh`.

Operator procedure for all of the above: `docs/SUPPORT_RUNBOOK.md` §7–§8.