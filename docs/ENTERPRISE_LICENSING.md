# Enterprise licence management

**Todo 0c7fedb5 · Phase 3 Enterprise.** This is the operator procedure for
issuing, installing and reading a Digby Enterprise licence. It covers what the
mechanism does, what it deliberately does not do, and the gaps we have not closed.

---

## 1. What this is, and what it is not

An Enterprise licence is an **offline, Ed25519-signed token** recording four
commercial facts:

| Fact | Field | Enforced how |
|---|---|---|
| Which tenant it belongs to | `orgSlug` | A token for another tenant is refused (`tenant_mismatch`) |
| How many active seats | `seats` | A **new** seat is refused past the cap; existing members are never removed |
| Which surfaces are paid for | `entitlements[]` | **Configuration** of an unentitled surface is refused (403) |
| What support is owed | `support.tier` / `contractRef` / `until` / `slaHours` | Surfaced to admins and recorded in the audit trail |

### It is not DRM, and pretending otherwise would be dishonest

The product is AGPL-3.0-or-later and the customer has the source. **Anyone
willing to edit the code can remove the check.** This mechanism exists so a
compliant customer has a machine-readable entitlement record — seats, term,
support tier, audit trail — and so that accidental drift (an unbudgeted 400th
seat, a lapsed support contract) is *visible and loud* rather than silently free.
It is an accounting and contractual control, not a technical lock.

### An instance with no licence is a complete product

This is the single most important property, and it is why the feature is safe to
ship to every existing instance. **No licence installed ⇒ nothing is gated and
seats are unlimited.** A self-hosted operator who never buys Enterprise notices
no change whatsoever. Enforcement switches on only when a licence row exists.

---

## 2. Key custody — the part that must not be improvised

Verification is asymmetric, which is the whole design:

- the **private key** mints licences and must never be on an application server;
- the **public key** is compiled into the build (or set in the operator's env) and
  is worthless to forge against.

### Generating an authority

```bash
cd backend
npm run licence:keygen -- --out ~/digby-licence/authority.pem
```

The tool **refuses to write a private key inside the repository** and refuses to
overwrite an existing one. It prints the matching public key.

### Trusting an authority on an instance

Two ways, in order of preference:

1. **Bake it into the release build** — replace `BUILT_IN_LICENCE_PUBLIC_KEY` in
   `backend/src/modules/crossmodel/org/licence.token.ts`. This is what a shipped
   Enterprise release should do.
2. **Set `DIGBY_LICENCE_PUBLIC_KEY`** (PEM, `\n`-escaped is accepted). Use this to
   let a company that licenses Digby internally be **its own** authority, or to
   rotate without a rebuild.

   > ⚠ **Where to set it — this was broken, read it before you debug.** The
   > compose files are **explicit env allowlists** (no compose file in this repo
   > has an `env_file:`), so before **2026-11-09** putting this variable in the
   > box `.env` did nothing at all: it never reached the container and the
   > instance silently stayed on the built-in anchor. Every self-host compose
   > stack that ships with this repository now forwards it — both the backend
   > **and** the worker of `docker-compose.selfhost.yml`,
   > `docker-compose.selfhost.published.yml` and `docker-compose.airgap.yml` —
   > as do `AUDIT_SINK_URL` / `AUDIT_SINK_SECRET` / `AUDIT_SINK_SECRET_KEY` /
   > `AUDIT_SINK_ALLOW_PRIVATE`. `docker-compose.app.yml` (the blue-green
   > production path) forwards all five to its backend **and** worker too.
   >
   > A production operator may also run the emergency-fallback stack
   > (`docker-compose.prod.yml`), which is not part of the self-host
   > distribution shipped here. It forwards the five to its **backend** and its
   > **worker**, and since **2026-11-10** it defines a `worker` service at all
   > (`command: ["node","dist/worker.js"]`, `CODING_WORKER_CONCURRENCY=0` — a
   > CRON-ONLY worker that serves the Postgres-leased cron tier and never claims
   > an agent run). Before that fix the file had no worker: the licence anchor
   > took effect there but the audit-sink **dispatcher** — a cron job registered
   > in `worker.ts` and served only by `dist/worker.js` — never ran, so events
   > enqueued and were never delivered.
   >
   > The general rule that bug taught: the audit-sink **dispatcher** is a cron
   > job registered in `worker.ts`, not a route or a boot hook. A stack whose
   > backend has no `command:` override and that starts no worker will enqueue
   > events that are never delivered, no matter how many env values it
   > forwards. Use a compose file that defines a **worker** when you need live
   > SIEM export. On a
   > **Helm** install the equivalent is the operator `.env` Secret consumed by
   > `envFrom` on all three Deployments, with `backend.extraEnv` for a one-off
   > override. If you are on a build older than that fix, only option 1 (bake
   > it in) works.
   >
   > A CI-pinned regression test walks every compose deploy path and fails if any
   > backend/worker container stops forwarding these five **in its
   > `environment:` list** (a `build.args:` entry does not count — it is
   > build-time only), if a compose file grows an `env_file:` (which would void
   > the allowlist premise), or if any of the chart's three Deployments
   > (backend / relay / worker) loses its `envFrom` — checked per Deployment, so
   > a duplicated block cannot mask a missing one. Add a new deploy path → add
   > it there.
   >
   > Blank (`DIGBY_LICENCE_PUBLIC_KEY=`) is treated exactly like unset — the
   > built-in anchor — so leaving the line empty is safe.

> ⚠ **The shipped default is a deliberate dead end.** Its private half was
> generated and discarded, so no licence can ever verify against it, and an
> instance with no configured anchor therefore accepts **nothing** — it fails
> closed and ships no usable secret. A test pins this: a token signed by any real
> key does not verify against the built-in anchor.

> ⚠ **Setting `DIGBY_LICENCE_PUBLIC_KEY` re-anchors the instance.** Every licence
> already installed was signed by the *old* authority and will flip to `degraded`
> (`bad_signature`) the moment the anchor changes. Rotate deliberately, with the
> replacement tokens already in hand.

---

## 3. Issuing a licence

```bash
cd backend
npm run licence:issue -- \
  --key ~/digby-licence/authority.pem \
  --org acme-corp \
  --seats 50 \
  --entitlements sso.saml,sso.oidc,scim.provisioning,audit.siem,audit.export,rbac.advanced,deployment.airgap \
  --support-tier priority \
  --support-until 2027-11-01 \
  --support-ref PO-4471 \
  --sla-hours 4 \
  --days 365
```

`--org` is the tenant **slug** (`organizations.slug`), not a UUID: a licence is
minted before the customer's database exists, so it cannot name a row id that
only exists on their side.

Known entitlements (`LICENCE_ENTITLEMENTS` in `licence.token.ts`):

| Entitlement | Gates today? | Surface / status |
|---|---|---|
| `sso.saml` | **YES** | SAML 2.0 IdP configuration (`org-sso.routes.ts`) |
| `sso.oidc` | **YES** | OIDC IdP configuration (`org-sso.routes.ts`) |
| `scim.provisioning` | **YES** | Minting a SCIM provisioning token (`scim-tokens.routes.ts`) |
| `audit.siem` | **YES** | Configuring the audit SIEM/webhook sink (`audit-sink.routes.ts`) |
| `audit.export` | **YES** | The bounded downloadable export, `GET /audit/export` — **not** the plain list, which stays on `audit:read`: refusing a tenant sight of its own security record must never be the remedy for a lapsed contract |
| `deployment.airgap` | **NO** | Registered only. Air-gap packaging (todo `e1578987`) is delivered as release artefacts, not as a runtime surface, so there is nothing in-process to gate |
| `rbac.advanced` | **NO** | Registered only. Org roles already work without a licence; gating them would retroactively remove access from existing tenants |
| `branding.whitelabel` | **YES** | Every white-label MUTATION — create/update draft, activate, rollback (both kinds), delete (`org-branding.routes.ts`). The READ path stays on `branding:read` alone, so a lapsed contract still lets an admin SEE the branding they configured rather than turning a commercial problem into "our settings page is broken" |

**Read the "NO" rows as priced headroom, not as enforcement.** A name can be sold
and issued before its surface exists; what would be dishonest is claiming the gate
works. `rbac.advanced` in particular is deliberately left ungated: the RBAC
feature shipped under AGPL and works unlicensed, so making it conditional now
would remove working access from tenants who already have it. If a future release
decides otherwise, that is a product decision with a migration, not a switch.

`holdsEntitlement()` also returns **true** for every entitlement when no licence is
installed, so an unlicensed instance is gated by none of these rows.

Issuing an entitlement name this build does not know is **rejected at issue time**
— a typo that silently grants nothing would be worse than an error, because it
looks issued.

### Self-check

If `DIGBY_LICENCE_PUBLIC_KEY` is set in the issuing shell, the tool verifies its
own output against it before hand-off. If it is not set, the tool says the check
was **skipped** — it will not print a green tick it did not earn. In that case,
verify on the instance with `preview` before installing.

---

## 4. Installing

```http
PUT /api/crossmodel/orgs/:orgId/licence
{ "token": "DGL1.…" }
```

Requires `licence:manage` — **OWNER alone.** Installing a token decides which
enterprise surfaces the tenant may configure at all and binds the company
commercially, so it is an ownership act like `sso:manage`.

**Nothing that does not fully verify is ever stored.** A stored-but-invalid token
would put the tenant in `degraded`, refusing configuration they may hold a valid
contract for — so a bad token is rejected and the existing row is left untouched.

### Preview first

```http
POST /api/crossmodel/orgs/:orgId/licence/preview
{ "token": "DGL1.…" }
```

Returns the verdict and the terms **without writing**. Use it to catch a token
from the wrong customer file — `tenantMismatch: true` names the tenant the token
was actually issued for. Also requires `licence:manage`; a read-only role has no
business probing credentials.

### Reading

| Route | Capability | Returns |
|---|---|---|
| `GET /orgs/:orgId/licence` | `licence:read` | state, seats used/limit/overage, entitlements, support terms, expiry |
| `GET /orgs/:orgId/licence/entitlements` | `licence:read` | held vs known vs missing, with `source` |

`licence:read` is held by OWNER, ADMIN and BILLING: seats and support terms are
commercial facts the person paying the invoice must be able to see. **No read
route ever returns the token** — it is written once and never echoed.

### Removing

```http
DELETE /api/crossmodel/orgs/:orgId/licence
```

Returns the tenant to the complete unlicensed product. Exists because a licence
can be installed against the wrong tenant; without it the only remedy is a
database edit.

---

## 5. The three states

| State | Meaning | Entitlements | Seat cap |
|---|---|---|---|
| `unlicensed` | no row | everything allowed | unlimited |
| `licensed` | token verifies | granted by the token | enforced on **new** seats |
| `degraded` | row exists, token does not verify | grace window only, if expired | still enforced |

### Expiry and the grace window

A lapsed licence is **told, not silently obeyed**. `EXPIRY_GRACE_DAYS = 30`:
inside the window the tenant keeps its entitlements, because a renewal is almost
always in flight and the difference between *telling* a customer and *breaking
their workflow* is a support incident. Past the window, entitlements are gone.

The window is one-directional: **the seat cap keeps enforcing throughout.** A
lapsed tenant does not get to grow for free.

---

## 6. The enforcement boundary is configuration, not session

`requireLicenceEntitlement` is called from **admin mutation** paths — enabling a
SAML IdP, minting a SCIM token, configuring the audit sink. It is **never** called
from a login, a token refresh, or a message send, and this is deliberate rather
than a softening.

Consider an Enterprise tenant with SAML federation and an expired support
contract. Gating **login** on the licence would lock every employee out of the
product on the expiry date — an outage we would have caused with our own billing
system. The same tenant refused a *new* IdP change is merely told to renew, which
is what a lapsed contract should be. **Already-configured integrations keep
running**; only (re)configuration is gated.

### Overage never removes a person

The cap is enforced when a membership is **added** (invite and SCIM create). No
existing member is ever deactivated, downgraded or hidden because a licence
shrank. Silently cutting a customer's staff off mid-quarter to satisfy a counter
would be worse than the unbilled seats, and it would make the feature unsafe to
enable. Overage is **detected and surfaced** (`seats.overage`) for reconciliation.

---

## 7. Audit trail

Six actions, all category `licence`, wired into the existing append-only ledger:

| Action | Severity | When |
|---|---|---|
| `licence.installed` | critical | first install |
| `licence.replaced` | critical | overwriting an existing licence (records the previous licence id) |
| `licence.removed` | critical | uninstall (recorded even when nothing was installed) |
| `licence.seat.limit_reached` | warn | a new seat was refused (invite, SCIM create/reactivate, SSO JIT) |
| `licence.entitlement.denied` | warn | a gated surface was refused, or a preview was denied |

> **Not in this table on purpose: there is no `licence.expired` action.** Expiry is
> detected on every read, so emitting an event there would append a row per page
> load for every lapsed tenant — a ledger-flooding write dressed as an alert.
> Expired licences are surfaced through `GET /licence` (`degradedReason`,
> `daysUntilExpiry`) and an operator sweep (`licencesExpiringBefore`) instead. An
> earlier draft of this document advertised the action; it was never emitted, and
> the honest fix was to remove the promise rather than claim it.

The **token is never written to the ledger** — a licence is a bearer document for
commercial terms. The audit detail records the licence id, seat count,
entitlements, support tier and expiry, which is what answers "what were we
licensed for on the day this went wrong" after a replace has overwritten the row.

---

## 8. Honest gaps

Stated plainly, because a licence mechanism that overstates itself is worse than
none:

1. **No production licensing CA.** There is no hosted issuance service, no key
   custody ceremony, no HSM/KMS integration, and no revocation list. The private
   key lives in a file an operator manages. Revocation is "issue a replacement" or
   "remove the licence"; there is no per-token kill switch.
2. **Key rotation is manual and disruptive.** Changing the anchor invalidates every
   installed licence at once (they flip to `degraded`). There is no multi-key
   grace period where old and new both verify.
3. **A customer-facing licence UI exists, but it does not issue.** Since
   2026-11-08 there is a real panel at **Account → Admin → Licence**
   (`frontend/app/crossmodel/account/LicenceSection.tsx`, mounted from
   `AdminTab.tsx`). Test coverage is asymmetric and worth stating precisely: the
   **licensed** branch has a real-DOM render test
   (`LicenceSection.licensed.test.tsx`), while the **unlicensed** branch is
   covered by a source-level contract test (`LicenceSection.test.tsx` — the file
   states its own contract: node-environment vitest has no jsdom, so it pins the
   contract at source level). Do not describe that as "render tests for both
   branches" — a source-regex test can appear to cover a branch it never
   renders. It previews and installs an operator-minted token and lists
   entitlements. What remains absent is *issuance*: no hosted service mints a
   token for a customer, so an operator still produces one out of band. (This
   supersedes the earlier "no frontend file exists for it today" — that was
   true when written and is no longer.)
4. **Enforcement is not tamper-proof** (see §1). A customer with source access can
   remove the check. This is contractual, not technical, control.
5. **The seat count is per-tenant and derived from `memberships`.** It does not
   count API-only service accounts, and there is no per-product or per-feature
   metering.
6. **Two registered entitlements gate nothing yet: `deployment.airgap` and
   `rbac.advanced`.** They exist in the registry so they can be sold and issued; a
   name may legitimately precede its surface. See the §3 table, which marks each
   one YES/NO rather than implying all eight gate. Nothing is silently refused
   because of this — an unwired entitlement simply has no surface to gate.
   `rbac.advanced` is deliberately left ungated (gating RBAC now would remove
   working access from tenants who already have it). `branding.whitelabel` was the
   third and is now WIRED as of todo `9a19e00a` — see docs/ENTERPRISE_WHITE_LABEL.md.
7. **No live cross-tenant issuance rehearsal.** The issue path is exercised by unit
   tests with ephemeral keys; it has not been run against a real customer tenant on
   a deployed instance.

---

## 9. Support-side view

`docs/SUPPORT_RUNBOOK.md` §6 is the triage companion to this document: what a
licence does and does not explain in a support ticket, which entitlements
actually gate a surface (verified against the five real
`requireLicenceEntitlement` call sites), and how to read a tenant's state with
`licence:read`.

Two facts there are worth repeating because support gets them backwards:

- **"No licence" is never the reason a feature is unavailable.** An unlicensed
  tenant is `NO_LICENCE` — everything allowed, unlimited seats, nothing gated.
  Look at configuration instead.
- **Gating login was never an option.** `requireLicenceEntitlement` is called
  only from admin mutation paths, so a lapsed contract refuses a *change*, never
  a sign-in or a message send.